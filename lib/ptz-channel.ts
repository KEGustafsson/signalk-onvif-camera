/**
 * Sends the PTZ commands for one camera.
 *
 * A camera handles each connection on its own, so commands sent at the same time
 * may be carried out in any order, and a stop that is carried out before the
 * move it was meant to end leaves the camera moving. Therefore commands go out
 * strictly one after another. To keep a slow camera responsive, only what still
 * matters is sent: a new move replaces one that is waiting, and a stop replaces
 * everything that is waiting, even a move that is still connecting to the camera.
 * Whoever has sent a command that was replaced is told so.
 */

import type { OnvifDeviceLike, UnknownRecord } from './types';

const { isOutcomeUnknown } = require('./modules/http-client') as typeof import('./modules/http-client');
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');

export type PtzErrorReason = 'unreachable' | 'unsupported' | 'no-profile' | 'closed' | 'replaced';

/** A command that was not sent. */
export class PtzError extends Error {
  constructor(message: string, readonly reason: PtzErrorReason) {
    super(message);
  }
}

export interface PtzChannelOptions {
  /** The current device object of the camera, which changes when it reconnects. */
  getDevice(): OnvifDeviceLike;
  connect(): Promise<void>;
  /** Called when the camera has carried out a command. */
  onSuccess(): void;
  /** Called when a command could not be sent or was refused. */
  onFailure(error: Error): void;
}

interface Command {
  kind: 'move' | 'stop' | 'goto';
  prepare(): Promise<void>;
  send(device: OnvifDeviceLike, profileToken: string): Promise<void>;
  /** Asked when it is the command's turn. By default, it is needed. */
  isNeeded?(): boolean;
  waiting: Array<{ resolve(): void; reject(error: Error): void }>;
}

const STOP_RETRY_DELAY_MS = 1000;

export class PtzChannel {
  private queue: Command[] = [];
  private isProcessing = false;
  private isClosed = false;
  private wake: () => void = () => undefined;
  private successCount = 0;
  // What is known about the current movement. A later stop or move has to refer
  // to it, no matter what has changed in the meantime.
  private movingProfile: string | null = null;
  private isZooming = false;

  constructor(private readonly options: PtzChannelOptions) {}

  /** @param command a validated command with an optional speed and timeout */
  public move({ speed, timeout }: UnknownRecord): Promise<void> {
    const zoom = Number((speed as { z?: number } | undefined)?.z ?? 0);
    // Moves that are waiting are outdated, but a stop is not: should this move
    // fail, the camera must not continue with what it was doing before.
    return this.enqueue(['move'], { kind: 'move', prepare: () => this.connect(), send: async (device, profileToken) => {
      const recordMovement = (): void => {
        this.movingProfile = profileToken;
        this.isZooming = zoom !== 0;
      };
      // Cameras continue an axis that a move does not mention, so an ongoing zoom
      // needs an explicit end. Otherwise zoom is left out for cameras without it.
      const params = { speed, timeout, profileToken, includeZoom: this.isZooming };
      await new Promise<void>((resolve, reject) => {
        device.ptzMove(params, (error) => (error ? reject(error) : resolve()));
      }).then(recordMovement, (error: Error) => {
        if (isOutcomeUnknown(error)) {
          recordMovement();
        }
        throw error;
      });
    } });
  }

  public stop(): Promise<void> {
    return this.enqueue(['move', 'stop', 'goto'], this.createStop());
  }

  public home(speed?: number): Promise<void> {
    return this.enqueue(['move', 'goto'], { kind: 'goto', prepare: () => this.connect(), send: async (device) => {
      await new Promise<void>((resolve, reject) => {
        device.ptzHome(speed, (error) => (error ? reject(error) : resolve()));
      });
      this.forgetMovement();
    } });
  }

  public gotoPreset(token: string): Promise<void> {
    return this.enqueue(['move', 'goto'], { kind: 'goto', prepare: () => this.connect(), send: async (device) => {
      await device.gotoPtzPreset(token);
      this.forgetMovement();
    } });
  }

  /**
   * Stops the camera, trying again until the given time unless it accepts another
   * command. For when nobody is there to notice that stopping failed.
   * @param isObsolete asked before each further attempt
   */
  public async stopPersistently(until: number, isObsolete: () => boolean = () => false): Promise<void> {
    let attempt = this.stop();
    for (;;) {
      try {
        await attempt;
        return;
      } catch (error) {
        if (getServerTime() + STOP_RETRY_DELAY_MS >= until || error instanceof PtzError) {
          throw error;
        }
      }
      const { successCount } = this;
      await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_DELAY_MS));
      // Commands of others go first. If the camera accepts one, how it moves is no
      // longer our business. If not, it still does what it has to be stopped from.
      attempt = this.enqueue([], { ...this.createStop(), isNeeded: () => this.successCount === successCount && !isObsolete() });
    }
  }

  /** Whether the camera has carried out any command. */
  public get isUsed(): boolean {
    return this.successCount > 0;
  }

  /** Accepts nothing but stops from now on, and drops all other commands that are waiting. */
  public close(): void {
    this.isClosed = true;
    const dropped = this.queue.filter(({ kind }) => kind !== 'stop');
    this.queue = this.queue.filter((command) => !dropped.includes(command));
    dropped.forEach(({ waiting }) => waiting.forEach(({ reject }) => reject(this.createClosedError())));
    this.wake();
  }

  private createStop(): Omit<Command, 'waiting'> {
    return {
      kind: 'stop',
      // Do not lose time with connecting when the camera can be reached directly.
      prepare: () => (this.hasPtz() ? Promise.resolve() : this.connect()),
      send: async (device, profileToken) => {
        await new Promise<void>((resolve, reject) => {
          device.ptzStop((error) => (error ? reject(error) : resolve()), this.movingProfile ?? profileToken);
        });
        this.forgetMovement();
      }
    };
  }

  private createClosedError(): PtzError {
    return new PtzError('The camera is no longer available', 'closed');
  }

  private hasPtz(): boolean {
    const device = this.options.getDevice();
    return Boolean(device.services.ptz && device.getCurrentProfile());
  }

  private forgetMovement(): void {
    this.movingProfile = null;
    this.isZooming = false;
  }

  private async connect(): Promise<void> {
    try {
      await this.options.connect();
    } catch (error) {
      throw new PtzError((error as Error).message, 'unreachable');
    }
  }

  private enqueue(replaces: Array<Command['kind']>, command: Omit<Command, 'waiting'>): Promise<void> {
    if (this.isClosed && command.kind !== 'stop') {
      return Promise.reject(this.createClosedError());
    }
    return new Promise((resolve, reject) => {
      const replaced = this.queue.filter(({ kind }) => replaces.includes(kind));
      const waiting = [{ resolve, reject }];
      replaced.forEach((other) => {
        if (other.kind === 'stop') {
          // Stopping once is what all of them have asked for.
          waiting.push(...other.waiting);
        } else {
          other.waiting.forEach((sender) => sender.reject(new PtzError('Replaced by a later command', 'replaced')));
        }
      });
      this.queue = this.queue.filter((other) => !replaced.includes(other));
      this.queue.push({ ...command, waiting });
      this.wake();
      if (!this.isProcessing) {
        void this.process();
      }
    });
  }

  private async process(): Promise<void> {
    this.isProcessing = true;
    while (this.queue.length > 0) {
      const [command] = this.queue;
      let error: Error | null = null;
      try {
        // Connecting may take a while, in which the command may be replaced.
        const isPrepared = await Promise.race([
          command.prepare().then(() => true),
          new Promise<false>((resolve) => {
            this.wake = () => resolve(false);
          })
        ]);
        if (!isPrepared || this.queue[0] !== command) {
          continue;
        }
        this.queue.shift();
        if (command.isNeeded?.() !== false) {
          await this.send(command);
        }
      } catch (caught) {
        error = caught as Error;
        this.queue = this.queue.filter((queued) => queued !== command);
      }
      command.waiting.forEach(({ resolve, reject }) => (error ? reject(error) : resolve()));
    }
    this.isProcessing = false;
  }

  private async send(command: Command): Promise<void> {
    const device = this.options.getDevice();
    const profile = device.getCurrentProfile();
    if (!device.services.ptz) {
      throw new PtzError('The specified device does not support PTZ.', 'unsupported');
    }
    if (!profile) {
      throw new PtzError('No media profile selected', 'no-profile');
    }
    try {
      await command.send(device, profile.token);
    } catch (error) {
      this.options.onFailure(error as Error);
      throw error;
    }
    this.successCount += 1;
    this.options.onSuccess();
  }
}

/**
 * Sends the PTZ commands for one camera.
 *
 * A camera handles each connection on its own, so commands sent at the same time
 * may be carried out in any order, and a stop that is carried out before the
 * move it was meant to end leaves the camera moving. Therefore commands go out
 * strictly one after another. To keep a slow camera responsive, only what still
 * matters is sent: a new move replaces one that is waiting, and a stop replaces
 * everything that is waiting, even a move that is still connecting to the camera.
 */

import type { OnvifDeviceLike, UnknownRecord } from './types';

const { isOutcomeUnknown } = require('./modules/http-client') as typeof import('./modules/http-client');

export type PtzErrorReason = 'unreachable' | 'unsupported' | 'no-profile' | 'closed';

/** A command that could not be sent. */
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
  kind: 'move' | 'stop' | 'home';
  prepare(): Promise<void>;
  send(device: OnvifDeviceLike, profileToken: string): Promise<void>;
  waiting: Array<{ resolve(): void; reject(error: Error): void }>;
}

const STOP_RETRY_DELAY_MS = 1000;

export class PtzChannel {
  private queue: Command[] = [];
  private isProcessing = false;
  private isClosed = false;
  private wake: () => void = () => undefined;
  private commandCount = 0;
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
    return this.enqueue('move', ['move'], () => this.connect(), async (device, profileToken) => {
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
    });
  }

  public stop(): Promise<void> {
    return this.enqueue('stop', ['move', 'stop', 'home'], () => (
      // Do not lose time with connecting when the camera can be reached directly.
      this.hasPtz() ? Promise.resolve() : this.connect()
    ), async (device, profileToken) => {
      await new Promise<void>((resolve, reject) => {
        device.ptzStop((error) => (error ? reject(error) : resolve()), this.movingProfile ?? profileToken);
      });
      this.forgetMovement();
    });
  }

  public home(speed?: number): Promise<void> {
    return this.enqueue('home', ['move', 'home'], () => this.connect(), async (device) => {
      await new Promise<void>((resolve, reject) => {
        device.ptzHome(speed, (error) => (error ? reject(error) : resolve()));
      });
      this.forgetMovement();
    });
  }

  /**
   * Stops the camera, trying again until the given time unless someone sends
   * another command. For when nobody is there to notice that stopping failed.
   */
  public async stopPersistently(until: number): Promise<void> {
    for (;;) {
      const attempt = this.stop();
      const commandCount = this.commandCount;
      try {
        await attempt;
        return;
      } catch (error) {
        if (Date.now() + STOP_RETRY_DELAY_MS >= until || error instanceof PtzError) {
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_DELAY_MS));
      if (this.commandCount !== commandCount) {
        return;
      }
    }
  }

  /** Accepts nothing but stops from now on, and drops all other commands that are waiting. */
  public close(): void {
    this.isClosed = true;
    const dropped = this.queue.filter(({ kind }) => kind !== 'stop');
    this.queue = this.queue.filter((command) => !dropped.includes(command));
    dropped.forEach(({ waiting }) => waiting.forEach(({ reject }) => reject(this.createClosedError())));
    this.wake();
  }

  private createClosedError(): PtzError {
    return new PtzError('The plugin is stopping', 'closed');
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

  private enqueue(kind: Command['kind'], replaces: Array<Command['kind']>, prepare: Command['prepare'], send: Command['send']): Promise<void> {
    if (this.isClosed && kind !== 'stop') {
      return Promise.reject(this.createClosedError());
    }
    this.commandCount += 1;
    return new Promise((resolve, reject) => {
      const replaced = this.queue.filter((command) => replaces.includes(command.kind));
      // Whoever waits for a replaced command learns the outcome of this one.
      const waiting = [...replaced.flatMap((command) => command.waiting), { resolve, reject }];
      this.queue = this.queue.filter((command) => !replaced.includes(command));
      this.queue.push({ kind, prepare, send, waiting });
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
        await this.send(command);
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
    this.options.onSuccess();
  }
}

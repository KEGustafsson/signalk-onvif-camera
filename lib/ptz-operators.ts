/**
 * Tracks which client is responsible for the current movement of each camera,
 * so that the camera can be stopped when that client disappears.
 *
 * A continuous move runs until it is stopped or times out, and the webapp asks
 * for long timeouts so that holding a button works. When the client that started
 * a move is gone (network loss, closed laptop), nobody is left to release the
 * button.
 *
 * Responsibility changes only when a camera has accepted a command. A rejected
 * command changes nothing about how the camera moves, so whoever started the
 * current movement stays responsible for it. While another command is on its way,
 * stopping has to wait for its outcome: the stop might otherwise end what the
 * other command has started.
 */

const { isOutcomeUnknown } = require('./modules/http-client') as typeof import('./modules/http-client');

export interface PtzOperatorsOptions<TCamera, TClient> {
  isConnected(client: TClient): boolean;
  /** @param until when the movement ends by itself */
  stop(camera: TCamera, until: number): void;
}

export interface PtzCommand<TClient> {
  /** The client to hold responsible, or null when the camera needs no watching. */
  operator: TClient | null;
  /** Milliseconds until the movement ends by itself. */
  duration?: number;
}

export class PtzOperators<TCamera, TClient> {
  private readonly movements = new Map<TCamera, { client: TClient; until: number }>();
  /** Who has sent the commands that are on their way to each camera. */
  private readonly pending = new Map<TCamera, Array<TClient | null>>();

  constructor(private readonly options: PtzOperatorsOptions<TCamera, TClient>) {}

  /**
   * Sends a command and keeps track of who is responsible afterwards. Expects that
   * the commands for a camera are carried out in the order in which they are run.
   */
  public async run(camera: TCamera, { operator, duration = 0 }: PtzCommand<TClient>, send: () => Promise<void>): Promise<void> {
    const accept = (): void => {
      if (operator === null) {
        this.movements.delete(camera);
      } else {
        this.movements.set(camera, { client: operator, until: Date.now() + duration });
      }
    };
    const pending = this.pending.get(camera) ?? [];
    this.pending.set(camera, pending);
    pending.push(operator);
    try {
      await send();
      accept();
    } catch (error) {
      // The camera may be moving now. But it may as well have missed the command to
      // stop, so nobody is relieved of responsibility for that.
      if (operator !== null && isOutcomeUnknown(error)) {
        accept();
      }
      throw error;
    } finally {
      pending.splice(pending.indexOf(operator), 1);
      if (pending.length === 0) {
        this.pending.delete(camera);
        this.stopIfAbandoned(camera);
      }
    }
  }

  /**
   * Whether a camera is moving because of a client. This includes a command that
   * the camera has not answered yet, as a button may be released sooner.
   */
  public isOperator(camera: TCamera, client: TClient): boolean {
    return this.movements.get(camera)?.client === client || this.pending.get(camera)?.includes(client) === true;
  }

  /** Stops the cameras that a client which is no longer connected has left moving. */
  public release(client: TClient): void {
    this.movements.forEach((movement, camera) => {
      if (movement.client === client && !this.pending.has(camera)) {
        this.stopIfAbandoned(camera);
      }
    });
  }

  /** Stops all cameras that a client has set in motion. */
  public releaseAll(): void {
    Array.from(this.movements.keys()).forEach((camera) => this.stop(camera));
  }

  private stopIfAbandoned(camera: TCamera): void {
    const movement = this.movements.get(camera);
    if (movement && !this.options.isConnected(movement.client)) {
      this.stop(camera);
    }
  }

  private stop(camera: TCamera): void {
    const until = this.movements.get(camera)?.until ?? 0;
    this.movements.delete(camera);
    if (Date.now() < until) {
      this.options.stop(camera, until);
    }
  }
}

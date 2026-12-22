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
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');

export interface PtzOperatorsOptions<TCamera, TClient> {
  isConnected(client: TClient): boolean;
  /** @param until when the movement ends by itself, in the time of getServerTime() */
  stop(camera: TCamera, until: number): void;
}

export interface PtzCommand<TClient> {
  /** Who sends the command, or null when nobody can tell whether the sender is still there. */
  client: TClient | null;
  /** For a move: milliseconds until it ends by itself. The client is responsible for it. */
  duration?: number;
}

export class PtzOperators<TCamera, TClient> {
  private readonly movements = new Map<TCamera, { client: TClient; until: number }>();
  /** The commands that are on their way to each camera, in order. */
  private readonly pending = new Map<TCamera, Array<PtzCommand<TClient>>>();

  constructor(private readonly options: PtzOperatorsOptions<TCamera, TClient>) {}

  /**
   * Sends a command and keeps track of who is responsible afterwards. Expects that
   * the commands for a camera are carried out in the order in which they are run.
   */
  public async run(camera: TCamera, command: PtzCommand<TClient>, send: () => Promise<void>): Promise<void> {
    const { client, duration } = command;
    const pending = this.pending.get(camera) ?? [];
    this.pending.set(camera, pending);
    pending.push(command);
    try {
      await send();
      if (client === null || duration === undefined) {
        this.movements.delete(camera);
      } else {
        this.movements.set(camera, { client, until: getServerTime() + duration });
      }
    } catch (error) {
      // The camera may be moving now, or still be doing what it did before. By the
      // same token, it may have missed a command to stop, which changes nothing.
      if (client !== null && duration !== undefined && isOutcomeUnknown(error)) {
        const until = Math.max(this.movements.get(camera)?.until ?? 0, getServerTime() + duration);
        this.movements.set(camera, { client, until });
      }
      throw error;
    } finally {
      pending.splice(pending.indexOf(command), 1);
      if (pending.length === 0) {
        this.pending.delete(camera);
        this.stopIfAbandoned(camera);
      }
    }
  }

  /**
   * Whether a stop sent now would end what a client has started, rather than what
   * someone else has. Commands that are on their way will have been carried out by
   * then, so the last one of them counts.
   */
  public isOperator(camera: TCamera, client: TClient): boolean {
    const last = this.pending.get(camera)?.slice(-1)[0] ?? this.movements.get(camera);
    return last?.client === client;
  }

  /** Whether a client is moving any camera, or about to. */
  public isMoving(client: TClient): boolean {
    return Array.from(this.pending.values()).some((commands) => commands.some((command) => command.client === client))
      || Array.from(this.movements.values()).some((movement) => movement.client === client && getServerTime() < movement.until);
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
    if (getServerTime() < until) {
      this.options.stop(camera, until);
    }
  }
}

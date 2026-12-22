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
 * current movement stays responsible for it.
 */

export interface PtzOperatorsOptions<TCamera, TClient> {
  isConnected(client: TClient): boolean;
  stop(camera: TCamera): void;
}

export interface PtzCommand<TClient> {
  /** The client to hold responsible, or null when the camera needs no watching. */
  operator: TClient | null;
  /** Milliseconds until the movement ends by itself. */
  duration?: number;
}

export class PtzOperators<TCamera, TClient> {
  private readonly movements = new Map<TCamera, { client: TClient; until: number }>();
  private readonly lastAccepted = new Map<TCamera, number>();
  private lastIssued = 0;

  constructor(private readonly options: PtzOperatorsOptions<TCamera, TClient>) {}

  /**
   * Registers a command that is about to be sent. Call the returned function
   * once the camera has accepted it, and not at all if it fails.
   */
  public issue(camera: TCamera, { operator, duration = 0 }: PtzCommand<TClient>): () => void {
    const order = ++this.lastIssued;
    return () => {
      if (order < (this.lastAccepted.get(camera) ?? 0)) {
        // A command issued later has been accepted already and is in effect.
        return;
      }
      this.lastAccepted.set(camera, order);
      if (operator === null) {
        this.movements.delete(camera);
        return;
      }
      this.movements.set(camera, { client: operator, until: Date.now() + duration });
      if (!this.options.isConnected(operator)) {
        // The client left while its command was on the way to the camera.
        this.release(operator);
      }
    };
  }

  /** Stops the cameras that a client which is no longer there has left moving. */
  public release(client: TClient): void {
    this.movements.forEach((movement, camera) => {
      if (movement.client !== client) {
        return;
      }
      this.movements.delete(camera);
      if (Date.now() < movement.until) {
        this.options.stop(camera);
      }
    });
  }

  public releaseAll(): void {
    new Set(Array.from(this.movements.values(), ({ client }) => client)).forEach((client) => this.release(client));
  }
}

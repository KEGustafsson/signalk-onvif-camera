/**
 * Knows which client has set each camera in motion, so that it can be allowed to
 * stop that camera again even without permission to stop cameras in general.
 */
export class CameraMovers<TCamera, TClient> {
  private readonly movers = new Map<TCamera, TClient>();
  private readonly pending = new Set<{ camera: TCamera; client: TClient }>();

  /**
   * Registers a PTZ command that is about to be sent.
   * @param client who moves the camera with it, or null if it is not a movement
   *   of a client that needs to stop it
   * @returns a function to call with the outcome
   */
  public begin(camera: TCamera, client: TClient | null): (isAccepted: boolean) => void {
    const command = client === null ? null : { camera, client };
    if (command) {
      this.pending.add(command);
    }
    return (isAccepted) => {
      if (command) {
        this.pending.delete(command);
      }
      if (!isAccepted) {
        return;
      }
      if (command) {
        this.movers.set(camera, command.client);
      } else {
        this.movers.delete(camera);
      }
    };
  }

  /**
   * Whether the camera is moving because of a client. This includes a command
   * that the camera has not answered yet, as a button may be released sooner.
   */
  public isMover(camera: TCamera, client: TClient): boolean {
    return this.movers.get(camera) === client
      || Array.from(this.pending).some((command) => command.camera === camera && command.client === client);
  }

  public forget(client: TClient): void {
    this.movers.forEach((mover, camera) => {
      if (mover === client) {
        this.movers.delete(camera);
      }
    });
  }
}

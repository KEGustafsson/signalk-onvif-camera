/**
 * Knows which client has set each camera in motion, so that it can be allowed to
 * stop that camera again even without permission to stop cameras in general.
 *
 * Cameras answer commands in any order. What counts is the order in which the
 * commands were sent: an answer that comes late changes nothing.
 */

interface Command<TClient> {
  order: number;
  /** Who moves the camera with it, or null if nobody needs to stop it. */
  client: TClient | null;
}

export class CameraMovers<TClient> {
  private commandCount = 0;
  /** The latest command that each camera has accepted, by address. */
  private readonly accepted = new Map<string, Command<TClient>>();
  private readonly pending = new Map<Command<TClient>, string>();

  /**
   * Registers a PTZ command that is about to be sent.
   * @param client who moves the camera with it, or null for a command that is not
   *   a movement of a client
   * @returns a function to call with the outcome
   */
  public begin(address: string, client: TClient | null): (isAccepted: boolean) => void {
    const command = { order: ++this.commandCount, client };
    this.pending.set(command, address);
    return (isAccepted) => {
      this.pending.delete(command);
      if (isAccepted && this.isLatest(address, command)) {
        this.accepted.set(address, command);
      }
    };
  }

  /**
   * Whether a camera is moving because of a client. This includes a command that
   * the camera has not answered yet, as a button may be released sooner.
   */
  public isMover(address: string, client: TClient): boolean {
    return this.accepted.get(address)?.client === client || Array.from(this.pending).some(([command, camera]) => (
      camera === address && command.client === client && this.isLatest(address, command)
    ));
  }

  /** Forgets a client that is gone, including what its pending commands will do. */
  public forget(client: TClient): void {
    [...this.accepted.values(), ...this.pending.keys()]
      .filter((command) => command.client === client)
      .forEach((command) => {
        command.client = null;
      });
  }

  private isLatest(address: string, { order }: Command<TClient>): boolean {
    return order > (this.accepted.get(address)?.order ?? 0);
  }
}

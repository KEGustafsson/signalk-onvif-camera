/**
 * Translates times of the server into times of this device, whose clocks may
 * differ by any amount. Pictures can be seconds old when they arrive over a slow
 * connection, which would go unnoticed without knowing when they were taken.
 */
export class ServerClock {
  private best: { roundTrip: number; offset: number } | null = null;

  /**
   * @param sentAt when the server was asked for its time, @param receivedAt when
   *   it answered, both in local time
   */
  public addSample(sentAt: number, receivedAt: number, serverTime: number): void {
    const roundTrip = receivedAt - sentAt;
    const { best } = this;
    // The true offset is somewhere in between. If the best one so far is not, one
    // of the clocks has been changed.
    const isPossible = best !== null && best.offset >= serverTime - receivedAt && best.offset <= serverTime - sentAt;
    if (!isPossible || roundTrip < best.roundTrip) {
      this.best = { roundTrip, offset: serverTime - (sentAt + receivedAt) / 2 };
    }
  }

  /** Forgets everything, as another server may be running now. */
  public reset(): void {
    this.best = null;
  }

  /** Returns null while the time of the server is not known. */
  public toLocal(serverTime: number): number | null {
    return this.best && serverTime - this.best.offset;
  }
}

export const serverClock = new ServerClock();

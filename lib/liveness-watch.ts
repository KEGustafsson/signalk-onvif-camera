/**
 * Notices quickly when the client that moves a camera is gone.
 *
 * A connection that is lost silently, such as when a tablet leaves the range of
 * the Wi-Fi, stays open for a minute or more: only the lack of answers tells. Too
 * long for a camera that keeps turning, so such clients are asked every second.
 */

const config = require('./config/defaults') as { websocket: { movingPingInterval: number; movingTimeout: number } };
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');

type WsSocket = import('ws').WebSocket;

export class LivenessWatch {
  private readonly watched = new Set<WsSocket>();

  /** Drops the connection when the client does not respond, for as long as it is moving a camera. */
  public watch(client: WsSocket, isMoving: () => boolean): void {
    if (this.watched.has(client)) {
      return;
    }
    let heardAt = getServerTime();
    const onSignOfLife = (): void => {
      heardAt = getServerTime();
    };
    const end = (): void => {
      clearInterval(timer);
      this.watched.delete(client);
      client.off('pong', onSignOfLife);
      client.off('message', onSignOfLife);
      client.off('close', end);
    };
    const timer = setInterval(() => {
      if (!isMoving()) {
        end();
      } else if (getServerTime() - heardAt >= config.websocket.movingTimeout) {
        client.terminate();
      } else {
        client.ping();
      }
    }, config.websocket.movingPingInterval);
    this.watched.add(client);
    client.on('pong', onSignOfLife);
    client.on('message', onSignOfLife);
    client.on('close', end);
  }
}

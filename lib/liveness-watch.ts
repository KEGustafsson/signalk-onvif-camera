/**
 * Notices quickly when the client that moves a camera is gone.
 *
 * A connection that is lost silently, such as when a tablet leaves the range of
 * the Wi-Fi, stays open for a minute or more: only the lack of answers tells. Too
 * long for a camera that keeps turning, so such clients are asked every second.
 */

const config = require('./config/defaults') as { websocket: { movingPingInterval: number; movingTimeout: number } };

type WsSocket = import('ws').WebSocket;

interface Watch {
  timer: ReturnType<typeof setInterval>;
  until: number;
}

export class LivenessWatch {
  private readonly watches = new Map<WsSocket, Watch>();

  /** Drops the connection as soon as the client does not respond, until a point in time. */
  public watch(client: WsSocket, until: number): void {
    const known = this.watches.get(client);
    if (known) {
      known.until = Math.max(known.until, until);
      return;
    }
    let heardAt = Date.now();
    const onSignOfLife = (): void => {
      heardAt = Date.now();
    };
    const end = (): void => {
      clearInterval(watch.timer);
      this.watches.delete(client);
      client.off('pong', onSignOfLife);
      client.off('message', onSignOfLife);
      client.off('close', end);
    };
    const watch: Watch = {
      until,
      timer: setInterval(() => {
        if (Date.now() >= watch.until) {
          end();
        } else if (Date.now() - heardAt >= config.websocket.movingTimeout) {
          client.terminate();
        } else {
          client.ping();
        }
      }, config.websocket.movingPingInterval)
    };
    this.watches.set(client, watch);
    client.on('pong', onSignOfLife);
    client.on('message', onSignOfLife);
    client.on('close', end);
  }
}

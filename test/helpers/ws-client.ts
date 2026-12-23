import WebSocket from 'ws';

import type { JsonRecord } from '../test-types';

export const WS_ENDPOINT = '/plugins/signalk-onvif-camera/ws';

/** A real WebSocket client for the plugin's endpoint. */
export class WsClient {
  private constructor(private readonly socket: WebSocket) {}

  /** Resolves to a client, or to the HTTP status that refused the upgrade. */
  public static connect(port: number, options: { token?: string; query?: string } = {}): Promise<WsClient | number> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${WS_ENDPOINT}${options.query ?? ''}`, {
        headers: options.token ? { cookie: `theme=dark; JAUTHENTICATION=${options.token}` } : {}
      });
      socket.on('open', () => resolve(new WsClient(socket)));
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.on('error', reject);
    });
  }

  public request(method: string, params: JsonRecord = {}, extra: JsonRecord = {}): Promise<JsonRecord> {
    return this.exchange(JSON.stringify({ method, params, ...extra }), (message) => message.id === method);
  }

  /** Sends raw data and resolves to the first matching reply. */
  public exchange(data: string, isReply: (message: JsonRecord) => boolean = () => true): Promise<JsonRecord> {
    return new Promise((resolve) => {
      const onMessage = (reply: WebSocket.RawData): void => {
        const message = JSON.parse(reply.toString()) as JsonRecord;
        if (isReply(message)) {
          this.socket.off('message', onMessage);
          resolve(message);
        }
      };
      this.socket.on('message', onMessage);
      this.socket.send(data);
    });
  }

  public onMessage(listener: (message: JsonRecord) => void): void {
    this.socket.on('message', (data) => listener(JSON.parse(data.toString()) as JsonRecord));
  }

  /** Stops reading from the connection until resume() is called. */
  public pause(): void {
    this.socket.pause();
  }

  public resume(): void {
    this.socket.resume();
  }

  public closed(): Promise<number> {
    return new Promise((resolve) => this.socket.on('close', resolve));
  }

  public close(): void {
    this.socket.close();
  }

  public drop(): void {
    this.socket.terminate();
  }

  public send(data: string): void {
    this.socket.send(data);
  }
}

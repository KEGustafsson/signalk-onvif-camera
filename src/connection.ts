/**
 * The connection to the plugin: requests with responses, over a WebSocket that
 * is kept alive and re-established for as long as the page is open.
 */

export interface SocketLike {
  readonly readyState: number;
  onopen: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface ConnectionOptions {
  createSocket(): SocketLike;
  onOpen(): void;
  /** @param wasOpen false when the server could not be reached or refused the connection */
  onClose(wasOpen: boolean): void;
  /** Called for messages that the server sends by itself. */
  onEvent?(id: string, result: unknown): void;
}

type Timer = ReturnType<typeof setTimeout>;

interface PendingRequest {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: Timer;
}

const OPEN = 1;
const CONNECT_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 60000;
const HEARTBEAT_INTERVAL_MS = 20000;
const HEARTBEAT_TIMEOUT_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 10000;

export class Connection {
  /** How many times a connection has been established. */
  public openCount = 0;
  private socket: SocketLike | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private requestCount = 0;
  private failedAttempts = 0;
  private reconnectTimer: Timer | undefined;
  private watchdog: Timer | undefined;

  constructor(private readonly options: ConnectionOptions) {}

  public get isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }

  /** Connects right away unless a connection exists or is being made. */
  public connect(): void {
    if (this.socket) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    const socket = this.options.createSocket();
    this.socket = socket;
    let wasOpen = false;

    // A socket that is abandoned here may still emit events, which must not
    // affect its successor.
    const close = (): void => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      clearTimeout(this.watchdog);
      socket.close();
      this.rejectPending();
      this.scheduleReconnect();
      this.options.onClose(wasOpen);
    };
    socket.onopen = () => {
      if (this.socket !== socket) {
        return;
      }
      wasOpen = true;
      this.openCount += 1;
      this.failedAttempts = 0;
      clearTimeout(this.watchdog);
      this.scheduleHeartbeat(close);
      this.options.onOpen();
    };
    socket.onclose = close;
    socket.onmessage = (event: { data: unknown }) => {
      if (this.socket === socket) {
        this.handleMessage(event.data);
      }
    };
    this.watchdog = setTimeout(close, CONNECT_TIMEOUT_MS);
  }

  public request(method: string, params: Record<string, unknown> = {}, timeout = REQUEST_TIMEOUT_MS): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.isOpen) {
        reject(new Error('Not connected to the server'));
        return;
      }
      const requestId = String(++this.requestCount);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('The server did not respond in time'));
      }, timeout);
      this.pending.set(requestId, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ method, params, requestId }));
    });
  }

  private handleMessage(data: unknown): void {
    let message: { id?: unknown; requestId?: unknown; result?: unknown; error?: unknown } | null;
    try {
      message = JSON.parse(String(data));
    } catch (_error) {
      return;
    }
    if (message && message.requestId === undefined && typeof message.id === 'string') {
      this.options.onEvent?.(message.id, message.result);
      return;
    }
    const requestId = String(message?.requestId);
    const request = this.pending.get(requestId);
    if (!message || !request) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(request.timer);
    if (typeof message.error === 'string') {
      request.reject(new Error(message.error));
    } else {
      request.resolve(message.result);
    }
  }

  private rejectPending(): void {
    const requests = Array.from(this.pending.values());
    this.pending.clear();
    requests.forEach(({ reject, timer }) => {
      clearTimeout(timer);
      reject(new Error('The connection to the server was lost'));
    });
  }

  private scheduleHeartbeat(close: () => void): void {
    this.watchdog = setTimeout(() => {
      this.request('ping', {}, HEARTBEAT_TIMEOUT_MS).then(() => this.scheduleHeartbeat(close), close);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    const delay = Math.min(1000 * 2 ** this.failedAttempts, MAX_RECONNECT_DELAY_MS);
    this.failedAttempts += 1;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}

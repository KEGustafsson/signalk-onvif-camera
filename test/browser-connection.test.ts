import { Connection } from '../src/connection';
import type { SocketLike } from '../src/connection';

class FakeSocket implements SocketLike {
  public readyState = 0;
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public readonly sent: Array<{ method: string; params: unknown; requestId: string }> = [];
  public readonly close = jest.fn(() => {
    this.readyState = 2;
  });

  public send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  public open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  public reply(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) });
  }

  public drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

describe('Connection', () => {
  let sockets: FakeSocket[];
  let onOpen: jest.Mock;
  let onClose: jest.Mock;
  let onEvent: jest.Mock;
  let connection: Connection;

  function lastSocket(): FakeSocket {
    return sockets[sockets.length - 1];
  }

  beforeEach(() => {
    jest.useFakeTimers();
    sockets = [];
    onOpen = jest.fn();
    onClose = jest.fn();
    onEvent = jest.fn();
    connection = new Connection({
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onOpen,
      onClose,
      onEvent
    });
    connection.connect();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('matches responses to requests, in any order', async () => {
    lastSocket().open();
    const first = connection.request('a', { x: 1 });
    const second = connection.request('b');
    const [a, b] = lastSocket().sent;
    expect(a).toEqual({ method: 'a', params: { x: 1 }, requestId: expect.any(String) });
    lastSocket().reply({ requestId: b.requestId, error: 'denied' });
    lastSocket().reply({ requestId: 'other', result: 0 });
    lastSocket().reply('not json');
    lastSocket().reply('null');
    lastSocket().reply({ requestId: a.requestId, result: 5 });
    await expect(first).resolves.toBe(5);
    await expect(second).rejects.toThrow('denied');
  });

  test('passes on what the server sends by itself', () => {
    lastSocket().open();
    lastSocket().reply({ id: 'state', result: { cameras: [] } });
    lastSocket().reply({ id: 7, result: 'something else' });
    expect(onEvent.mock.calls).toEqual([['state', { cameras: [] }]]);
  });

  test('rejects requests that cannot be sent or answered', async () => {
    await expect(connection.request('a')).rejects.toThrow('Not connected');
    lastSocket().open();
    const slow = connection.request('a', {}, 1000);
    const slowResult = expect(slow).rejects.toThrow('did not respond in time');
    await jest.advanceTimersByTimeAsync(1000);
    await slowResult;
    const lost = connection.request('b');
    lastSocket().drop();
    await expect(lost).rejects.toThrow('was lost');
  });

  test('reconnects ever more slowly, and quickly again after a success', () => {
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const count = sockets.length;
      lastSocket().drop();
      const start = Date.now();
      while (sockets.length === count) {
        jest.advanceTimersByTime(500);
      }
      delays.push(Date.now() - start);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
    expect(onClose.mock.calls).toEqual(Array(6).fill([false]));
    lastSocket().open();
    lastSocket().drop();
    expect(onClose).toHaveBeenLastCalledWith(true);
    jest.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(8);
  });

  test('can be told to reconnect immediately, without a duplicate later', () => {
    lastSocket().drop();
    connection.connect();
    connection.connect();
    expect(sockets).toHaveLength(2);
    lastSocket().open();
    jest.advanceTimersByTime(15000);
    expect(sockets).toHaveLength(2);
  });

  test('gives up on a connection attempt that hangs', () => {
    const stuck = lastSocket();
    jest.advanceTimersByTime(10000);
    expect(stuck.close).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledWith(false);
  });

  test('replaces a connection that no longer answers', async () => {
    const dead = lastSocket();
    dead.open();
    await jest.advanceTimersByTimeAsync(20000);
    expect(dead.sent.map((message) => message.method)).toEqual(['ping']);
    dead.reply({ requestId: dead.sent[0].requestId, result: 'pong' });
    await jest.advanceTimersByTimeAsync(20000);
    expect(dead.sent).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(5000);
    expect(dead.close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
  });

  test('is not disturbed by late events of a replaced connection', async () => {
    const old = lastSocket();
    old.open();
    await jest.advanceTimersByTimeAsync(26000);
    lastSocket().open();
    onClose.mockClear();
    old.drop();
    old.open();
    expect(onClose).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(connection.isOpen).toBe(true);
  });
});

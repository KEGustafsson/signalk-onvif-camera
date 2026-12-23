import { EventEmitter } from 'events';

import { startMjpegStream } from '../lib/mjpeg-stream';
import type { Frame } from '../lib/frame-broker';
import type { HttpResponseLike } from '../lib/types';

class StubResponse extends EventEmitter {
  public isFull = false;
  public readonly chunks: Array<string | Buffer> = [];
  public readonly writeHead = jest.fn();
  public readonly flushHeaders = jest.fn();
  public readonly end = jest.fn();
  public readonly destroy = jest.fn();
  public readonly socket = { setNoDelay: jest.fn() };

  public write(chunk: string | Buffer): boolean {
    this.chunks.push(chunk);
    return !this.isFull;
  }

  public get frameCount(): number {
    return this.chunks.filter((chunk) => Buffer.isBuffer(chunk)).length;
  }
}

const frame: Frame = { headers: { 'content-type': 'image/png' }, body: Buffer.from('image'), capturedAt: 1234 };

describe('startMjpegStream', () => {
  let response: StubResponse;
  let getFrame: jest.Mock<Promise<Frame> | null, []>;
  let onEnd: jest.Mock;

  function start(): ReturnType<typeof startMjpegStream> {
    return startMjpegStream(response as unknown as HttpResponseLike, { interval: 100, getFrame, onEnd, stallTimeout: 1000 });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    response = new StubResponse();
    getFrame = jest.fn(() => Promise.resolve(frame));
    onEnd = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('sends an image per interval, not counting the time to fetch it', async () => {
    getFrame.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(frame), 40)));
    start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(response.frameCount).toBe(10);
    expect(response.chunks.join('')).toContain('Content-Type: image/png\r\nContent-Length: 5\r\nX-Captured-At: 1234\r\n\r\nimage\r\n--mjpegboundary\r\n');
  });

  test('waits for a slow viewer, then continues with a current image', async () => {
    response.isFull = true;
    start();
    await jest.advanceTimersByTimeAsync(900);
    expect(getFrame).toHaveBeenCalledTimes(1);
    response.isFull = false;
    response.emit('drain');
    await jest.advanceTimersByTimeAsync(100);
    expect(getFrame.mock.calls.length).toBeGreaterThan(1);
    expect(onEnd).not.toHaveBeenCalled();
  });

  test('keeps its pace when the clock of the server is set back', async () => {
    start();
    jest.setSystemTime(Date.now() - 3600000);
    await jest.advanceTimersByTimeAsync(450);
    expect(response.frameCount).toBe(5);
  });

  test('ends when there are no more images', async () => {
    getFrame.mockReturnValueOnce(Promise.resolve(frame)).mockReturnValueOnce(null);
    start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(response.frameCount).toBe(1);
    expect(response.end).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  test('lets the caller finish before it reports an early end', async () => {
    getFrame.mockReturnValue(null);
    start();
    expect(onEnd).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(0);
    expect(response.end).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  test('disconnects a viewer that has stopped reading', async () => {
    response.isFull = true;
    start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(response.destroy).toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  test('retries a failing camera ever more slowly, and goes on when it is back', async () => {
    getFrame.mockRejectedValue(new Error('offline'));
    start();
    await jest.advanceTimersByTimeAsync(999);
    // After 0, 200 and 600 ms.
    expect(getFrame).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(3600000);
    expect(getFrame.mock.calls.length).toBeLessThan(730); // At most every 5 seconds.
    expect(onEnd).not.toHaveBeenCalled();
    getFrame.mockResolvedValue(frame);
    await jest.advanceTimersByTimeAsync(6000);
    expect(response.frameCount).toBeGreaterThan(10);
  });

  test('resumes the normal rate after a failure', async () => {
    getFrame.mockRejectedValueOnce(new Error('hiccup'));
    start();
    await jest.advanceTimersByTimeAsync(450);
    expect(response.frameCount).toBe(3);
  });

  test.each(['close', 'error'])('stops on %s and ends only once', async (event) => {
    const stream = start();
    await jest.advanceTimersByTimeAsync(10);
    response.emit(event);
    stream.abort();
    const calls = getFrame.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1000);
    expect(getFrame).toHaveBeenCalledTimes(calls);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});

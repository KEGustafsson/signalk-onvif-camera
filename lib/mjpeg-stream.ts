/**
 * Serves a sequence of camera images as an MJPEG stream.
 */

import type { Frame } from './frame-broker';
import type { HttpResponseLike } from './types';

const { getServerTime } = require('./server-clock') as typeof import('./server-clock');

export interface MjpegStreamOptions {
  /** Milliseconds between images. */
  interval: number;
  /** Gets the next image, or returns null when there will be no more. */
  getFrame(): Promise<Frame> | null;
  onEnd(): void;
  /** Milliseconds without the viewer taking an image before giving up. */
  stallTimeout?: number;
}

export interface MjpegStream {
  abort(): void;
}

/** Tells clients how old an image is; see getServerTime(). */
export const CAPTURE_TIME_HEADER = 'X-Captured-At';
const BOUNDARY = 'mjpegboundary';
const DEFAULT_STALL_TIMEOUT_MS = 30000;
const MAX_RETRY_DELAY_MS = 5000;
const KEEP_ALIVE_DELAY_MS = 30000;

export function startMjpegStream(res: HttpResponseLike, options: MjpegStreamOptions): MjpegStream {
  const stallTimeout = options.stallTimeout ?? DEFAULT_STALL_TIMEOUT_MS + 2 * options.interval;
  let isActive = true;
  let wake: (() => void) | null = null;

  /** Waits for the given time or until the stream is stopped or drained. */
  const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => wake?.(), milliseconds);
    wake = () => {
      clearTimeout(timer);
      wake = null;
      resolve();
    };
  });

  const stop = (): void => {
    if (!isActive) {
      return;
    }
    isActive = false;
    wake?.();
    options.onEnd();
    res.end();
  };

  // The response, unlike the request, reliably reports that the viewer has left.
  res.on('close', stop);
  res.on('error', stop);

  res.writeHead(200, {
    'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'Pragma': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff'
  });
  // Send headers and frames without delay, also through proxies.
  res.flushHeaders();
  res.socket?.setNoDelay(true);
  // While there are no images to send, this is what notices that a viewer is gone.
  res.socket?.setKeepAlive?.(true, KEEP_ALIVE_DELAY_MS);

  const run = async (): Promise<void> => {
    let failures = 0;
    res.write(`--${BOUNDARY}\r\n`);

    while (isActive) {
      const startedAt = getServerTime();
      let delay = options.interval;
      try {
        const frame = await options.getFrame();
        if (!isActive) {
          return;
        }
        if (!frame) {
          stop();
          return;
        }
        failures = 0;
        res.write(`Content-Type: ${frame.headers['content-type'] ?? 'image/jpeg'}\r\nContent-Length: ${frame.body.length}\r\n${CAPTURE_TIME_HEADER}: ${frame.capturedAt}\r\n\r\n`);
        res.write(frame.body);
        // Browsers show an image once they see the boundary that ends it, so send
        // it right away rather than together with the next image.
        if (!res.write(`\r\n--${BOUNDARY}\r\n`)) {
          // The viewer is slower than the camera. Wait instead of queueing images
          // in memory; it then gets the latest image rather than a delayed one.
          const drainStartedAt = getServerTime();
          let isDrained = false;
          res.once('drain', () => {
            isDrained = true;
            wake?.();
          });
          await pause(stallTimeout);
          if (!isDrained && getServerTime() - drainStartedAt >= stallTimeout) {
            // A viewer that reads nothing would never notice an orderly end.
            res.destroy();
            stop();
          }
        }
      } catch (_error) {
        failures += 1;
        // The camera may be back at any time. Ending the stream would leave web
        // pages with a frozen image, as they do not load it again by themselves.
        delay = Math.min(options.interval * 2 ** failures, MAX_RETRY_DELAY_MS);
      }
      if (isActive) {
        await pause(Math.max(0, delay - (getServerTime() - startedAt)));
      }
    }
  };
  void run();

  return { abort: stop };
}

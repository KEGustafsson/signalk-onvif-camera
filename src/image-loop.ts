/**
 * Keeps an image up to date by loading it again and again.
 */

export interface ImageLoopOptions {
  /** Milliseconds from one load to the next. */
  interval: number;
  /**
   * Loads and shows the current image, or a series of images, calling onImage
   * after each one.
   */
  refresh(signal: AbortSignal, onImage: () => void): Promise<void>;
  onError(error: Error): void;
  /** Resolves when it makes sense to load images, e.g. when the page is visible. */
  whenNeeded(signal: AbortSignal): Promise<void>;
}

const MIN_IMAGE_TIMEOUT_MS = 20000;
const MAX_RETRY_DELAY_MS = 5000;

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish);
  });
}

/** Stops waiting for something that cannot be cancelled itself. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('Aborted'));
    signal.addEventListener('abort', abort);
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Runs until the signal is aborted. */
export async function runImageLoop({ interval, refresh, onError, whenNeeded }: ImageLoopOptions, signal: AbortSignal): Promise<void> {
  const timeout = Math.max(MIN_IMAGE_TIMEOUT_MS, 3 * interval);
  let failures = 0;
  while (!signal.aborted) {
    await whenNeeded(signal);
    if (signal.aborted) {
      return;
    }
    const startedAt = Date.now();
    let delay = interval;
    const attempt = new AbortController();
    const cancel = (): void => attempt.abort();
    let timer = setTimeout(cancel, timeout);
    const onImage = (): void => {
      failures = 0;
      clearTimeout(timer);
      timer = setTimeout(cancel, timeout);
    };
    signal.addEventListener('abort', cancel);
    try {
      await refresh(attempt.signal, onImage);
      failures = 0;
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      failures += 1;
      delay = Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_DELAY_MS);
      onError(attempt.signal.aborted ? new Error('No image was received from the camera for some time') : error as Error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
    // After an error, count from now: a series of images may have run for long.
    await sleep(failures > 0 ? delay : Math.max(0, delay - (Date.now() - startedAt)), signal);
  }
}

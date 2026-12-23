/**
 * Keeps an <img> element showing the current picture of a camera.
 */

import { abortable, runImageLoop } from './image-loop';
import { parseCaptureTime, readMjpeg } from './mjpeg';
import { serverClock } from './server-clock';

export interface FeedSource {
  snapshotUrl: string;
  /** The video stream, or null to load single pictures. */
  mjpegUrl: string | null;
  /** Milliseconds between single pictures. */
  interval: number;
}

export interface ImageFeedOptions {
  image: HTMLImageElement;
  /** Fetches a picture as a data URL without HTTP. */
  fetchSnapshot(): Promise<{ image: string; capturedAt: number }>;
  onImage?(): void;
  /** Called when a picture could not be loaded. Loading continues regardless. */
  onProblem?(message: string): void;
}

/**
 * Older Signal K servers restrict plugin URLs to administrators, while the
 * WebSocket is open to everyone who may view cameras.
 */
export const httpAccess = { isForbidden: false };

/** How long to load single pictures after the video stream could not be started. */
const STREAM_RETRY_MS = 30000;
// A connection that is too slow for the video queues it, so that every picture is
// late. Single pictures are only requested one at a time and stay current.
const LATE_AGE_MS = 2000;
const MAX_LATE_IMAGES = 5;
const SLOW_CONNECTION_RETRY_MS = 300000;

export class ImageFeed {
  /** When the picture on display was taken, or null when there is none. */
  public imageAt: number | null = null;
  /** The picture on display, as a data URL if it is not a Blob. */
  public picture: Blob | string | null = null;
  private running: AbortController | null = null;
  private objectUrl: string | null = null;
  private streamAllowedAt = 0;
  private isInView = false;
  private checkVisibility: (() => void) | null = null;

  constructor(private readonly options: ImageFeedOptions) {
    new IntersectionObserver((entries) => {
      this.isInView = entries[entries.length - 1].isIntersecting;
      this.checkVisibility?.();
    }).observe(options.image);
  }

  public get isRunning(): boolean {
    return this.running !== null;
  }

  public show(source: FeedSource): void {
    this.stop();
    this.streamAllowedAt = 0;
    this.running = new AbortController();
    void runImageLoop({
      interval: source.interval,
      refresh: (signal, onImage) => (source.mjpegUrl && !httpAccess.isForbidden && Date.now() >= this.streamAllowedAt
        ? this.showStream(source.mjpegUrl, signal, onImage)
        : this.showSnapshot(source.snapshotUrl, signal)),
      onError: (error) => this.options.onProblem?.(error.message),
      whenNeeded: (signal) => this.whenVisible(signal)
    }, this.running.signal);
  }

  /** Stops loading, leaving the last picture in place. */
  public stop(): void {
    this.running?.abort();
    this.running = null;
  }

  public clear(): void {
    this.stop();
    this.options.image.removeAttribute('src');
    this.setObjectUrl(null);
    this.imageAt = null;
    this.picture = null;
  }

  private whenVisible(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = (): void => {
        if ((this.isInView && !document.hidden) || signal.aborted) {
          this.checkVisibility = null;
          document.removeEventListener('visibilitychange', check);
          signal.removeEventListener('abort', check);
          resolve();
        }
      };
      this.checkVisibility = check;
      document.addEventListener('visibilitychange', check);
      signal.addEventListener('abort', check);
      check();
    });
  }

  private async showStream(url: string, signal: AbortSignal, onImage: () => void): Promise<void> {
    let response;
    try {
      response = await this.request(url, signal);
    } catch (error) {
      // The server limits the number of streams, but not of single pictures.
      this.streamAllowedAt = Date.now() + STREAM_RETRY_MS;
      throw error;
    }
    if (!response.body) {
      throw new Error('The video stream is not available');
    }
    // Reading at the pace of displaying makes the server skip pictures that this
    // device is too slow for.
    let lateImages = 0;
    for await (const { image, capturedAt } of readMjpeg(response.body)) {
      const age = await this.display(image, capturedAt, signal);
      onImage();
      lateImages = age > LATE_AGE_MS ? lateImages + 1 : 0;
      if (lateImages >= MAX_LATE_IMAGES) {
        this.streamAllowedAt = Date.now() + SLOW_CONNECTION_RETRY_MS;
        return;
      }
      if (document.hidden) {
        return;
      }
    }
    throw new Error('The camera has stopped sending video');
  }

  private async showSnapshot(url: string, signal: AbortSignal): Promise<void> {
    const { image, capturedAt } = await this.loadSnapshot(url, signal);
    await this.display(image, capturedAt, signal);
  }

  private async loadSnapshot(url: string, signal: AbortSignal): Promise<{ image: Blob | string; capturedAt: number | null }> {
    if (!httpAccess.isForbidden) {
      try {
        const response = await this.request(url, signal);
        return { image: await response.blob(), capturedAt: parseCaptureTime(response.headers.get('X-Captured-At')) };
      } catch (error) {
        if (!httpAccess.isForbidden) {
          throw error;
        }
      }
    }
    return abortable(this.options.fetchSnapshot(), signal);
  }

  private async request(url: string, signal: AbortSignal): Promise<Response> {
    const response = await fetch(url, { signal, cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) {
      httpAccess.isForbidden ||= response.status === 401 || response.status === 403;
      throw new Error((await response.text()).slice(0, 200) || response.statusText);
    }
    return response;
  }

  /** @returns how old the picture is */
  private async display(picture: Blob | string, capturedAt: number | null, signal: AbortSignal): Promise<number> {
    if (signal.aborted) {
      return 0;
    }
    const { image } = this.options;
    const isBlob = typeof picture !== 'string';
    const url = isBlob ? URL.createObjectURL(picture) : picture;
    let problem: Error | null = null;
    try {
      image.src = url;
      await image.decode();
    } catch (error) {
      problem = new Error('The picture could not be displayed', { cause: error });
    }
    if (image.getAttribute('src') !== url) {
      // Another picture, or none, has taken its place in the meantime.
      if (isBlob) {
        URL.revokeObjectURL(url);
      }
      return 0;
    }
    this.setObjectUrl(isBlob ? url : null);
    if (problem) {
      throw problem;
    }
    const now = Date.now();
    this.imageAt = Math.min(now, (capturedAt !== null && serverClock.toLocal(capturedAt)) || now);
    this.picture = picture;
    this.options.onImage?.();
    return now - this.imageAt;
  }

  private setObjectUrl(url: string | null): void {
    if (this.objectUrl && this.objectUrl !== url) {
      URL.revokeObjectURL(this.objectUrl);
    }
    this.objectUrl = url;
  }
}

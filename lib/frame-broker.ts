/**
 * Fetches images from cameras on behalf of all viewers.
 *
 * Cameras have weak processors, and every viewer used to poll them separately.
 * The broker makes the load on a camera independent of the number of viewers:
 * simultaneous requests share one fetch, and an image younger than the refresh
 * interval is reused.
 */

import type { Camera } from './device-registry';
import type { OnvifDeviceLike, SnapshotResponse } from './types';

const { isUnauthorized } = require('./modules/http-client') as typeof import('./modules/http-client');
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');

export interface Frame extends SnapshotResponse {
  /** When the image was requested from the camera, in the time of getServerTime(). */
  capturedAt: number;
}

export interface FrameBrokerOptions {
  /** Milliseconds for which an image counts as current. */
  maxAge: number;
  onFrame?(camera: Camera): void;
  onFailure?(camera: Camera, error: Error): void;
}

export class EmptyFrameError extends Error {
  constructor() {
    super('Snapshot returned no data');
  }
}

export type ProfileSelection = string | number | undefined;

// More attempts with a rejected password could make the camera lock the account.
const REJECTED_RETRY_DELAY_MS = 60000;

export class FrameBroker {
  private readonly frames = new Map<string, { device: OnvifDeviceLike; frame: Promise<Frame> }>();

  constructor(private readonly options: FrameBrokerOptions) {}

  public getFrame(camera: Camera, profile?: ProfileSelection): Promise<Frame> {
    const { device } = camera;
    const token = profile === undefined ? device.getCurrentProfile()?.token : device.getProfile(profile)?.token;
    const key = JSON.stringify([camera.address, token]);
    const current = this.frames.get(key);
    // After connecting again, for example with another password, start afresh.
    if (current?.device === device) {
      return current.frame;
    }

    const startedAt = getServerTime();
    const frame = this.fetchFrame(device, profile);
    this.frames.set(key, { device, frame });
    const forget = (): void => {
      if (this.frames.get(key)?.frame === frame) {
        this.frames.delete(key);
      }
    };
    const forgetAt = (time: number): void => {
      const remaining = time - getServerTime();
      if (remaining > 0) {
        setTimeout(forget, remaining).unref();
      } else {
        forget();
      }
    };
    frame.then(() => {
      this.options.onFrame?.(camera);
      forgetAt(startedAt + this.options.maxAge);
    }, (error: Error) => {
      this.options.onFailure?.(camera, error);
      forgetAt(isUnauthorized(error) ? startedAt + REJECTED_RETRY_DELAY_MS : 0);
    });
    return frame;
  }

  private fetchFrame(device: OnvifDeviceLike, profile: ProfileSelection): Promise<Frame> {
    const capturedAt = getServerTime();
    return new Promise((resolve, reject) => {
      const onResult = (error: Error | null, result?: SnapshotResponse): void => {
        if (error) {
          reject(error);
        } else if (!result?.body?.length) {
          reject(new EmptyFrameError());
        } else {
          resolve({ ...result, capturedAt });
        }
      };
      if (profile === undefined) {
        device.fetchSnapshot(onResult);
      } else {
        device.fetchSnapshotForProfile(profile, onResult);
      }
    });
  }
}

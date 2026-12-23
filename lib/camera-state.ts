/**
 * Describes cameras to the webapp.
 */

import type { Camera, DeviceRegistry } from './device-registry';
import type { ProfileInfo } from './types';

const { isNoResponse, isUnauthorized } = require('./modules/http-client') as typeof import('./modules/http-client');

export interface CameraDescription {
  address: string;
  name: string;
  status: ReturnType<DeviceRegistry['getStatus']>['status'];
  /** Why the camera is not connected, in its own or our words. */
  message: string | null;
  isConfigured: boolean;
  /** What its Camera List entry says, for administrators only. Never the password itself. */
  settings: { name: string | null; userName: string | null; hasPassword: boolean } | null;
  hasPtz: boolean;
  model: string | null;
  profiles: Array<{ token: string; name: string; width: number | null; height: number | null; encoding: string | null }>;
  /** The profile for small images, or null to use the default. */
  previewProfile: string | null;
  snapshotUrl: string;
  mjpegUrl: string;
  streams: { rtsp: string; http: string };
}

const MIN_PREVIEW_WIDTH = 320;

/** Picks the smallest video profile that still makes a good small image. */
export function getPreviewProfile(profiles: ProfileInfo[]): string | null {
  const sized = profiles
    .map(({ token, video }) => ({ token, width: video.encoder?.resolution.width ?? 0 }))
    .filter(({ width }) => width > 0)
    .sort((a, b) => a.width - b.width);
  return (sized.find(({ width }) => width >= MIN_PREVIEW_WIDTH) ?? sized[sized.length - 1])?.token ?? null;
}

/** Tells whoever sets up a camera what to do about a failed connection. */
export function describeConnectionError(error: unknown): string {
  if (isUnauthorized(error)) {
    return 'The camera does not accept this user name or password.';
  }
  if (isNoResponse(error)) {
    return 'Nothing answers at this address. Check the address and that the camera is switched on.';
  }
  const details = (error as Error).message.replace(/^Failed to initialize the device: /, '');
  return `The device at this address does not respond like an ONVIF camera: ${details}`;
}

export function describeCamera(
  registry: DeviceRegistry,
  camera: Camera,
  { urls, canConfigure }: { urls: { snapshot: string; mjpeg: string }; canConfigure: boolean }
): CameraDescription {
  const { config, device } = camera;
  const profiles = device.getProfileList();
  const information = device.getInformation();
  const stream = device.getCurrentProfile()?.stream;
  return {
    address: camera.address,
    name: camera.name,
    ...registry.getStatus(camera),
    isConfigured: config !== undefined,
    settings: config && canConfigure ? { name: config.name, userName: config.userName, hasPassword: config.hasPassword } : null,
    hasPtz: Boolean(device.services.ptz),
    model: [information?.Manufacturer, information?.Model].filter(Boolean).join(' ') || null,
    profiles: profiles.map(({ token, name, video: { encoder } }) => ({
      token,
      name,
      width: encoder?.resolution.width || null,
      height: encoder?.resolution.height || null,
      encoding: encoder?.encoding || null
    })),
    previewProfile: getPreviewProfile(profiles),
    snapshotUrl: urls.snapshot,
    mjpegUrl: urls.mjpeg,
    streams: { rtsp: stream?.rtsp ?? '', http: stream?.http ?? '' }
  };
}

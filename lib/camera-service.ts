/**
 * What the HTTP and WebSocket APIs need from the running plugin.
 */

import type { Camera, DeviceRegistry } from './device-registry';
import type { FrameBroker, ProfileSelection } from './frame-broker';
import type { SnapshotResponse, UnknownRecord } from './types';

export interface CameraService {
  readonly registry: DeviceRegistry;
  readonly frames: FrameBroker;
  readonly snapshotInterval: number;
}

/** An error whose message is meant for the client, with a matching HTTP status. */
export class ClientError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

/** Reads a profile token or index from request parameters. */
export function getProfileSelection(params: UnknownRecord): ProfileSelection {
  for (const value of [params.token, params.profile]) {
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  }
  const { index } = params;
  if (typeof index === 'number') {
    return index;
  }
  return typeof index === 'string' && /^\d+$/.test(index) ? Number(index) : undefined;
}

/** Fetches the current image of a camera, connecting to it first if needed. */
export async function getSnapshot({ registry, frames }: CameraService, camera: Camera, profile: ProfileSelection): Promise<SnapshotResponse> {
  await registry.ensureConnected(camera);
  if (profile !== undefined && !camera.device.getProfile(profile)) {
    throw new ClientError(`Profile not found: ${profile}`, 404);
  }
  return frames.getFrame(camera, profile);
}

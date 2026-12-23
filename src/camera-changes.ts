import type { Camera } from './types';

export interface CameraFields {
  address: string;
  name: string;
  user: string;
  pass: string;
}

/**
 * Works out what to send for the fields of the camera dialog. What has not been
 * touched is left out, so that it stays as it is, and what has been emptied is
 * sent as such, to return to the default.
 */
export function getCameraChanges(camera: Pick<Camera, 'settings'> | null, fields: CameraFields): Record<string, string | undefined> {
  const settings = camera?.settings;
  const name = fields.name.trim();
  const isUserChanged = fields.user !== (settings?.userName ?? '');
  return {
    address: fields.address.trim(),
    name: name === (settings?.name ?? '') ? undefined : name,
    user: isUserChanged ? fields.user : undefined,
    // A password belongs to its user: that of another one is of no use.
    pass: fields.pass || (isUserChanged ? '' : undefined)
  };
}

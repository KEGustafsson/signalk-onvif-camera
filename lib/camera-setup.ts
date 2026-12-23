/**
 * Adds, changes and removes entries of the Camera List on behalf of the webapp.
 */

import type { UnknownRecord } from './types';

const { ClientError } = require('./camera-service') as typeof import('./camera-service');
const { getEffectivePort, parseCameraAddress } = require('./camera-config') as typeof import('./camera-config');

export interface CameraEntry {
  address: string;
  /** Undefined values leave an existing entry as it is, empty ones return to the default. */
  name?: string;
  userName?: string;
  password?: string;
}

const MAX_LENGTH = 255;

function isSameEndpoint(a: string, b: string): boolean {
  const [first, second] = [parseCameraAddress(a), parseCameraAddress(b)];
  return first !== null && second !== null
    && first.host === second.host
    && getEffectivePort(new URL(first.xaddr)) === getEffectivePort(new URL(second.xaddr));
}

export function readCameraEntry({ address, name, user, pass }: UnknownRecord): CameraEntry {
  for (const value of [name, user, pass]) {
    if (value !== undefined && (typeof value !== 'string' || value.length > MAX_LENGTH)) {
      throw new ClientError('Invalid camera settings', 400);
    }
  }
  if (typeof address !== 'string' || address.length > MAX_LENGTH || !parseCameraAddress(address)) {
    throw new ClientError('Enter the address of the camera, for example 192.168.1.50 or camera.local', 400);
  }
  return {
    address: address.trim(),
    name: (name as string | undefined)?.trim(),
    userName: user as string | undefined,
    password: pass as string | undefined
  };
}

/**
 * Returns a copy of a Camera List with an entry added or changed.
 * @param nickname the nickname that is in use, to keep unless the entry has one
 */
export function saveCameraEntry(list: unknown, entry: CameraEntry, nickname?: string): UnknownRecord[] {
  const entries = Array.isArray(list) ? list as UnknownRecord[] : [];
  const index = entries.findIndex((existing) => isSameEndpoint(String(existing?.address ?? ''), entry.address));
  const existing = entries[index] as UnknownRecord | undefined;
  const changed: UnknownRecord = { ...existing, address: existing?.address ?? entry.address };
  const change = (key: 'name' | 'userName' | 'password', value: string | undefined): void => {
    if (value) {
      changed[key] = value;
    } else if (value !== undefined) {
      delete changed[key];
    }
  };
  change('name', entry.name);
  change('userName', entry.userName);
  change('password', entry.password);
  if (changed.userName && entry.password === '') {
    // A user without a password is not the same as the default password.
    changed.password = '';
  }
  if (nickname && !changed.nickname) {
    changed.nickname = nickname;
  }
  return existing ? entries.map((item) => (item === existing ? changed : item)) : [...entries, changed];
}

/** Returns a copy of a Camera List without the entry for an address. */
export function removeCameraEntry(list: unknown, address: string): UnknownRecord[] {
  const entries = Array.isArray(list) ? list as UnknownRecord[] : [];
  return entries.filter((existing) => !isSameEndpoint(String(existing?.address ?? ''), address));
}

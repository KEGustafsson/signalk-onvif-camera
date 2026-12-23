/**
 * Interprets the Camera List of the plugin configuration.
 */

import { lookup } from 'dns/promises';
import { isIP } from 'net';

import type { UnknownRecord } from './types';

export interface Credentials {
  user: string;
  pass: string;
}

export interface CameraEndpoint {
  /** Lower-case host name or IP address, without IPv6 brackets. */
  host: string;
  /** Null when the address does not name an HTTP port. */
  port: number | null;
  /** URL of the camera's ONVIF device service. */
  xaddr: string;
  /** Whether the address names a port, so that no other one is meant. */
  isExact: boolean;
}

export interface CameraConfig extends CameraEndpoint {
  /** The address as it was entered. */
  address: string;
  /** The IP addresses the host name resolves to, once known. */
  resolvedHosts?: string[];
  /** The display name, or null to use the name the camera reports. */
  name: string | null;
  /** Unique, valid Signal K path segment. */
  nickname: string;
  credentials: Credentials;
  /** The entry's own user name, or null when it uses the default one. */
  userName: string | null;
  hasPassword: boolean;
}

const DEVICE_SERVICE_PATH = '/onvif/device_service';

// sensors.camera.ptz.* are the PUT paths of the PTZ API.
const RESERVED_NICKNAMES = new Set(['ptz']);

function toText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

/**
 * Normalizes a camera address into a key identifying its host, so that an
 * address typed by hand, possibly with a scheme, port, path or different casing,
 * can be compared to the address a camera is discovered under.
 */
export function normalizeAddressKey(address: string): string {
  // Keep only the host[:port] part, without the credentials a URL may contain.
  const authority = address.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/^.*@/, '');
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end === -1 ? authority : authority.slice(1, end);
  }
  // Only strip a port after a single colon: a bare IPv6 literal such as fe80::1
  // has several and must be left intact.
  const colon = authority.indexOf(':');
  return colon !== -1 && colon === authority.lastIndexOf(':') ? authority.slice(0, colon) : authority;
}

/** The port that an address spells out, or null. */
export function getNamedPort(address: string): number | null {
  const port = address.trim().match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#]*@)?(?:\[[^\]]*\]|[^:/?#]*):(\d+)(?:[/?#]|$)/i)?.[1];
  return port === undefined ? null : Number(port);
}

/** Interprets an address in any form accepted in the Camera List. */
export function parseCameraAddress(address: string): CameraEndpoint | null {
  const text = address.trim();
  const host = normalizeAddressKey(text);
  if (!host) {
    return null;
  }
  const urlHost = host.includes(':') ? `[${host}]` : host;
  const scheme = text.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  const isBareIpv6 = !scheme && !text.startsWith('[') && host.includes(':');

  // A stream URL such as rtsp://camera:554/live only tells us the host.
  const isHttp = !scheme || scheme === 'http' || scheme === 'https';
  let url: URL;
  try {
    url = new URL(!isHttp || isBareIpv6 ? `http://${urlHost}` : (scheme ? text : `http://${text}`));
  } catch (_error) {
    return null;
  }
  if (url.pathname === '/') {
    url.pathname = DEVICE_SERVICE_PATH;
  }
  // Credentials belong in their own fields, not in a URL that may be displayed.
  url.username = '';
  url.password = '';
  const port = url.port ? Number(url.port) : null;
  return { host, port, xaddr: url.href, isExact: isHttp && !isBareIpv6 && getNamedPort(text) !== null };
}

export function parseHttpUrl(text: string | undefined): URL | null {
  try {
    const url = new URL(text ?? '');
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch (_error) {
    return null;
  }
}

/** The port a URL refers to, whether or not it is spelled out. */
export function getEffectivePort(url: URL): number {
  return url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
}

export function toPathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
}

/** Creates a Signal K path segment that is not taken yet. */
export function createNickname(preferred: string, host: string, taken: Set<string>): string {
  let base = toPathSegment(preferred);
  if (!/[a-z0-9]/.test(base) || RESERVED_NICKNAMES.has(base)) {
    base = 'camera_' + toPathSegment(RESERVED_NICKNAMES.has(base) ? base : host);
  }
  let nickname = base;
  for (let suffix = 2; taken.has(nickname); suffix++) {
    nickname = `${base}_${suffix}`;
  }
  taken.add(nickname);
  return nickname;
}

export function parseCameraList(list: unknown, defaults: Credentials, log: (message: string) => void): CameraConfig[] {
  const configs: CameraConfig[] = [];
  const nicknames = new Set<string>();
  (Array.isArray(list) ? list : []).forEach((item) => {
    const entry = (typeof item === 'object' && item !== null ? item : {}) as UnknownRecord;
    const address = toText(entry.address);
    if (!address) {
      log('Ignoring Camera List entry without an address; per-camera username/password require the camera address to be set');
      return;
    }
    const endpoint = parseCameraAddress(address);
    if (!endpoint) {
      log(`Ignoring Camera List entry with the invalid address '${address}'`);
      return;
    }
    const name = toText(entry.name);
    configs.push({
      ...endpoint,
      address,
      name: name || null,
      nickname: createNickname(toText(entry.nickname) || name || address, endpoint.host, nicknames),
      credentials: {
        user: typeof entry.userName === 'string' ? entry.userName : defaults.user,
        pass: typeof entry.password === 'string' ? entry.password : defaults.pass
      },
      userName: typeof entry.userName === 'string' ? entry.userName : null,
      hasPassword: typeof entry.password === 'string'
    });
  });
  return configs;
}

// Without a connection to the internet, name servers often do not answer at all.
const MAX_LOOKUP_WAIT_MS = 3000;

/**
 * Looks up the IP addresses of cameras configured by host name. Cameras announce
 * themselves by IP address, so this is what connects the two. Does not wait long:
 * what takes longer is used the next time.
 */
export async function resolveCameraHosts(configs: CameraConfig[]): Promise<void> {
  const lookups = configs.filter(({ host }) => isIP(host) === 0).map(async (config) => {
    try {
      // All of them: the camera may announce its IPv4 address, for example, while
      // the server prefers IPv6.
      config.resolvedHosts = (await lookup(config.host, { all: true })).map(({ address }) => address);
    } catch (_error) {
      // Not resolvable right now; the entry still works through its own address.
    }
  });
  if (lookups.length === 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(lookups),
    new Promise((resolve) => {
      timer = setTimeout(resolve, MAX_LOOKUP_WAIT_MS);
    })
  ]);
  clearTimeout(timer);
}

/** Carries over the IP addresses of host names that have been looked up before. */
export function keepResolvedHosts(configs: CameraConfig[], known: CameraConfig[]): void {
  configs.forEach((config) => {
    config.resolvedHosts = known.find(({ host }) => host === config.host)?.resolvedHosts;
  });
}

function isConfiguredHost(config: CameraConfig, url: URL): boolean {
  const host = normalizeAddressKey(url.hostname);
  return config.host === host || config.resolvedHosts?.includes(host) === true;
}

/** Whether a Camera List entry names the host and port of a URL. */
export function isConfiguredEndpoint(config: CameraConfig, xaddr: string): boolean {
  const url = new URL(xaddr);
  return isConfiguredHost(config, url) && getEffectivePort(new URL(config.xaddr)) === getEffectivePort(url);
}

/**
 * Finds the Camera List entry for a camera found at a URL. The host is enough
 * when the entry names no port and is the only one with this host. Otherwise, for
 * example with cameras behind port forwarding, the port must match too, so that no
 * device is ever sent the credentials of another one.
 */
export function findCameraConfig(configs: CameraConfig[], xaddr: string): CameraConfig | undefined {
  const candidates = configs.filter((config) => isConfiguredHost(config, new URL(xaddr)));
  if (candidates.length === 1 && !candidates[0].isExact) {
    return candidates[0];
  }
  const matches = candidates.filter((config) => isConfiguredEndpoint(config, xaddr));
  return matches.length === 1 ? matches[0] : undefined;
}

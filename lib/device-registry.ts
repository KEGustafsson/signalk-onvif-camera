/**
 * Keeps track of the cameras the plugin knows about: those in the Camera List,
 * which are always available, and those found by discovery.
 */

import type { CameraConfig, Credentials } from './camera-config';
import type { DeviceInformation, OnvifDeviceLike, OnvifDiscoveryDevice } from './types';

const { isNoResponse, isUnauthorized } = require('./modules/http-client') as typeof import('./modules/http-client');
const { PtzChannel } = require('./ptz-channel') as typeof import('./ptz-channel');
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');
const { createNickname, findCameraConfig, getEffectivePort, getNamedPort, isConfiguredEndpoint, normalizeAddressKey, parseCameraAddress, parseHttpUrl } = require('./camera-config') as typeof import('./camera-config');

export interface Camera {
  /** What clients use to refer to the camera: its host, plus the port if needed. */
  readonly address: string;
  nickname: string;
  config: CameraConfig | undefined;
  name: string;
  /** Replaced when the camera is connected again, so do not hold on to it. */
  device: OnvifDeviceLike;
  isConnected: boolean;
  /** Commands for moving the camera go through here, not to the device. */
  readonly ptz: import('./ptz-channel').PtzChannel;
}

export type CameraStatus = 'idle' | 'connecting' | 'connected' | 'unauthorized' | 'unreachable';

interface ConnectionAttempt {
  credentials: Credentials;
  /** The last time that a client has entered these credentials. */
  entry: number;
  promise: Promise<DeviceInformation | null>;
}

interface CameraState extends Camera {
  /** The name the camera has announced. */
  discoveredName: string | null;
  urn: string | null;
  xaddr: string;
  /** Whether a camera has been found at exactly this address. */
  isEndpointConfirmed: boolean;
  /** Reach every service of the camera through the address the user entered. */
  keepAddress: boolean;
  /** The credentials that worked last, or else the configured ones. */
  credentials: Credentials;
  /** How many times clients have entered credentials, and which of those are in use. */
  entryCount: number;
  currentEntry: number;
  pending: ConnectionAttempt | null;
  lastFailure: { error: Error; at: number } | null;
  missedProbes: number;
  lastSeenAt: number;
  /** How many times in a row the camera has rejected the password. */
  rejections: number;
  /** Since when the camera has not done what it was asked for, or null when all is well. */
  failingSince: number | null;
  /** When the camera may be connected again although it is connected already. */
  renewAt: number;
  /** Milliseconds between such attempts, which grow while they do not help. */
  renewalInterval: number;
}

export type DeviceFactory = new (params: { xaddr: string; keepAddr?: boolean }) => OnvifDeviceLike;

export interface DeviceRegistryOptions {
  OnvifDevice: DeviceFactory;
  configs: CameraConfig[];
  defaultCredentials: Credentials;
  /** Called whenever a camera has been connected, no matter by whom. */
  onConnected?(camera: Camera, information: DeviceInformation | null): void;
  /** Called when anything about the known cameras has changed. */
  onChange?(): void;
  /** Called when a connected camera has not responded for a while. */
  onConnectionLost?(camera: Camera): void;
  log(message: string): void;
}

// Discovery uses UDP, so a healthy camera's reply is easily lost. Forget a
// camera only after it has been silent for this many probes in a row.
const MAX_MISSED_PROBES = 3;
const RECENTLY_SEEN_MS = 60000;
// A camera that has not given what was asked for this long is connected again.
const FAILING_LIMIT_MS = 15000;
// If that did not help, wait longer and longer before doing it again.
const MIN_RENEWAL_INTERVAL_MS = 15000;
const MAX_RENEWAL_INTERVAL_MS = 600000;
// Clients poll for images many times a second. After a failed connection, wait
// before trying again.
const RECONNECT_DELAY_MS = 10000;
// Repeated wrong passwords make cameras lock the account, so wait much longer,
// and twice as long each time.
const MIN_REJECTED_DELAY_MS = 300000;
const MAX_REJECTED_DELAY_MS = 3600000;

function isSameCredentials(a: Credentials, b: Credentials): boolean {
  return a.user === b.user && a.pass === b.pass;
}

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch (_error) {
    return name;
  }
}

export class DeviceRegistry {
  private readonly cameras = new Map<string, CameraState>();
  /** The entries of the Camera List that are used, without repeated ones. */
  private readonly configs: CameraConfig[] = [];

  constructor(private readonly options: DeviceRegistryOptions) {
    options.configs.forEach((config) => this.addConfigured(config));
  }

  /** Applies a changed Camera List without affecting cameras that stay the same. */
  public reconfigure(configs: CameraConfig[]): void {
    const cameras = Array.from(this.cameras.values());
    const previous = new Map(cameras.map((camera) => [camera, { config: camera.config, credentials: this.getConfiguredCredentials(camera) }]));
    this.configs.length = 0;
    cameras.forEach((camera) => {
      camera.config = undefined;
    });
    configs.forEach((config) => {
      const camera = cameras.find((candidate) => {
        const old = previous.get(candidate)?.config;
        return candidate.config === undefined && (isConfiguredEndpoint(config, candidate.xaddr) || (old && isConfiguredEndpoint(config, old.xaddr)));
      });
      if (camera) {
        camera.config = config;
        this.configs.push(config);
      } else {
        this.addConfigured(config);
      }
    });
    const nicknames = new Set(this.configs.map(({ nickname }) => nickname));
    cameras.forEach((camera) => {
      camera.name = this.getName(camera);
      camera.nickname = camera.config?.nickname ?? createNickname(camera.address, camera.address, nicknames);
      const old = previous.get(camera);
      // An entry that was the only reason to know the camera is gone with it.
      if (old?.config && !camera.config && camera.urn === null) {
        this.forget(camera);
        return;
      }
      // Credentials that a client has entered stay in use as long as the configured
      // ones, which they replace, are the same.
      const credentials = this.getConfiguredCredentials(camera);
      if (!old || !isSameCredentials(credentials, old.credentials)) {
        camera.credentials = credentials;
        // Attempts that are going on use the previous ones.
        camera.currentEntry = ++camera.entryCount;
        camera.lastFailure = null;
        camera.rejections = 0;
        if (camera.isConnected) {
          this.renew(camera);
        }
      }
    });
    this.options.onChange?.();
  }

  public getStatus(target: Camera): { status: CameraStatus; message: string | null } {
    const { isConnected, lastFailure, pending } = target as CameraState;
    if (isConnected) {
      return { status: 'connected', message: null };
    }
    if (pending) {
      return { status: 'connecting', message: null };
    }
    if (lastFailure) {
      return { status: isUnauthorized(lastFailure.error) ? 'unauthorized' : 'unreachable', message: lastFailure.error.message };
    }
    return { status: 'idle', message: null };
  }

  public list(): Camera[] {
    return Array.from(this.cameras.values());
  }

  /**
   * Finds a camera by its address, in any form that identifies it uniquely. An
   * address with a port never leads to a camera at another port of the same host.
   */
  public find(address: string): Camera | undefined {
    const exact = this.cameras.get(address) ?? this.cameras.get(address.toLowerCase());
    if (exact) {
      return exact;
    }
    const key = normalizeAddressKey(address);
    const port = getNamedPort(address);
    const matches = Array.from(this.cameras.values()).filter((camera) => {
      const url = new URL(camera.xaddr);
      return [normalizeAddressKey(camera.address), normalizeAddressKey(url.hostname)].includes(key)
        && (port === null || getEffectivePort(url) === port);
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Whether a camera is the one that was found before, possibly forgotten since. */
  public isSame(before: Camera, now: Camera): boolean {
    const { urn } = before as CameraState;
    return before === now || (urn !== null && urn === (now as CameraState).urn);
  }

  /** Lets cameras only be stopped from now on. */
  public close(): void {
    this.cameras.forEach((camera) => camera.ptz.close());
  }

  /** Processes the result of a discovery probe and returns the new cameras. */
  public update(discovered: OnvifDiscoveryDevice[]): Camera[] {
    const added: Camera[] = [];
    // The first camera on a host is listed without its port. Sorting makes that the
    // same one every time, as long as all of them answer.
    const devices = discovered
      .filter((device) => parseHttpUrl(device.xaddrs[0]) !== null)
      .sort((a, b) => getEffectivePort(new URL(a.xaddrs[0])) - getEffectivePort(new URL(b.xaddrs[0])));
    const { matches, elsewhere } = this.matchDiscovered(devices);
    const seen = new Set(Array.from(matches.values()).filter((camera) => !elsewhere.has(camera)));
    devices.forEach((device) => {
      try {
        const known = matches.get(device);
        const camera = known ?? this.add(device.xaddrs[0], { name: device.name, urn: device.urn, config: undefined, keepAddress: false });
        if (!known) {
          added.push(camera);
        }
        if (device.name) {
          camera.discoveredName = decodeName(device.name);
          camera.name = this.getName(camera);
        }
        camera.urn = device.urn || camera.urn;
        if (!elsewhere.has(camera)) {
          camera.missedProbes = 0;
          seen.add(camera);
        }
      } catch (error) {
        this.options.log(`Ignoring a discovered device: ${(error as Error).message}`);
      }
    });

    this.cameras.forEach((camera) => {
      if (camera.config || seen.has(camera)) {
        return;
      }
      camera.missedProbes += 1;
      if (camera.missedProbes >= MAX_MISSED_PROBES && !this.isRecentlySeen(camera)) {
        this.options.log(`Camera ${camera.address} is no longer on the network`);
        this.forget(camera);
      }
    });
    this.options.onChange?.();
    return added;
  }

  /**
   * Connects to a camera. The camera's current connection keeps serving other
   * clients until the new one is ready, and simultaneous requests share one.
   */
  public connect(target: Camera, override?: Credentials): Promise<DeviceInformation | null> {
    const camera = target as CameraState;
    const credentials = override ?? camera.credentials;
    // Cameras may answer simultaneous attempts in any order. What a client has
    // entered prevails over the saved credentials, and over what was entered before.
    const entry = override ? ++camera.entryCount : camera.currentEntry;
    if (camera.pending && isSameCredentials(camera.pending.credentials, credentials)) {
      camera.pending.entry = Math.max(camera.pending.entry, entry);
      return camera.pending.promise;
    }

    const isOutdated = (): boolean => attempt.entry < camera.currentEntry;
    const device = this.createDevice(camera);
    device.setAuth(credentials.user, credentials.pass);
    const promise = new Promise<DeviceInformation | null>((resolve, reject) => {
      device.init((error, information) => {
        if (error) {
          reject(error);
        } else {
          resolve(information ?? null);
        }
      });
    }).then((information) => {
      if (isOutdated()) {
        return information;
      }
      const selectedProfile = camera.device.getCurrentProfile();
      if (selectedProfile) {
        device.changeProfile(selectedProfile.token);
      }
      camera.device = device;
      camera.currentEntry = attempt.entry;
      camera.isConnected = true;
      camera.isEndpointConfirmed = true;
      camera.credentials = credentials;
      camera.lastSeenAt = getServerTime();
      camera.missedProbes = 0;
      camera.lastFailure = null;
      camera.rejections = 0;
      camera.failingSince = null;
      camera.renewAt = getServerTime() + camera.renewalInterval;
      if (this.isKnown(camera)) {
        this.options.onConnected?.(camera, information);
      }
      return information;
    }, (error: Error) => {
      if (!isOutdated() && isSameCredentials(credentials, camera.credentials)) {
        camera.lastFailure = { error, at: getServerTime() };
        if (isUnauthorized(error)) {
          camera.rejections += 1;
          // The credentials that worked last may have been a client's own, and
          // outdated by now. Go back to the configured ones for the next attempt.
          camera.credentials = this.getConfiguredCredentials(camera);
        }
      }
      throw error;
    }).finally(() => {
      if (camera.pending?.promise === promise) {
        camera.pending = null;
      }
      this.options.onChange?.();
    });
    const attempt: ConnectionAttempt = { credentials, entry, promise };
    camera.pending = attempt;
    this.options.onChange?.();
    return promise;
  }

  /**
   * Finds the camera that an address refers to exactly, and how to write that
   * address in the Camera List, where it must include the port.
   */
  public findForSetup(address: string): { camera: Camera; configAddress: string } | undefined {
    const endpoint = parseCameraAddress(address);
    const camera = this.cameras.get(address) ?? (endpoint && this.findByEndpoint(endpoint.xaddr));
    if (!camera) {
      return undefined;
    }
    const { host, protocol, pathname } = new URL(camera.xaddr);
    const isUsual = protocol === 'http:' && pathname === new URL((parseCameraAddress(host) as { xaddr: string }).xaddr).pathname;
    return { camera, configAddress: camera.config?.address ?? (isUsual ? host : camera.xaddr) };
  }

  /** Checks that a camera can be connected with an address and credentials. */
  public async test(address: string, credentials: Partial<Credentials>): Promise<void> {
    const endpoint = parseCameraAddress(address);
    if (!endpoint) {
      throw new Error('Invalid camera address');
    }
    const known = this.findForSetup(address)?.camera as CameraState | undefined;
    const defaults = known && credentials.user !== '' ? this.getConfiguredCredentials(known) : this.options.defaultCredentials;
    // An empty user name asks for the defaults of the plugin.
    const { user, pass } = credentials.user
      ? { user: credentials.user, pass: credentials.pass ?? '' }
      : { user: defaults.user, pass: credentials.pass || defaults.pass };
    const device = this.createDevice(known ?? { xaddr: endpoint.xaddr, keepAddress: true });
    device.setAuth(user, pass);
    await new Promise<void>((resolve, reject) => {
      device.init((error) => (error ? reject(error) : resolve()));
    });
  }

  /** Fills in what is missing from credentials entered by a client. */
  public completeCredentials(target: Camera, { user, pass }: Partial<Credentials>): Credentials {
    const configured = this.getConfiguredCredentials(target as CameraState);
    return user === undefined
      ? { user: configured.user, pass: pass ?? configured.pass }
      : { user, pass: pass ?? '' };
  }

  /** Connects to a camera unless it is connected already. */
  public async ensureConnected(target: Camera): Promise<void> {
    const camera = target as CameraState;
    if (camera.isConnected) {
      return;
    }
    if (camera.lastFailure) {
      const delay = isUnauthorized(camera.lastFailure.error)
        ? Math.min(MIN_REJECTED_DELAY_MS * 2 ** (camera.rejections - 1), MAX_REJECTED_DELAY_MS)
        : RECONNECT_DELAY_MS;
      if (getServerTime() - camera.lastFailure.at < delay) {
        throw camera.lastFailure.error;
      }
    }
    await this.connect(camera);
  }

  /** Records that a camera has just done what it was asked for. */
  public markSeen(target: Camera): void {
    const camera = target as CameraState;
    camera.lastSeenAt = getServerTime();
    camera.missedProbes = 0;
    camera.failingSince = null;
    camera.renewalInterval = MIN_RENEWAL_INTERVAL_MS;
  }

  /**
   * Records that a request to a camera has failed. When that goes on, the camera
   * is connected again. This finds out whether it is still there, and helps when
   * something has changed since it was connected: the password, the address of
   * its images or, on a server without a clock of its own, the time.
   */
  public markFailed(target: Camera, error: Error): void {
    const camera = target as CameraState;
    const now = getServerTime();
    camera.failingSince ??= now;
    if (!isNoResponse(error)) {
      camera.lastSeenAt = now;
    }
    const isDue = isUnauthorized(error) || now - camera.failingSince >= FAILING_LIMIT_MS;
    if (camera.isConnected && !camera.pending && isDue && now >= camera.renewAt) {
      camera.renewalInterval = Math.min(camera.renewalInterval * 2, MAX_RENEWAL_INTERVAL_MS);
      this.renew(camera);
    }
  }

  /**
   * Tries cameras again that have rejected the password some time ago. It may have
   * been corrected in the camera.
   */
  public retryRejected(): void {
    this.cameras.forEach((camera) => {
      const { isConnected, lastFailure, pending } = camera;
      if (!isConnected && !pending && lastFailure && isUnauthorized(lastFailure.error)) {
        // Does nothing until enough time has passed.
        this.ensureConnected(camera).catch(() => undefined);
      }
    });
  }

  /** Connects a connected camera again. If that fails, it is not connected any more. */
  private renew(camera: CameraState): void {
    const { device } = camera;
    this.connect(camera).catch((cause: Error) => {
      if (camera.device !== device || !this.isKnown(camera)) {
        // A client has connected the camera in the meantime, or it was found
        // elsewhere.
        return;
      }
      this.options.log(`Failed to connect to ${camera.address} again: ${cause.message}`);
      camera.isConnected = false;
      this.options.onConnectionLost?.(camera);
      this.options.onChange?.();
    });
  }

  /** Removes a camera, of which only movements that are going on can still be stopped. */
  private forget(camera: CameraState): void {
    this.cameras.delete(camera.address);
    camera.ptz.close();
  }

  /** Whether a camera is still in use, rather than forgotten or listed anew. */
  private isKnown(camera: CameraState): boolean {
    return this.cameras.get(camera.address) === camera;
  }

  private isRecentlySeen(camera: CameraState): boolean {
    return getServerTime() - camera.lastSeenAt < RECENTLY_SEEN_MS;
  }

  // A device that is not in the Camera List itself but shares the host of an
  // entry without a port, such as another channel of a recorder, uses that entry's
  // credentials.
  private getConfiguredCredentials({ config, xaddr }: Pick<CameraState, 'config' | 'xaddr'>): Credentials {
    return (config ?? findCameraConfig(this.configs, xaddr))?.credentials ?? this.options.defaultCredentials;
  }

  private getName({ address, config, discoveredName }: Pick<CameraState, 'address' | 'config' | 'discoveredName'>): string {
    return config?.name ?? (discoveredName || address);
  }

  private addConfigured(config: CameraConfig): void {
    if (this.findByEndpoint(config.xaddr)) {
      this.options.log(`Camera List has multiple entries for '${config.host}'; only the first is used`);
      return;
    }
    this.configs.push(config);
    this.add(config.xaddr, { name: null, urn: null, config, keepAddress: true });
  }

  private createDevice({ xaddr, keepAddress }: Pick<CameraState, 'xaddr' | 'keepAddress'>): OnvifDeviceLike {
    return new this.options.OnvifDevice(keepAddress ? { xaddr, keepAddr: true } : { xaddr });
  }

  private findByEndpoint(xaddr: string): CameraState | undefined {
    const url = new URL(xaddr);
    return Array.from(this.cameras.values()).find((camera) => {
      const known = new URL(camera.xaddr);
      return known.hostname === url.hostname && getEffectivePort(known) === getEffectivePort(url);
    });
  }

  /**
   * Finds the known cameras that discovered devices correspond to, and updates
   * their addresses. Two devices in one probe result are never the same camera.
   */
  private matchDiscovered(devices: OnvifDiscoveryDevice[]): { matches: Map<OnvifDiscoveryDevice, CameraState>; elsewhere: Set<CameraState> } {
    const matches = new Map<OnvifDiscoveryDevice, CameraState>();
    /** Cameras that were found, but not where they are supposed to be. */
    const elsewhere = new Set<CameraState>();
    const match = (find: (device: OnvifDiscoveryDevice, candidates: CameraState[]) => CameraState | undefined): void => {
      devices.filter((device) => !matches.has(device)).forEach((device) => {
        const claimed = new Set(matches.values());
        const camera = find(device, Array.from(this.cameras.values()).filter((candidate) => !claimed.has(candidate)));
        if (camera) {
          matches.set(device, camera);
        }
      });
    };

    const confirm = (camera: CameraState | undefined, xaddr: string): CameraState | undefined => {
      if (camera) {
        this.moveTo(camera, xaddr);
        camera.isEndpointConfirmed = true;
      }
      return camera;
    };

    // What the user has entered takes precedence over what was found before, and
    // that in turn over any guess, for all devices.
    match(({ xaddrs: [xaddr] }, candidates) => (
      confirm(candidates.find(({ config }) => config && isConfiguredEndpoint(config, xaddr)), xaddr)
    ));
    match(({ xaddrs: [xaddr] }, candidates) => (
      confirm(candidates.find((candidate) => candidate === this.findByEndpoint(xaddr)), xaddr)
    ));
    match(({ urn, xaddrs: [xaddr] }, candidates) => {
      // A Camera List entry without a port. Its host is as far as it can be
      // stretched: anyone on the network can answer a search and claim to be any
      // camera, and would be sent the entry's credentials.
      const config = findCameraConfig(this.configs, xaddr);
      const camera = config && !config.isExact ? candidates.find((candidate) => candidate.config === config) : undefined;
      if (!camera || (camera.isEndpointConfirmed && !(urn && camera.urn === urn))) {
        return undefined;
      }
      this.moveTo(camera, xaddr);
      return camera;
    });
    match(({ urn, xaddrs: [xaddr] }, candidates) => {
      const camera = urn ? candidates.find((candidate) => !candidate.config && candidate.urn === urn) : undefined;
      if (!camera) {
        return undefined;
      }
      if (camera.address === new URL(xaddr).hostname) {
        this.moveTo(camera, xaddr);
        return camera;
      }
      const isUnreachable = !camera.isConnected && camera.lastFailure !== null && isNoResponse(camera.lastFailure.error);
      if (!this.isRecentlySeen(camera) && (isUnreachable || camera.missedProbes + 1 >= MAX_MISSED_PROBES)) {
        // The camera has moved to a new address, or to another port that is part of
        // its address: list it under that one instead.
        this.forget(camera);
        return undefined;
      }
      // Otherwise this may be a camera that is reachable at two addresses, e.g. on Ethernet
      // and Wi-Fi, whose answer from the first one was lost.
      elsewhere.add(camera);
      return camera;
    });
    return { matches, elsewhere };
  }

  // Discovery is the authority on where the services of a camera are. This takes
  // effect the next time the camera is connected.
  private moveTo(camera: CameraState, xaddr: string): void {
    if (camera.config?.xaddr.startsWith('https:') && !xaddr.startsWith('https:')) {
      // The user has asked for an encrypted connection. Cameras announce only the
      // other one, even if they support both.
      return;
    }
    camera.xaddr = xaddr;
    camera.keepAddress = false;
  }

  private add(xaddr: string, { name, urn, config, keepAddress }: Pick<CameraState, 'urn' | 'config' | 'keepAddress'> & { name: string | null }): CameraState {
    const url = new URL(xaddr);
    const device = this.createDevice({ xaddr, keepAddress });
    // Several cameras may share a host, e.g. behind port forwarding.
    const address = this.cameras.has(url.hostname) ? `${url.hostname}:${getEffectivePort(url)}` : url.hostname;
    const camera: CameraState = {
      address,
      nickname: config?.nickname ?? createNickname(address, address, new Set(this.list().map(({ nickname }) => nickname))),
      config,
      name: this.getName({ address, config, discoveredName: name && decodeName(name) }),
      discoveredName: name && decodeName(name),
      device,
      isConnected: false,
      urn,
      xaddr,
      isEndpointConfirmed: false,
      keepAddress,
      credentials: this.getConfiguredCredentials({ config, xaddr }),
      entryCount: 0,
      currentEntry: 0,
      pending: null,
      lastFailure: null,
      missedProbes: 0,
      lastSeenAt: 0,
      rejections: 0,
      failingSince: null,
      renewAt: 0,
      renewalInterval: MIN_RENEWAL_INTERVAL_MS,
      ptz: new PtzChannel({
        getDevice: () => camera.device,
        connect: () => this.ensureConnected(camera),
        onSuccess: () => this.markSeen(camera),
        onFailure: (error) => this.markFailed(camera, error)
      })
    };
    this.cameras.set(address, camera);
    return camera;
  }
}

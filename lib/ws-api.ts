/**
 * The plugin's WebSocket API, used by the webapp.
 *
 * A client sends { method, params, requestId? } and receives
 * { id: method, requestId?, result } or { id: method, requestId?, error }.
 *
 * After a client has asked for the state with getState, it also receives
 * { id: 'state', result } whenever the state has changed.
 */

import type { IncomingMessage } from 'http';

import type { CameraService } from './camera-service';
import type { CameraEntry } from './camera-setup';
import type { Camera } from './device-registry';
import type { PtzCommand, PtzOperators } from './ptz-operators';
import type { PtzPreset, UnknownRecord } from './types';

const WebSocketModule = require('ws') as typeof import('ws');
const { describeCamera, describeConnectionError } = require('./camera-state') as typeof import('./camera-state');
const { readCameraEntry } = require('./camera-setup') as typeof import('./camera-setup');
const { getServerTime } = require('./server-clock') as typeof import('./server-clock');
const { getProfileSelection, getSnapshot } = require('./camera-service') as typeof import('./camera-service');
const { LivenessWatch } = require('./liveness-watch') as typeof import('./liveness-watch');
const { PtzError } = require('./ptz-channel') as typeof import('./ptz-channel');
const { validateDeviceAddress, validatePTZCommand } = require('./utils/validation') as {
  validateDeviceAddress(address: unknown): string;
  validatePTZCommand(params: UnknownRecord): UnknownRecord;
};

type WsSocket = import('ws').WebSocket;

export interface WsApiOptions {
  getService(): CameraService | null;
  discover(): Promise<void>;
  ptzOperators: PtzOperators<Camera, WsSocket>;
  isWriteAllowed(request: IncomingMessage, path: string): boolean;
  isAdmin(request: IncomingMessage): boolean;
  /** Changes the Camera List permanently. */
  saveCamera(entry: CameraEntry): Promise<void>;
  removeCamera(camera: Camera): Promise<void>;
  /** Signal K's environment.mode, or null when unknown. */
  getEnvironmentMode(): string | null;
  getImageUrls(camera: Camera): { mjpeg: string; snapshot: string };
  log(message: string): void;
}

interface CommandContext {
  service: CameraService;
  camera: Camera;
  params: UnknownRecord;
  conn: WsSocket;
  request: IncomingMessage;
}

interface Command {
  /** For commands that change the configuration of the plugin. */
  isAdminOnly?: boolean;
  /** The Signal K paths of which one needs PUT permission. None for commands that only read. */
  getWritePaths?(params: UnknownRecord): string[];
  run(context: CommandContext): unknown;
}

/** Base Signal K path under which cameras are published. */
export const CAMERA_BASE_PATH = 'sensors.camera';
/** Base Signal K path of the PTZ commands. */
export const PTZ_BASE_PATH = `${CAMERA_BASE_PATH}.ptz`;

const DEFAULT_PTZ_TIMEOUT_SECONDS = 1;
// Clients that do not read what they request must not fill the server's memory.
const MAX_UNREAD_BYTES_FOR_IMAGE = 4 * 1024 * 1024;
const MAX_UNREAD_BYTES = 32 * 1024 * 1024;
// Changes tend to come in groups, for example when several cameras connect.
const STATE_DELAY_MS = 50;
const MAX_PRESET_NAME_LENGTH = 64;

function rawDataToString(data: import('ws').RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

export class WsApi {
  /** The images that each client is waiting for. */
  private readonly loadingImages = new WeakMap<WsSocket, Set<string>>();
  private readonly liveness = new LivenessWatch();
  private readonly stateListeners = new Map<WsSocket, IncomingMessage>();
  private stateTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly commands: Record<string, Command> = {
    connect: {
      // Connecting with the configured credentials is how a client starts
      // viewing, so it is open to read-only users; replacing them is not.
      getWritePaths: ({ user, pass }) => (user !== undefined || pass !== undefined ? [CAMERA_BASE_PATH] : []),
      run: (context) => this.connect(context)
    },
    fetchSnapshot: { run: (context) => this.fetchSnapshot(context) },
    getProfiles: { run: (context) => this.getProfiles(context) },
    changeProfile: { getWritePaths: () => [CAMERA_BASE_PATH], run: (context) => this.changeProfile(context) },
    getStreams: { run: (context) => this.getStreams(context) },
    getDeviceInfo: { run: (context) => this.getDeviceInfo(context) },
    ptzMove: { getWritePaths: () => [`${PTZ_BASE_PATH}.move`], run: (context) => this.ptzMove(context) },
    // Whoever may move a camera can bring it to a halt anyway, by moving it at no
    // speed, and must be able to release a button.
    ptzStop: { getWritePaths: () => [`${PTZ_BASE_PATH}.stop`, `${PTZ_BASE_PATH}.move`], run: (context) => this.ptzStop(context) },
    ptzHome: { getWritePaths: () => [`${PTZ_BASE_PATH}.home`], run: (context) => this.ptzHome(context) },
    getPresets: { run: (context) => this.getPresets(context) },
    gotoPreset: { getWritePaths: () => [`${PTZ_BASE_PATH}.preset`], run: (context) => this.gotoPreset(context) },
    // These change the camera for everyone, unlike going to a position.
    savePreset: { getWritePaths: () => [CAMERA_BASE_PATH], run: (context) => this.savePreset(context) },
    removePreset: { getWritePaths: () => [CAMERA_BASE_PATH], run: (context) => this.removePreset(context) },
    removeCamera: { isAdminOnly: true, run: ({ camera }) => this.options.removeCamera(camera).then(() => true) }
  };

  constructor(private readonly options: WsApiOptions) {}

  public handleConnection(conn: WsSocket, request: IncomingMessage): void {
    conn.on('message', (message) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(message));
      } catch (error) {
        this.options.log(`Invalid JSON received from WebSocket: ${(error as Error).message}`);
      }
      if (typeof parsed !== 'object' || parsed === null) {
        this.send(conn, { error: 'Invalid JSON format' });
        return;
      }
      void this.handleMessage(conn, request, parsed as UnknownRecord);
    });
    conn.on('close', () => {
      this.stateListeners.delete(conn);
      this.options.ptzOperators.release(conn);
    });
    conn.on('error', (error) => this.options.log(`WebSocket error: ${error.message}`));
  }

  /** Whether anybody has the webapp open. */
  public get isWatched(): boolean {
    return this.stateListeners.size > 0;
  }

  /** Tells clients about changes, soon. */
  public announceState(): void {
    this.stateTimer ??= setTimeout(() => {
      this.stateTimer = null;
      if (this.options.getService()) {
        this.stateListeners.forEach((request, conn) => this.send(conn, { id: 'state', result: this.getState(request) }));
      }
    }, STATE_DELAY_MS);
  }

  private send(conn: WsSocket, response: UnknownRecord): void {
    if (conn.readyState !== WebSocketModule.OPEN) {
      return;
    }
    if (conn.bufferedAmount > MAX_UNREAD_BYTES) {
      this.options.log('Disconnecting a WebSocket client that does not read its responses');
      conn.terminate();
      return;
    }
    conn.send(JSON.stringify(response));
  }

  private async handleMessage(conn: WsSocket, request: IncomingMessage, message: UnknownRecord): Promise<void> {
    const method = typeof message.method === 'string' ? message.method : 'undefined';
    const params = typeof message.params === 'object' && message.params !== null ? message.params as UnknownRecord : {};
    // Older clients pass the request ID as a parameter.
    const requestId = [message.requestId, params.requestId].find((value) => typeof value === 'string');
    const respond = (outcome: { result: unknown } | { error: string }): void => this.send(conn, { id: method, requestId, ...outcome });

    try {
      if (method === 'ping') {
        respond({ result: 'pong' });
        return;
      }
      if (method === 'getTime') {
        respond({ result: getServerTime() });
        return;
      }
      if (method === 'startDiscovery') {
        await this.options.discover();
      }
      if (method === 'startDiscovery' || method === 'getCameras') {
        respond({ result: this.getCameras() });
        return;
      }
      if (method === 'getState') {
        this.stateListeners.set(conn, request);
        respond({ result: this.getState(request) });
        return;
      }
      if (method === 'testCamera' || method === 'saveCamera') {
        if (!this.options.isAdmin(request)) {
          throw new Error('Unauthorized');
        }
        const entry = readCameraEntry(params);
        respond({ result: method === 'testCamera' ? await this.testCamera(entry) : await this.saveCamera(entry) });
        return;
      }
      const command = Object.hasOwn(this.commands, method) ? this.commands[method] : undefined;
      if (!command) {
        this.send(conn, { requestId, error: `Unknown method: ${method}` });
        return;
      }
      const writePaths = command.getWritePaths?.(params) ?? [];
      const isAllowed = command.isAdminOnly
        ? this.options.isAdmin(request)
        : writePaths.length === 0 || writePaths.some((path) => this.options.isWriteAllowed(request, path));
      if (!isAllowed) {
        throw new Error('Unauthorized');
      }
      const service = this.getService();
      const address = validateDeviceAddress(params.address);
      const camera = service.registry.find(address);
      if (!camera) {
        throw new Error('The specified device is not found: ' + address);
      }
      respond({ result: await command.run({ service, camera, params, conn, request }) });
    } catch (error) {
      respond({ error: (error as Error).message });
    }
  }

  private getService(): CameraService {
    const service = this.options.getService();
    if (!service) {
      throw new Error('The plugin is not running');
    }
    return service;
  }

  private getCameras(): unknown {
    const cameras = this.getService().registry.list();
    return Object.fromEntries(cameras.map(({ address, name }) => [address, { address, name }]));
  }

  private getState(request: IncomingMessage): unknown {
    const { registry, snapshotInterval } = this.getService();
    const canConfigure = this.options.isAdmin(request);
    return {
      cameras: registry.list().map((camera) => describeCamera(registry, camera, { urls: this.options.getImageUrls(camera), canConfigure })),
      snapshotInterval,
      environmentMode: this.options.getEnvironmentMode(),
      canControl: this.options.isWriteAllowed(request, `${PTZ_BASE_PATH}.move`),
      canConfigure
    };
  }

  // Lets clients find typing errors before they end up in the configuration.
  private async testCamera(entry: CameraEntry): Promise<true> {
    try {
      await this.getService().registry.test(entry.address, { user: entry.userName, pass: entry.password });
    } catch (error) {
      throw new Error(describeConnectionError(error), { cause: error });
    }
    return true;
  }

  private async saveCamera(entry: CameraEntry): Promise<unknown> {
    const { registry } = this.getService();
    await this.options.saveCamera({ ...entry, address: registry.findForSetup(entry.address)?.configAddress ?? entry.address });
    const camera = registry.findForSetup(entry.address)?.camera;
    if (camera) {
      // Not worth waiting for, which may take long. The state tells how it goes.
      registry.connect(camera).catch(() => undefined);
    }
    return { address: camera?.address ?? entry.address };
  }

  private async getPresets({ service, camera }: CommandContext): Promise<PtzPreset[]> {
    await service.registry.ensureConnected(camera);
    return camera.device.services.ptz ? camera.device.getPtzPresets() : [];
  }

  private gotoPreset({ camera, params, conn }: CommandContext): Promise<boolean> {
    const token = this.getToken(params);
    return this.runPtzCommand(camera, { client: conn }, () => camera.ptz.gotoPreset(token));
  }

  // Changing presets returns the new list, or null if the camera has made the change
  // but the list cannot be read. An error would make clients try the change again.
  private async savePreset({ service, camera, params }: CommandContext): Promise<PtzPreset[] | null> {
    await service.registry.ensureConnected(camera);
    await camera.device.savePtzPreset(this.getPresetName(params));
    return camera.device.getPtzPresets().catch(() => null);
  }

  private async removePreset({ service, camera, params }: CommandContext): Promise<PtzPreset[] | null> {
    await service.registry.ensureConnected(camera);
    await camera.device.removePtzPreset(this.getToken(params));
    return camera.device.getPtzPresets().catch(() => null);
  }

  /** The token of a preset, exactly as the camera has reported it. */
  private getToken({ token }: UnknownRecord): string {
    if (typeof token !== 'string' || !token) {
      throw new Error('The token of a preset is required');
    }
    return token;
  }

  private getPresetName({ name }: UnknownRecord): string {
    const text = typeof name === 'string' ? name.trim() : '';
    if (!text || text.length > MAX_PRESET_NAME_LENGTH) {
      throw new Error(`The name must have 1 to ${MAX_PRESET_NAME_LENGTH} characters`);
    }
    return text;
  }

  private async connect({ service: { registry, snapshotInterval }, camera, params, request }: CommandContext): Promise<unknown> {
    const user = typeof params.user === 'string' ? params.user : undefined;
    const pass = typeof params.pass === 'string' ? params.pass : undefined;
    const information = await registry.connect(camera, user === undefined && pass === undefined
      ? undefined
      : registry.completeCredentials(camera, { user, pass }));
    const urls = this.options.getImageUrls(camera);
    return {
      ...information,
      address: camera.address,
      hasPtz: Boolean(camera.device.services.ptz),
      canControl: this.options.isWriteAllowed(request, `${PTZ_BASE_PATH}.move`),
      snapshotInterval,
      streams: camera.device.getCurrentProfile()?.stream ?? null,
      mjpegUrl: urls.mjpeg,
      snapshotUrl: urls.snapshot
    };
  }

  // Images of several cameras may be loaded at the same time, but only one of each.
  private async fetchSnapshot({ service, camera, params, conn }: CommandContext): Promise<unknown> {
    const loading = this.loadingImages.get(conn) ?? new Set();
    this.loadingImages.set(conn, loading);
    if (loading.has(camera.address) || conn.bufferedAmount > MAX_UNREAD_BYTES_FOR_IMAGE) {
      throw new Error('The previous image has not been received yet');
    }
    loading.add(camera.address);
    try {
      const { body, capturedAt, headers } = await getSnapshot(service, camera, getProfileSelection(params));
      const image = `data:${headers['content-type'] ?? 'image/jpeg'};base64,${body.toString('base64')}`;
      return params.withTime === true ? { image, capturedAt } : image;
    } finally {
      loading.delete(camera.address);
    }
  }

  private getProfiles({ camera: { device } }: CommandContext): unknown {
    return {
      profiles: device.getProfileList().map(({ token, name, video: { encoder } }) => ({
        token,
        name,
        resolution: encoder ? encoder.resolution : null,
        framerate: encoder ? encoder.framerate : null,
        bitrate: encoder ? encoder.bitrate : null,
        encoding: encoder ? encoder.encoding : null
      })),
      current: device.getCurrentProfile()?.token ?? null
    };
  }

  private changeProfile({ camera, params }: CommandContext): unknown {
    const selection = getProfileSelection(params);
    if (selection === undefined) {
      throw new Error('Profile token or index is required');
    }
    const profile = camera.device.changeProfile(selection);
    if (!profile) {
      throw new Error(`Profile not found: ${selection}`);
    }
    this.options.log(`Changed the profile of ${camera.address} to ${profile.name} (${profile.token})`);
    const { token, name, stream, snapshot, video } = profile;
    return { token, name, stream, snapshot, video };
  }

  private getStreams({ camera }: CommandContext): unknown {
    const profile = camera.device.getCurrentProfile();
    if (!profile) {
      throw new Error('No profile selected');
    }
    const { rtsp, http, udp } = profile.stream;
    return { profile: profile.name, rtsp, http, udp, snapshot: profile.snapshot, mjpeg: this.options.getImageUrls(camera).mjpeg };
  }

  private getDeviceInfo({ camera: { device } }: CommandContext): unknown {
    const profile = device.getCurrentProfile();
    return {
      info: device.getInformation(),
      hasPtz: Boolean(device.services.ptz),
      hasEvents: Boolean(device.services.events),
      profileCount: device.getProfileList().length,
      currentProfile: profile ? { token: profile.token, name: profile.name } : null
    };
  }

  private ptzMove({ camera, params, conn }: CommandContext): Promise<boolean> {
    const command = validatePTZCommand(params);
    const timeout = typeof command.timeout === 'number' ? command.timeout : DEFAULT_PTZ_TIMEOUT_SECONDS;
    this.liveness.watch(conn, () => this.options.ptzOperators.isMoving(conn));
    return this.runPtzCommand(camera, { client: conn, duration: timeout * 1000 }, () => camera.ptz.move(command));
  }

  private ptzStop({ camera, conn }: CommandContext): Promise<boolean> {
    return this.runPtzCommand(camera, { client: conn }, () => camera.ptz.stop());
  }

  private ptzHome({ camera, conn }: CommandContext): Promise<boolean> {
    return this.runPtzCommand(camera, { client: conn }, () => camera.ptz.home());
  }

  /** Returns false when the command was not carried out because a later one has replaced it. */
  private async runPtzCommand(camera: Camera, command: PtzCommand<WsSocket>, send: () => Promise<void>): Promise<boolean> {
    try {
      await this.options.ptzOperators.run(camera, command, send);
      return true;
    } catch (error) {
      if (error instanceof PtzError && error.reason === 'replaced') {
        return false;
      }
      throw error;
    }
  }
}

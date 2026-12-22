/**
 * The plugin's WebSocket API, used by the webapp.
 *
 * A client sends { method, params, requestId? } and receives
 * { id: method, requestId?, result } or { id: method, requestId?, error }.
 */

import type { IncomingMessage } from 'http';

import type { CameraService } from './camera-service';
import type { Camera } from './device-registry';
import type { PtzCommand, PtzOperators } from './ptz-operators';
import type { UnknownRecord } from './types';

const WebSocketModule = require('ws') as typeof import('ws');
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
  getImageUrls(camera: Camera): { mjpeg: string; snapshot: string };
  log(message: string): void;
}

interface CommandContext {
  service: CameraService;
  camera: Camera;
  params: UnknownRecord;
  conn: WsSocket;
}

interface Command {
  /** The Signal K path that needs PUT permission, or null for commands that only read. */
  getWritePath?(params: UnknownRecord): string | null;
  run(context: CommandContext): unknown;
}

/** Base Signal K path under which cameras are published. */
export const CAMERA_BASE_PATH = 'sensors.camera';
/** Base Signal K path of the PTZ commands. */
export const PTZ_BASE_PATH = `${CAMERA_BASE_PATH}.ptz`;

const DEFAULT_PTZ_TIMEOUT_SECONDS = 1;
// Clients that do not read what they request must not fill the server's memory.
const MAX_UNREAD_BYTES_FOR_IMAGE = 256 * 1024;
const MAX_UNREAD_BYTES = 32 * 1024 * 1024;

function rawDataToString(data: import('ws').RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

export class WsApi {
  private readonly loadingImages = new Set<WsSocket>();
  private readonly liveness = new LivenessWatch();

  private readonly commands: Record<string, Command> = {
    connect: {
      // Connecting with the configured credentials is how a client starts
      // viewing, so it is open to read-only users; replacing them is not.
      getWritePath: ({ user, pass }) => (user !== undefined || pass !== undefined ? CAMERA_BASE_PATH : null),
      run: (context) => this.connect(context)
    },
    fetchSnapshot: { run: (context) => this.fetchSnapshot(context) },
    getProfiles: { run: (context) => this.getProfiles(context) },
    changeProfile: { getWritePath: () => CAMERA_BASE_PATH, run: (context) => this.changeProfile(context) },
    getStreams: { run: (context) => this.getStreams(context) },
    getDeviceInfo: { run: (context) => this.getDeviceInfo(context) },
    ptzMove: { getWritePath: () => `${PTZ_BASE_PATH}.move`, run: (context) => this.ptzMove(context) },
    ptzStop: { getWritePath: () => `${PTZ_BASE_PATH}.stop`, run: (context) => this.ptzStop(context) },
    ptzHome: { getWritePath: () => `${PTZ_BASE_PATH}.home`, run: (context) => this.ptzHome(context) }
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
    conn.on('close', () => this.options.ptzOperators.release(conn));
    conn.on('error', (error) => this.options.log(`WebSocket error: ${error.message}`));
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
      if (method === 'startDiscovery') {
        respond({ result: await this.startDiscovery() });
        return;
      }
      const command = Object.hasOwn(this.commands, method) ? this.commands[method] : undefined;
      if (!command) {
        this.send(conn, { requestId, error: `Unknown method: ${method}` });
        return;
      }
      const writePath = command.getWritePath?.(params) ?? null;
      // Whoever has set a camera in motion can stop it, too.
      const isAllowed = writePath === null
        || this.options.isWriteAllowed(request, writePath)
        || (method === 'ptzStop' && this.isOperator(conn, params.address));
      if (!isAllowed) {
        throw new Error('Unauthorized');
      }
      const service = this.getService();
      const address = validateDeviceAddress(params.address);
      const camera = service.registry.find(address);
      if (!camera) {
        throw new Error('The specified device is not found: ' + address);
      }
      respond({ result: await command.run({ service, camera, params, conn }) });
    } catch (error) {
      respond({ error: (error as Error).message });
    }
  }

  private isOperator(conn: WsSocket, address: unknown): boolean {
    const camera = typeof address === 'string' ? this.options.getService()?.registry.find(address) : undefined;
    return camera !== undefined && this.options.ptzOperators.isOperator(camera, conn);
  }

  private getService(): CameraService {
    const service = this.options.getService();
    if (!service) {
      throw new Error('The plugin is not running');
    }
    return service;
  }

  private async startDiscovery(): Promise<unknown> {
    await this.options.discover();
    const cameras = this.getService().registry.list();
    return Object.fromEntries(cameras.map(({ address, name }) => [address, { address, name }]));
  }

  private async connect({ service: { registry }, camera, params }: CommandContext): Promise<unknown> {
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
      streams: camera.device.getCurrentProfile()?.stream ?? null,
      mjpegUrl: urls.mjpeg,
      snapshotUrl: urls.snapshot
    };
  }

  private async fetchSnapshot({ service, camera, params, conn }: CommandContext): Promise<string> {
    if (this.loadingImages.has(conn) || conn.bufferedAmount > MAX_UNREAD_BYTES_FOR_IMAGE) {
      throw new Error('The previous image has not been received yet');
    }
    this.loadingImages.add(conn);
    try {
      const frame = await getSnapshot(service, camera, getProfileSelection(params));
      return `data:${frame.headers['content-type'] ?? 'image/jpeg'};base64,${frame.body.toString('base64')}`;
    } finally {
      this.loadingImages.delete(conn);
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

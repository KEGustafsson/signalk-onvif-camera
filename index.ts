/*
MIT License

Copyright (c) 2022 Karl-Erik Gustafsson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

'use strict';

import type { IncomingMessage } from 'http';

import type { CameraConfig, Credentials } from './lib/camera-config';
import type { CameraEntry } from './lib/camera-setup';
import type { CameraService } from './lib/camera-service';
import type { Camera } from './lib/device-registry';
import type { RouteRegistrarLike } from './lib/http-api';
import type { SecurityStrategyLike } from './lib/signalk-security';
import type { DeviceInformation, OnvifDiscoveryDevice, UnknownRecord } from './lib/types';
import type { PluginWebSocketServerLike, UpgradeServerLike, WsEndpoint } from './lib/ws-endpoint';

const onvif = require('./lib/node-onvif') as {
  startProbe(ipAddress?: string): Promise<OnvifDiscoveryDevice[]>;
  getProbeAddresses(ipAddress: string): string[];
  stopProbe(): void;
  OnvifDevice: import('./lib/device-registry').DeviceFactory;
};
const { keepResolvedHosts, parseCameraList, resolveCameraHosts } = require('./lib/camera-config') as typeof import('./lib/camera-config');
const { removeCameraEntry, saveCameraEntry } = require('./lib/camera-setup') as typeof import('./lib/camera-setup');
const { DeviceRegistry } = require('./lib/device-registry') as typeof import('./lib/device-registry');
const { FrameBroker } = require('./lib/frame-broker') as typeof import('./lib/frame-broker');
const { HttpApi } = require('./lib/http-api') as typeof import('./lib/http-api');
const { PtzError } = require('./lib/ptz-channel') as typeof import('./lib/ptz-channel');
const { PtzOperators } = require('./lib/ptz-operators') as typeof import('./lib/ptz-operators');
const { isStillAuthenticated, isWsAdmin, isWsWriteAllowed } = require('./lib/signalk-security') as typeof import('./lib/signalk-security');
const { validateDeviceAddress, validatePTZCommand } = require('./lib/utils/validation') as {
  validateDeviceAddress(address: unknown): string;
  validatePTZCommand(params: UnknownRecord): UnknownRecord;
};
const { CAMERA_BASE_PATH, PTZ_BASE_PATH, WsApi } = require('./lib/ws-api') as typeof import('./lib/ws-api');
const { openWsEndpoint } = require('./lib/ws-endpoint') as typeof import('./lib/ws-endpoint');
const WebSocketModule = require('ws') as typeof import('ws');

interface PluginSchemaProperty {
  type: string;
  title?: string;
  default?: boolean | number | string;
  minimum?: number;
  required?: string[];
  items?: {
    type: string;
    required?: string[];
    properties: Record<string, PluginSchemaProperty>;
  };
  properties?: Record<string, PluginSchemaProperty>;
}

interface PluginDefinition {
  id: string;
  name: string;
  description: string;
  start(options?: UnknownRecord, restartPlugin?: unknown): void;
  stop(): void;
  registerWithRouter(router: PluginRouterLike): void;
  uiSchema: UnknownRecord;
  schema: {
    type: 'object';
    title: string;
    description: string;
    properties: Record<string, PluginSchemaProperty>;
  };
}

// The router passed to registerWithRouter(). Recent servers let a plugin declare
// which user level a route needs; without that, plugin routes are admin-only.
interface PluginRouterLike extends RouteRegistrarLike {
  access?(level: 'readonly' | 'readwrite'): RouteRegistrarLike;
}

// Signal K PUT handler contract. A handler returns a synchronous result, or
// { state: 'PENDING' } and later resolves the operation via the callback.
interface PutHandlerResult {
  state: 'COMPLETED' | 'PENDING' | 'FAILED';
  statusCode?: number;
  message?: string;
}

type PutHandlerCallback = (result: PutHandlerResult) => void;

type PutHandler = (
  context: string,
  path: string,
  value: unknown,
  callback: PutHandlerCallback
) => PutHandlerResult;

interface PluginApp {
  debug(...args: unknown[]): void;
  setPluginStatus?(message: string): void;
  getSelfPath?(path: string): unknown;
  savePluginOptions?(configuration: UnknownRecord, callback: (error?: Error | null) => void): void;
  handleMessage?(pluginId: string, delta: UnknownRecord): void;
  registerPutHandler?(context: string, path: string, handler: PutHandler, source?: string): void;
  registerWebSocket?(path: string): PluginWebSocketServerLike | undefined;
  securityStrategy?: SecurityStrategyLike;
  server?: UpgradeServerLike | null;
}

/** Everything that belongs to one run of the plugin, from start() to stop(). */
interface PluginSession extends CameraService {
  readonly ipAddress: string | undefined;
  options: UnknownRecord;
  cameraConfigs: CameraConfig[];
  readonly isPublishing: boolean;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  /** The search for cameras that is going on. */
  discovery: Promise<void> | null;
}

const PLUGIN_ID = 'signalk-onvif-camera';
const ROUTE_BASE_PATH = `/plugins/${PLUGIN_ID}`;

const DEFAULT_SNAPSHOT_INTERVAL_MS = 100;
const MIN_SNAPSHOT_INTERVAL_MS = 50;
const DEFAULT_DISCOVERY_DELAY_S = 5;
// A probe takes a few seconds, so there is no point in running them closer.
const MIN_AUTO_DISCOVERY_INTERVAL_S = 10;
const ENVIRONMENT_CHECK_INTERVAL_MS = 10000;
// Timers fire immediately, over and over, when their delay exceeds 32 bits.
const MAX_TIMER_DELAY_S = 2 ** 31 / 1000 - 1;

function hasUpgradeListenerServer(server: PluginApp['server']): server is UpgradeServerLike {
  return Boolean(
    server
    && typeof server.on === 'function'
    && typeof server.removeListener === 'function'
  );
}

// Servers without app.registerWebSocket() have no documented API for receiving
// WebSocket upgrades. There, the only way to run an endpoint alongside Signal K's
// own is to listen on the underlying http.Server, as the server's own WebSocket
// interface does. Read via a computed key because it is not part of the API.
const HTTP_SERVER_PROPERTY = 'server' as const;
function getPluginHttpServer(pluginApp: PluginApp): PluginApp[typeof HTTP_SERVER_PROPERTY] {
  return pluginApp[HTTP_SERVER_PROPERTY];
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function toNumber(value: unknown, fallback: number, minimum: number, maximum = MAX_TIMER_DELAY_S): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, minimum), maximum) : fallback;
}

function getDefaultCredentials(options: UnknownRecord): Credentials {
  return { user: toText(options.userName), pass: toText(options.password) };
}

function getImageUrls(camera: Camera): { mjpeg: string; snapshot: string } {
  const query = `?address=${encodeURIComponent(camera.address)}`;
  return { mjpeg: `${ROUTE_BASE_PATH}/mjpeg${query}`, snapshot: `${ROUTE_BASE_PATH}/snapshot${query}` };
}

/** An error with the HTTP status code a PUT request should fail with. */
class PutError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

function toPutResult(error: unknown): PutHandlerResult {
  return {
    state: 'COMPLETED',
    statusCode: error instanceof PutError ? error.statusCode : 502,
    message: (error as Error).message
  };
}

module.exports = function createPlugin(app: PluginApp): PluginDefinition {
  let session: PluginSession | null = null;
  let wsEndpoint: WsEndpoint | null = null;

  const ptzOperators = new PtzOperators<Camera, import('ws').WebSocket>({
    isConnected: (conn) => conn.readyState === WebSocketModule.OPEN,
    stop: (camera, until) => {
      app.debug(`The client that started a PTZ move is gone, stopping ${camera.address}`);
      // After a restart of the plugin, someone else may have taken over the camera.
      const isTakenOver = (): boolean => {
        const successor = session?.registry.find(camera.address);
        return successor !== undefined && successor !== camera && successor.ptz.isUsed;
      };
      camera.ptz.stopPersistently(until, isTakenOver).catch((error: Error) => {
        app.debug(`Failed to stop ${camera.address}: ${error.message}`);
      });
    }
  });
  const httpApi = new HttpApi(() => session, (request) => isStillAuthenticated(app.securityStrategy, request));
  const wsApi = new WsApi({
    getService: () => session,
    ptzOperators,
    discover: async () => {
      if (session) {
        await discover(session);
      }
    },
    isWriteAllowed: (request: IncomingMessage, writePath) => isWsWriteAllowed(app.securityStrategy, request, writePath),
    isAdmin: (request: IncomingMessage) => isWsAdmin(app.securityStrategy, request),
    saveCamera: (entry: CameraEntry) => changeCameraList((list) => saveCameraEntry(list, entry, getPublishedNickname(entry.address))),
    removeCamera: (camera) => changeCameraList((list) => removeCameraEntry(list, camera.config?.address ?? '')),
    getEnvironmentMode,
    getImageUrls,
    log: (message) => app.debug(message)
  });

  const plugin: PluginDefinition = {
    id: PLUGIN_ID,
    name: 'Signal K Onvif Camera Interface',
    description: 'Signal K Onvif Camera Interface',
    start,
    stop,
    // Signal K calls this once, before the first start(), so routes survive
    // plugin restarts.
    registerWithRouter: (router) => {
      httpApi.registerRoutes(typeof router.access === 'function' ? router.access('readonly') : router);
    },
    uiSchema: {
      password: { 'ui:widget': 'password' },
      cameras: { items: { password: { 'ui:widget': 'password' } } }
    },
    schema: {
      type: 'object',
      title: 'Onvif Camera Interface',
      description: 'Make an ONVIF user profile to camera(s) and add camera(s) IP below',
      properties: {
        ipAddress: {
          type: 'string',
          title: 'IP address of this server on the LAN where the cameras are. Leave empty to search all networks.'
        },
        userName: {
          type: 'string',
          title: 'Default ONVIF username for camera(s)'
        },
        password: {
          type: 'string',
          title: 'Default ONVIF password for camera(s)'
        },
        autoDiscoveryInterval: {
          type: 'number',
          title: 'Auto-discovery interval in seconds (0 to disable)',
          default: 0
        },
        snapshotInterval: {
          type: 'number',
          title: 'Snapshot refresh interval in milliseconds',
          default: 100,
          minimum: 50
        },
        enableSignalKIntegration: {
          type: 'boolean',
          title: 'Publish camera data to Signal K paths',
          default: false
        },
        discoverOnStart: {
          type: 'boolean',
          title: 'Run camera discovery when plugin starts',
          default: true
        },
        startupDiscoveryDelay: {
          type: 'number',
          title: 'Delay before startup discovery in seconds',
          default: 5,
          minimum: 1
        },
        cameras: {
          type: 'array',
          title: 'Camera List',
          items: {
            type: 'object',
            required: [],
            properties: {
              address: {
                type: 'string',
                title: 'Camera address, e.g. 192.168.1.50, camera.local:8080 or the URL of its ONVIF service. Also used for cameras that discovery cannot find'
              },
              name: {
                type: 'string',
                title: 'Camera display name'
              },
              nickname: {
                type: 'string',
                title: 'Signal K path nickname (e.g., "bow", "stern", "mast"). Used in path: sensors.camera.[nickname]'
              },
              userName: {
                type: 'string',
                title: 'Camera-specific username (overrides default)'
              },
              password: {
                type: 'string',
                title: 'Camera-specific password (overrides default)'
              }
            }
          }
        }
      }
    }
  };

  function start(options: UnknownRecord = {}): void {
    stop();

    const credentials = getDefaultCredentials(options);
    const cameraConfigs = parseCameraList(options.cameras, credentials, (message) => app.debug(message));
    const snapshotInterval = toNumber(options.snapshotInterval, DEFAULT_SNAPSHOT_INTERVAL_MS, MIN_SNAPSHOT_INTERVAL_MS);
    const registry = new DeviceRegistry({
      OnvifDevice: onvif.OnvifDevice,
      configs: cameraConfigs,
      defaultCredentials: credentials,
      onChange: () => handleChange(current),
      onConnected: (camera, information) => handleConnected(current, camera, information),
      onConnectionLost: (camera) => handleConnectionLost(current, camera),
      log: (message) => app.debug(message)
    });
    const current: PluginSession = {
      registry,
      options,
      cameraConfigs,
      snapshotInterval,
      ipAddress: toText(options.ipAddress).trim() || undefined,
      isPublishing: options.enableSignalKIntegration === true,
      timers: new Set(),
      discovery: null,
      frames: new FrameBroker({
        maxAge: snapshotInterval,
        onFrame: (camera) => registry.markSeen(camera),
        onFailure: (camera, error) => registry.markFailed(camera, error)
      })
    };
    session = current;

    registerPutHandlers();
    openWebSocketEndpoint();
    handleChange(current);

    let environmentMode = getEnvironmentMode();
    current.timers.add(setInterval(() => {
      if (environmentMode !== getEnvironmentMode()) {
        environmentMode = getEnvironmentMode();
        wsApi.announceState();
      }
      if (wsApi.isWatched) {
        registry.retryRejected();
      }
    }, ENVIRONMENT_CHECK_INTERVAL_MS));

    if (options.discoverOnStart !== false) {
      const delay = toNumber(options.startupDiscoveryDelay, DEFAULT_DISCOVERY_DELAY_S, 0);
      app.debug(`Startup discovery scheduled in ${delay} seconds...`);
      current.timers.add(setTimeout(() => void discoverInBackground(current), delay * 1000));
    }
    const autoDiscoveryInterval = toNumber(options.autoDiscoveryInterval, 0, 0);
    if (autoDiscoveryInterval > 0) {
      const interval = Math.max(autoDiscoveryInterval, MIN_AUTO_DISCOVERY_INTERVAL_S);
      app.debug(`Auto-discovery enabled: every ${interval} seconds`);
      current.timers.add(setInterval(() => void discoverInBackground(current), interval * 1000));
    }
  }

  function stop(): void {
    ptzOperators.releaseAll();
    session?.registry.close();
    session?.timers.forEach((timer) => clearTimeout(timer));
    session = null;
    onvif.stopProbe();
    httpApi.stopStreams();
    wsEndpoint?.close();
    wsEndpoint = null;
  }

  function openWebSocketEndpoint(): void {
    const server = getPluginHttpServer(app);
    wsEndpoint = openWsEndpoint({
      pluginId: plugin.id,
      path: '/ws',
      registerWebSocket: typeof app.registerWebSocket === 'function'
        ? (endpointPath) => (app.registerWebSocket as NonNullable<PluginApp['registerWebSocket']>)(endpointPath)
        : undefined,
      server: hasUpgradeListenerServer(server) ? server : undefined,
      getSecurityStrategy: () => app.securityStrategy,
      onConnection: (conn, request) => wsApi.handleConnection(conn, request)
    });
    app.debug(wsEndpoint ? 'Onvif Camera WebSocket endpoint is open' : 'SignalK HTTP server not available - WebSocket disabled');
  }

  function handleChange(current: PluginSession): void {
    // The registry reports the cameras it starts with before the session exists.
    if (session !== current) {
      return;
    }
    wsApi.announceState();
    const cameras = current.registry.list();
    const connected = cameras.filter((camera) => camera.isConnected).length;
    app.setPluginStatus?.(cameras.length === 0
      ? 'No cameras found yet'
      : `${cameras.length} camera${cameras.length === 1 ? '' : 's'} available, ${connected} connected`);
  }

  /** Day or night, as set by the crew or by a plugin such as derived-data. */
  function getEnvironmentMode(): string | null {
    const mode = app.getSelfPath?.('environment.mode');
    const value = typeof mode === 'object' && mode !== null ? (mode as UnknownRecord).value : mode;
    return typeof value === 'string' ? value : null;
  }

  /** The nickname that others know a camera by, which renaming it must not change. */
  function getPublishedNickname(address: string): string | undefined {
    return session?.isPublishing ? session.registry.findForSetup(address)?.camera.nickname : undefined;
  }

  let lastChange: Promise<void> = Promise.resolve();

  /** Changes the Camera List. One change after another, so that none undoes another. */
  function changeCameraList(change: (list: unknown) => UnknownRecord[]): Promise<void> {
    const current = session;
    const result = lastChange.then(() => saveCameraList(current, change));
    lastChange = result.catch(() => undefined);
    return result;
  }

  async function saveCameraList(current: PluginSession | null, change: (list: unknown) => UnknownRecord[]): Promise<void> {
    if (!current || session !== current) {
      throw new Error('The plugin is not running, or was restarted');
    }
    const cameras = change(current.options.cameras);
    const options = { ...current.options, cameras };
    await new Promise<void>((resolve, reject) => {
      if (!app.savePluginOptions) {
        reject(new Error('This Signal K server cannot save plugin settings'));
        return;
      }
      app.savePluginOptions(options, (error) => (error ? reject(error) : resolve()));
    });
    if (session !== current) {
      throw new Error('The plugin was restarted in the meantime. Please check whether the change was saved');
    }
    current.options = options;
    const { cameraConfigs } = current;
    current.cameraConfigs = parseCameraList(cameras, getDefaultCredentials(options), (message) => app.debug(message));
    keepResolvedHosts(current.cameraConfigs, cameraConfigs);
    current.registry.reconfigure(current.cameraConfigs);
  }

  // ── Discovery and connecting ───────────────────────────────────────────────

  /** Searches for cameras. Simultaneous requests share one search and its result. */
  function discover(current: PluginSession): Promise<void> {
    current.discovery ??= search(current).finally(() => {
      current.discovery = null;
    });
    return current.discovery;
  }

  async function search(current: PluginSession): Promise<void> {
    if (current.ipAddress && onvif.getProbeAddresses(current.ipAddress).length === 0) {
      app.debug(`This server does not have the configured IP address ${current.ipAddress}, searching the default network only`);
    }
    const [devices] = await Promise.all([
      onvif.startProbe(current.ipAddress),
      resolveCameraHosts(current.cameraConfigs)
    ]);
    if (session !== current) {
      throw new Error('The plugin was restarted');
    }
    const added = current.registry.update(devices);
    added.forEach((camera) => app.debug(`Discovered new camera: ${camera.name} (${camera.address})`));
    if (current.isPublishing) {
      added.filter((camera) => !camera.config).forEach((camera) => publishCamera(camera, {
        address: camera.address,
        discovered: true,
        connected: false
      }));
    }
  }

  async function discoverInBackground(current: PluginSession): Promise<void> {
    try {
      await discover(current);
    } catch (error) {
      app.debug('Discovery failed:', (error as Error).message);
    }
    if (session !== current || !current.isPublishing) {
      return;
    }
    // Cameras in the Camera List are published with their details, which
    // requires a connection. They need not be discoverable for that.
    await Promise.all(current.registry.list()
      .filter((camera) => camera.config && !camera.isConnected)
      .map((camera) => current.registry.ensureConnected(camera).catch((error: Error) => {
        app.debug(`Failed to connect to ${camera.address}: ${error.message}`);
      })));
  }

  function handleConnected(current: PluginSession, camera: Camera, information: DeviceInformation | null): void {
    if (session !== current) {
      return;
    }
    if (current.isPublishing) {
      publishCamera(camera, {
        manufacturer: information?.Manufacturer || 'Unknown',
        model: information?.Model || 'Unknown',
        address: camera.address,
        connected: true,
        ...getImageUrls(camera)
      });
    }
  }

  function handleConnectionLost(current: PluginSession, camera: Camera): void {
    if (session !== current) {
      return;
    }
    app.debug(`Lost the connection to ${camera.address}`);
    if (current.isPublishing) {
      publishCamera(camera, { address: camera.address, connected: false, ...getImageUrls(camera) });
    }
  }

  function publishCamera(camera: Camera, value: UnknownRecord): void {
    app.handleMessage?.(plugin.id, {
      updates: [{
        source: { label: plugin.id },
        timestamp: new Date().toISOString(),
        values: [{ path: `${CAMERA_BASE_PATH}.${camera.nickname}`, value }]
      }]
    });
  }

  // ── Signal K PUT-based PTZ API ─────────────────────────────────────────────
  // These handlers expose the same PTZ operations as the WebSocket API through
  // Signal K's standard PUT mechanism, giving external plugins and apps an easy
  // integration point that does not require the plugin's WebSocket protocol.
  // External clients issue a PUT to
  //   /signalk/v1/api/vessels/self/sensors/camera/ptz/{move,stop,home,preset}
  // (or send an equivalent delta put request) with a value carrying the target
  // camera address.

  // Signal K deregisters a plugin's PUT handlers when the plugin stops, so they
  // are registered on every start(). This does not stack duplicates.
  function registerPutHandlers(): void {
    if (typeof app.registerPutHandler !== 'function') {
      return;
    }
    app.registerPutHandler('vessels.self', `${PTZ_BASE_PATH}.move`, handlePtzMovePut, plugin.id);
    app.registerPutHandler('vessels.self', `${PTZ_BASE_PATH}.stop`, handlePtzStopPut, plugin.id);
    app.registerPutHandler('vessels.self', `${PTZ_BASE_PATH}.home`, handlePtzHomePut, plugin.id);
    app.registerPutHandler('vessels.self', `${PTZ_BASE_PATH}.preset`, handlePtzPresetPut, plugin.id);
    app.debug('Onvif Camera PTZ PUT handlers registered');
  }

  // Coerce a PUT value into a params record. A bare string value is treated as
  // the camera address so callers can PUT just an address to stop/home a camera.
  function normalizePtzPutValue(value: unknown): UnknownRecord {
    if (typeof value === 'string') {
      return { address: value };
    }
    return typeof value === 'object' && value !== null ? value as UnknownRecord : {};
  }

  const PTZ_ERROR_STATUS = { 'unreachable': 502, 'unsupported': 405, 'no-profile': 409, 'closed': 503, 'replaced': 409 };

  // Shared PUT flow: find the camera, run the PTZ command, which connects to the
  // camera first if necessary, and translate the outcome into a PUT result.
  function runPtzPut(address: string, send: (camera: Camera) => Promise<void>, callback: PutHandlerCallback): PutHandlerResult {
    if (!session) {
      return toPutResult(new PutError('The plugin is not running', 503));
    }
    const camera = session.registry.find(address);
    if (!camera) {
      return toPutResult(new PutError('The specified device is not found: ' + address, 404));
    }
    // Once accepted, this caller's command must outlive the connection of the
    // WebSocket client that moved the camera before.
    ptzOperators.run(camera, { client: null }, () => send(camera))
      .then((): PutHandlerResult => ({ state: 'COMPLETED', statusCode: 200 }), (error: Error) => toPutResult(error instanceof PtzError
        ? new PutError(error.reason === 'unreachable' ? `Failed to connect to camera ${address}: ${error.message}` : error.message, PTZ_ERROR_STATUS[error.reason])
        : error))
      .then(callback)
      .catch((error: Error) => app.debug('Failed to report a PUT result:', error.message));
    return { state: 'PENDING' };
  }

  // PUT sensors.camera.ptz.move
  // value: { address, speed: { x, y, z }, timeout? } — continuous PTZ move.
  function handlePtzMovePut(_context: string, _path: string, value: unknown, callback: PutHandlerCallback): PutHandlerResult {
    let command: UnknownRecord;
    try {
      command = validatePTZCommand(normalizePtzPutValue(value));
    } catch (error) {
      return toPutResult(new PutError((error as Error).message, 400));
    }
    return runPtzPut(command.address as string, (camera) => camera.ptz.move(command), callback);
  }

  // PUT sensors.camera.ptz.stop
  // value: { address } (or a bare address string) — stop pan/tilt/zoom.
  function handlePtzStopPut(_context: string, _path: string, value: unknown, callback: PutHandlerCallback): PutHandlerResult {
    let address: string;
    try {
      address = validateDeviceAddress(normalizePtzPutValue(value).address);
    } catch (error) {
      return toPutResult(new PutError((error as Error).message, 400));
    }
    return runPtzPut(address, (camera) => camera.ptz.stop(), callback);
  }

  // PUT sensors.camera.ptz.home
  // value: { address, speed? } (or a bare address string) — go to home position.
  function handlePtzHomePut(_context: string, _path: string, value: unknown, callback: PutHandlerCallback): PutHandlerResult {
    const params = normalizePtzPutValue(value);
    let address: string;
    try {
      address = validateDeviceAddress(params.address);
    } catch (error) {
      return toPutResult(new PutError((error as Error).message, 400));
    }
    const { speed } = params;
    if (speed !== undefined && !(typeof speed === 'number' && speed >= 0 && speed <= 1)) {
      return toPutResult(new PutError('Speed must be between 0 and 1', 400));
    }
    return runPtzPut(address, (camera) => camera.ptz.home(speed), callback);
  }

  // PUT sensors.camera.ptz.preset
  // value: { address, preset } — go to a saved position, by its name or token.
  function handlePtzPresetPut(_context: string, _path: string, value: unknown, callback: PutHandlerCallback): PutHandlerResult {
    const { address, preset } = normalizePtzPutValue(value);
    try {
      validateDeviceAddress(address);
    } catch (error) {
      return toPutResult(new PutError((error as Error).message, 400));
    }
    if (typeof preset !== 'string' || !preset) {
      return toPutResult(new PutError('The name or token of a preset is required', 400));
    }
    return runPtzPut(address as string, async (camera) => {
      await session?.registry.ensureConnected(camera);
      const presets = camera.device.services.ptz ? await camera.device.getPtzPresets() : [];
      const match = presets.find(({ token }) => token === preset) ?? presets.find(({ name }) => name.toLowerCase() === preset.toLowerCase());
      if (!match && camera.device.services.ptz) {
        throw new PutError(`The camera has no preset '${preset}'`, 404);
      }
      await camera.ptz.gotoPreset(match?.token ?? preset);
    }, callback);
  }

  return plugin;
};

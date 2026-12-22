/**
 * End-to-end tests for the security of the plugin's WebSocket endpoint: a real
 * HTTP server, a real WebSocket client and a camera that really gets moved.
 */

import { createServer } from 'http';
import type { IncomingMessage, Server } from 'http';
import type { AddressInfo } from 'net';
import { EventEmitter } from 'events';
import WebSocket from 'ws';

import { parseCookies } from '../lib/signalk-security';
import { FakeCamera } from './helpers/fake-camera';
import type { CreatePlugin, JsonRecord, PluginLike } from './test-types';

const createPlugin = require('../index') as CreatePlugin;
const onvif = require('../lib/node-onvif') as { startProbe(): Promise<unknown[]> };
const config = require('../lib/config/defaults') as { websocket: { pingInterval: number } };

const ENDPOINT = '/plugins/signalk-onvif-camera/ws';
const ADDRESS = '127.0.0.1';

type Principal = { identifier: string; permissions: 'readonly' | 'readwrite' | 'admin' };
type AuthenticatedRequest = IncomingMessage & {
  cookies?: Record<string, string>;
  query?: Record<string, string>;
  skPrincipal?: Principal;
};

/** Mirrors the behaviour of signalk-server's tokensecurity strategy. */
class TokenSecurity {
  public readonly users: Record<string, Principal> = {
    'reader-token': { identifier: 'reader', permissions: 'readonly' },
    'crew-token': { identifier: 'crew', permissions: 'readwrite' }
  };
  public readonly putRequests: Array<[string, string]> = [];

  public authorizeWS(request: AuthenticatedRequest): void {
    const token = request.query?.token ?? request.cookies?.JAUTHENTICATION;
    if (!token || !(token in this.users)) {
      throw new Error('Missing or invalid access token');
    }
    request.skPrincipal = this.users[token];
  }

  public shouldAllowPut(request: AuthenticatedRequest, context: string, _source: string | null, path: string): boolean {
    this.putRequests.push([context, path]);
    return request.skPrincipal?.permissions === 'readwrite' || request.skPrincipal?.permissions === 'admin';
  }
}

class Client {
  private constructor(private readonly socket: WebSocket) {}

  /** Resolves to a client, or to the HTTP status that refused the upgrade. */
  public static connect(port: number, options: { token?: string; query?: string } = {}): Promise<Client | number> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${ENDPOINT}${options.query ?? ''}`, {
        headers: options.token ? { cookie: `theme=dark; JAUTHENTICATION=${options.token}` } : {}
      });
      socket.on('open', () => resolve(new Client(socket)));
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.on('error', reject);
    });
  }

  public request(method: string, params: JsonRecord = {}): Promise<JsonRecord> {
    return new Promise((resolve) => {
      const onMessage = (data: WebSocket.RawData): void => {
        const message = JSON.parse(data.toString()) as JsonRecord;
        if (message.id === method) {
          this.socket.off('message', onMessage);
          resolve(message);
        }
      };
      this.socket.on('message', onMessage);
      this.socket.send(JSON.stringify({ method, params }));
    });
  }

  public closed(): Promise<number> {
    return new Promise((resolve) => this.socket.on('close', resolve));
  }

  public close(): void {
    this.socket.close();
  }

  public send(data: string): void {
    this.socket.send(data);
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for a condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('WebSocket endpoint security', () => {
  const originalPingInterval = config.websocket.pingInterval;
  let camera: FakeCamera;
  let server: Server;
  let port: number;
  let plugin: PluginLike;
  let security: TokenSecurity;
  let app: JsonRecord & { securityStrategy?: unknown };

  async function connectAs(token?: string): Promise<Client> {
    const client = await Client.connect(port, { token });
    if (typeof client === 'number') {
      throw new Error(`The upgrade was refused with status ${client}`);
    }
    return client;
  }

  function startPlugin(options: JsonRecord = {}): void {
    plugin = createPlugin(app as never);
    plugin.start({ userName: 'onvif', password: 'secret', discoverOnStart: false, ...options });
  }

  beforeEach(async () => {
    camera = await new FakeCamera().start();
    jest.spyOn(onvif, 'startProbe').mockResolvedValue([{ urn: 'urn:1', name: 'Fake', xaddrs: [camera.xaddr], scopes: [], types: [] }]);
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    security = new TokenSecurity();
    app = { debug: jest.fn(), handleMessage: jest.fn(), server, securityStrategy: security };
  });

  afterEach(async () => {
    config.websocket.pingInterval = originalPingInterval;
    plugin.stop();
    server.closeAllConnections?.(); // Node.js 18.2+
    await new Promise((resolve) => server.close(resolve));
    await camera.stop();
    jest.restoreAllMocks();
  });

  test('refuses clients without a valid token', async () => {
    startPlugin();
    await expect(Client.connect(port)).resolves.toBe(401);
    await expect(Client.connect(port, { token: 'forged' })).resolves.toBe(401);
    expect(camera.requests).toHaveLength(0);
  });

  test('accepts a token from the session cookie or the query string', async () => {
    startPlugin();
    await expect((await connectAs('reader-token')).request('ping')).resolves.toMatchObject({ result: 'pong' });
    await expect(Client.connect(port, { query: '?token=reader-token' })).resolves.toBeInstanceOf(Client);
  });

  test('fails closed when the security strategy cannot authenticate WebSockets', async () => {
    app.securityStrategy = {};
    startPlugin();
    await expect(Client.connect(port)).resolves.toBe(401);
  });

  test('lets everyone in when the server runs without security', async () => {
    app.securityStrategy = undefined;
    startPlugin();
    const client = await connectAs();
    await client.request('startDiscovery');
    await expect(client.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
    await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 1 } })).resolves.toMatchObject({ result: true });
  });

  test('lets read-only users view but not control or reconfigure a camera', async () => {
    startPlugin();
    const client = await connectAs('reader-token');
    await client.request('startDiscovery');
    await expect(client.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result.Manufacturer', 'Fake');
    await expect(client.request('fetchSnapshot', { address: ADDRESS })).resolves.toHaveProperty('result');

    for (const [method, params] of [
      ['ptzMove', { speed: { x: 1 } }],
      ['ptzStop', {}],
      ['ptzHome', {}],
      ['changeProfile', { token: 'sub' }],
      ['connect', { user: 'intruder', pass: 'x' }]
    ] as Array<[string, JsonRecord]>) {
      await expect(client.request(method, { address: ADDRESS, ...params })).resolves.toEqual({ id: method, error: 'Unauthorized' });
    }
    expect(camera.actions).not.toContain('ContinuousMove');
    expect(camera.actions).not.toContain('Stop');
    expect(camera.actions).not.toContain('GotoHomePosition');
  });

  test('keeps the selected profile when a read-only user connects', async () => {
    startPlugin();
    const crew = await connectAs('crew-token');
    await crew.request('startDiscovery');
    await crew.request('connect', { address: ADDRESS });
    await crew.request('changeProfile', { address: ADDRESS, token: 'sub' });
    await (await connectAs('reader-token')).request('connect', { address: ADDRESS });
    await expect(crew.request('getProfiles', { address: ADDRESS })).resolves.toHaveProperty('result.current', 'sub');
  });

  // Reconnecting reads the profiles first and then more about each of them.
  test.each(['GetProfiles', 'GetStreamUri'])('keeps a profile that is selected while another user connects, before %s', async (action) => {
    startPlugin();
    const crew = await connectAs('crew-token');
    await crew.request('startDiscovery');
    await crew.request('connect', { address: ADDRESS });
    const reader = await connectAs('reader-token');
    const release = camera.hold(action);
    const connected = reader.request('connect', { address: ADDRESS });
    await waitFor(() => camera.pendingActions.has(action));
    await crew.request('changeProfile', { address: ADDRESS, token: 'sub' });
    release();
    await expect(connected).resolves.toHaveProperty('result');
    await expect(crew.request('getProfiles', { address: ADDRESS })).resolves.toHaveProperty('result.current', 'sub');
  });

  test('lets a user who may only move cameras stop the movement, but not that of others', async () => {
    startPlugin();
    security.shouldAllowPut = (_request: unknown, _context: string, _source: unknown, path: string) => path.endsWith('.move');
    const client = await connectAs('crew-token');
    const other = await connectAs('crew-token');
    await client.request('startDiscovery');
    await client.request('connect', { address: ADDRESS });
    const move = (mover: Client, timeout = 30): Promise<JsonRecord> => mover.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout });
    const stop = (stopper: Client): Promise<JsonRecord> => stopper.request('ptzStop', { address: ADDRESS });
    const unauthorized = { id: 'ptzStop', error: 'Unauthorized' };

    await expect(stop(client)).resolves.toEqual(unauthorized);
    // The camera accepts whole seconds only.
    await expect(move(client, 1.5)).resolves.toHaveProperty('error');
    await expect(stop(client)).resolves.toEqual(unauthorized);

    await move(client);
    await expect(stop(other)).resolves.toEqual(unauthorized);
    await move(other);
    await expect(stop(client)).resolves.toEqual(unauthorized);
    await expect(stop(other)).resolves.toMatchObject({ result: true });
    await expect(stop(other)).resolves.toEqual(unauthorized);

    // A button may be released before the camera has answered.
    const release = camera.hold('ContinuousMove');
    const moving = move(client);
    await waitFor(() => camera.pendingActions.has('ContinuousMove'));
    await expect(stop(client)).resolves.toMatchObject({ result: true });
    release();
    await expect(moving).resolves.toMatchObject({ result: true });
    // That late answer does not make it the mover again.
    await expect(stop(client)).resolves.toEqual(unauthorized);

    // The camera moves, even though its answer was lost.
    camera.lostActions.add('ContinuousMove');
    await expect(move(client)).resolves.toHaveProperty('error');
    await expect(stop(client)).resolves.toMatchObject({ result: true });
  });

  test('keeps working credentials when others connect or try different ones', async () => {
    startPlugin({ password: 'outdated' });
    const crew = await connectAs('crew-token');
    const reader = await connectAs('reader-token');
    await crew.request('startDiscovery');
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('error');
    await expect(crew.request('connect', { address: ADDRESS, user: 'onvif', pass: 'secret' })).resolves.toHaveProperty('result');
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
    await expect(crew.request('connect', { address: ADDRESS, user: 'onvif', pass: 'typo' })).resolves.toHaveProperty('error');
    await expect(crew.request('ptzMove', { address: ADDRESS, speed: { x: 1 } })).resolves.toMatchObject({ result: true });

    // Other problems do not mean that the credentials are wrong.
    camera.lostActions.add('GetProfiles');
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('error');
    camera.lostActions.clear();
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
  });

  test('checks PTZ commands against the same paths as the PUT API', async () => {
    startPlugin();
    const client = await connectAs('crew-token');
    await client.request('startDiscovery');
    await client.request('connect', { address: ADDRESS });
    await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 1 } })).resolves.toMatchObject({ result: true });
    await expect(client.request('ptzStop', { address: ADDRESS })).resolves.toMatchObject({ result: true });
    expect(security.putRequests).toEqual([
      ['vessels.self', 'sensors.camera.ptz.move'],
      ['vessels.self', 'sensors.camera.ptz.stop']
    ]);
  });

  test('disconnects a client whose access has been revoked', async () => {
    config.websocket.pingInterval = 20;
    startPlugin();
    const client = await connectAs('crew-token');
    const closed = client.closed();
    delete security.users['crew-token'];
    await expect(closed).resolves.toBe(1008);
  });

  test('keeps responsive clients connected across liveness checks', async () => {
    config.websocket.pingInterval = 20;
    startPlugin();
    const client = await connectAs('crew-token');
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(client.request('ping')).resolves.toMatchObject({ result: 'pong' });
  });

  test('rejects oversized messages', async () => {
    startPlugin();
    const client = await connectAs('crew-token');
    const closed = client.closed();
    client.send(JSON.stringify({ method: 'ping', params: { padding: 'x'.repeat(100000) } }));
    await expect(closed).resolves.toBe(1009);
  });

  test('closes clients and stops listening when the plugin stops', async () => {
    startPlugin();
    const client = await connectAs('crew-token');
    const closed = client.closed();
    plugin.stop();
    await expect(closed).resolves.toBe(1001);
    expect(server.listenerCount('upgrade')).toBe(0);
  });

  test('uses the documented registerWebSocket API when the server provides it', async () => {
    const endpoint = Object.assign(new EventEmitter(), { close: jest.fn() });
    const registerWebSocket = jest.fn(() => endpoint);
    app.registerWebSocket = registerWebSocket;
    startPlugin();

    expect(registerWebSocket).toHaveBeenCalledWith('/ws');
    expect(server.listenerCount('upgrade')).toBe(0);

    server.on('upgrade', (request, socket, head) => endpoint.emit('upgrade', request, socket, head));
    await expect(Client.connect(port)).resolves.toBe(401);
    await expect((await connectAs('crew-token')).request('ping')).resolves.toMatchObject({ result: 'pong' });

    plugin.stop();
    expect(endpoint.close).toHaveBeenCalled();
  });
});

describe('parseCookies', () => {
  test('parses, unquotes and decodes cookies', () => {
    expect({ ...parseCookies('a=1; b="two"; c=x%20y; d=%E0%A4%A; e=k=v; =bad; flag') }).toEqual({
      a: '1', b: 'two', c: 'x y', d: '%E0%A4%A', e: 'k=v'
    });
  });

  test('keeps the first of duplicate cookies and handles a missing header', () => {
    expect(parseCookies('a=1; a=2').a).toBe('1');
    expect({ ...parseCookies(undefined) }).toEqual({});
    expect(parseCookies('__proto__=x').__proto__).toBe('x');
  });
});

/**
 * End-to-end tests for the security of the plugin's WebSocket endpoint: a real
 * HTTP server, a real WebSocket client and a camera that really gets moved.
 */

import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import WebSocket from 'ws';

import { parseCookies } from '../lib/signalk-security';
import { FakeCamera } from './helpers/fake-camera';
import { PluginHarness, waitFor } from './helpers/plugin-harness';
import { WsClient } from './helpers/ws-client';
import type { JsonRecord } from './test-types';

const config = require('../lib/config/defaults') as { websocket: { pingInterval: number } };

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

describe('WebSocket endpoint security', () => {
  const originalPingInterval = config.websocket.pingInterval;
  let camera: FakeCamera;
  let harness: PluginHarness;
  let port: number;
  let security: TokenSecurity;

  function connectAs(token?: string): Promise<WsClient> {
    return harness.connectClient(token);
  }

  function startPlugin(): void {
    harness.start();
  }

  beforeEach(async () => {
    camera = await new FakeCamera().start();
    security = new TokenSecurity();
    harness = await new PluginHarness({ securityStrategy: security }).listen();
    harness.discover([{ urn: 'urn:1', name: 'Fake', xaddrs: [camera.xaddr] }]);
    port = harness.port;
  });

  afterEach(async () => {
    config.websocket.pingInterval = originalPingInterval;
    await harness.stop();
    await camera.stop();
  });

  test('refuses clients without a valid token', async () => {
    startPlugin();
    await expect(WsClient.connect(port)).resolves.toBe(401);
    await expect(WsClient.connect(port, { token: 'forged' })).resolves.toBe(401);
    expect(camera.requests).toHaveLength(0);
  });

  test('accepts a token from the session cookie or the query string', async () => {
    startPlugin();
    await expect((await connectAs('reader-token')).request('ping')).resolves.toMatchObject({ result: 'pong' });
    await expect(WsClient.connect(port, { query: '?token=reader-token' })).resolves.toBeInstanceOf(WsClient);
  });

  test('fails closed when the security strategy cannot authenticate WebSockets', async () => {
    harness.app.securityStrategy = {};
    startPlugin();
    await expect(WsClient.connect(port)).resolves.toBe(401);
  });

  test('lets everyone in when the server runs without security', async () => {
    harness.app.securityStrategy = undefined;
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
    const move = (mover: WsClient): Promise<JsonRecord> => mover.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout: 30 });
    const stop = (stopper: WsClient): Promise<JsonRecord> => stopper.request('ptzStop', { address: ADDRESS });
    const unauthorized = { id: 'ptzStop', error: 'Unauthorized' };

    await expect(stop(client)).resolves.toEqual(unauthorized);
    camera.rejectedActions.add('ContinuousMove');
    await expect(move(client)).resolves.toHaveProperty('error');
    camera.rejectedActions.clear();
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
    const stopping = stop(client);
    release();
    await expect(moving).resolves.toMatchObject({ result: true });
    await expect(stopping).resolves.toMatchObject({ result: true });
    expect(camera.actions.slice(-2)).toEqual(['ContinuousMove', 'Stop']);
    await expect(stop(client)).resolves.toEqual(unauthorized);

    // By the time the stop is carried out, the camera would move for someone else.
    await move(client);
    const proceed = camera.hold('ContinuousMove');
    const taking = move(other);
    await waitFor(() => camera.pendingActions.has('ContinuousMove'));
    await expect(stop(client)).resolves.toEqual(unauthorized);
    proceed();
    await expect(taking).resolves.toMatchObject({ result: true });
    expect(camera.actions.slice(-2)).toEqual(['ContinuousMove', 'ContinuousMove']);
  });

  test('keeps working credentials when others connect or try different ones', async () => {
    harness.start({ password: 'outdated' });
    const crew = await connectAs('crew-token');
    const reader = await connectAs('reader-token');
    await crew.request('startDiscovery');
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('error');
    await expect(crew.request('connect', { address: ADDRESS, user: 'onvif', pass: 'secret' })).resolves.toHaveProperty('result');
    await expect(reader.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
    await expect(crew.request('connect', { address: ADDRESS, user: 'onvif', pass: 'typo' })).resolves.toHaveProperty('error');
    await expect(crew.request('ptzMove', { address: ADDRESS, speed: { x: 1 } })).resolves.toMatchObject({ result: true });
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
    harness.plugin.stop();
    await expect(closed).resolves.toBe(1001);
    expect(harness.server.listenerCount('upgrade')).toBe(0);
  });

  describe('abandoned PTZ moves', () => {
    async function connectAndMove(timeout: number): Promise<WsClient> {
      const client = await connectAs('crew-token');
      await client.request('startDiscovery');
      await client.request('connect', { address: ADDRESS });
      await client.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout });
      return client;
    }

    test('stops the camera when the client that moved it disappears', async () => {
      startPlugin();
      (await connectAndMove(30)).drop();
      await waitFor(() => camera.actions.includes('Stop'));
    });

    test('stops the camera when the connection is lost without a sign', async () => {
      const intervals = jest.replaceProperty(config, 'websocket', { ...config.websocket, movingPingInterval: 20, movingTimeout: 150 } as never);
      startPlugin();
      const client = await connectAndMove(30);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(camera.actions).not.toContain('Stop');
      // A client that reads nothing does not answer pings either.
      client.pause();
      await waitFor(() => camera.actions.includes('Stop'));
      intervals.restore();
    });

    test('stops the camera when the plugin stops', async () => {
      startPlugin();
      await connectAndMove(30);
      harness.plugin.stop();
      await waitFor(() => camera.actions.includes('Stop'));
    });

    test('leaves the camera alone after an orderly stop', async () => {
      startPlugin();
      const client = await connectAndMove(30);
      await client.request('ptzStop', { address: ADDRESS });
      const closed = client.closed();
      client.close();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(camera.actions.filter((action) => action === 'Stop')).toHaveLength(1);
    });

    test('stops the camera when the client leaves before its move is carried out', async () => {
      startPlugin();
      const client = await connectAs('crew-token');
      await client.request('startDiscovery');
      await client.request('connect', { address: ADDRESS });
      const release = camera.hold('ContinuousMove');
      client.send(JSON.stringify({ method: 'ptzMove', params: { address: ADDRESS, speed: { x: 1 }, timeout: 30 } }));
      await waitFor(() => camera.pendingActions.has('ContinuousMove'));
      const closed = client.closed();
      client.close();
      await closed;
      release();
      await waitFor(() => camera.actions.includes('Stop'));
      expect(camera.actions.slice(-2)).toEqual(['ContinuousMove', 'Stop']);
    });

    test('stops the camera when its answer to the move was lost', async () => {
      startPlugin();
      const client = await connectAs('crew-token');
      await client.request('startDiscovery');
      await client.request('connect', { address: ADDRESS });
      camera.lostActions.add('ContinuousMove');
      await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout: 30 })).resolves.toHaveProperty('error');
      expect(camera.actions).toContain('ContinuousMove');
      client.close();
      await waitFor(() => camera.actions.includes('Stop'));
      expect(camera.actions.slice(-2)).toEqual(['ContinuousMove', 'Stop']);
    });

    test('watches the connection while the camera takes its time to answer', async () => {
      const intervals = jest.replaceProperty(config, 'websocket', { ...config.websocket, movingPingInterval: 20, movingTimeout: 150 } as never);
      startPlugin();
      const client = await connectAs('crew-token');
      await client.request('startDiscovery');
      await client.request('connect', { address: ADDRESS });
      const release = camera.hold('ContinuousMove');
      client.send(JSON.stringify({ method: 'ptzMove', params: { address: ADDRESS, speed: { x: 1 }, timeout: 30 } }));
      await waitFor(() => camera.pendingActions.has('ContinuousMove'));
      const terminate = jest.spyOn(WebSocket.prototype, 'terminate');
      client.pause();
      await waitFor(() => terminate.mock.calls.length > 0);
      terminate.mockRestore();
      release();
      await waitFor(() => camera.actions.includes('Stop'));
      expect(camera.actions.slice(-2)).toEqual(['ContinuousMove', 'Stop']);
      intervals.restore();
    });

    test('is not affected by a command the camera never accepted', async () => {
      startPlugin();
      const mover = await connectAndMove(30);
      const other = await connectAs('crew-token');
      camera.rejectedActions.add('ContinuousMove');
      await expect(other.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout: 30 })).resolves.toHaveProperty('error');
      const closed = other.closed();
      other.close();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(camera.actions).not.toContain('Stop');
      mover.drop();
      await waitFor(() => camera.actions.includes('Stop'));
    });

    test('stops the movement through the profile that started it', async () => {
      startPlugin();
      const client = await connectAndMove(30);
      await client.request('changeProfile', { address: ADDRESS, token: 'sub' });
      await client.request('ptzStop', { address: ADDRESS });
      expect(camera.requests.find((request) => request.action === 'Stop')?.body).toContain('>main</');
    });

    test('does not interrupt a move that another client has just requested', async () => {
      startPlugin();
      const first = await connectAndMove(30);
      const second = await connectAs('crew-token');
      const release = camera.hold('ContinuousMove');
      const moved = second.request('ptzMove', { address: ADDRESS, speed: { x: -1 }, timeout: 30 });
      await waitFor(() => camera.pendingActions.has('ContinuousMove'));
      const closed = first.closed();
      first.close();
      await closed;
      release();
      await expect(moved).resolves.toMatchObject({ result: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(camera.actions).not.toContain('Stop');
      second.drop();
      await waitFor(() => camera.actions.includes('Stop'));
    });

    test('leaves the camera alone when another client has taken over', async () => {
      startPlugin();
      const first = await connectAndMove(30);
      const second = await connectAndMove(30);
      const closed = first.closed();
      first.close();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(camera.actions).not.toContain('Stop');
      second.close();
      await waitFor(() => camera.actions.includes('Stop'));
    });
  });

  test('uses the documented registerWebSocket API when the server provides it', async () => {
    const endpoint = Object.assign(new EventEmitter(), { close: jest.fn() });
    const registerWebSocket = jest.fn(() => endpoint);
    harness.app.registerWebSocket = registerWebSocket;
    startPlugin();

    expect(registerWebSocket).toHaveBeenCalledWith('/ws');
    expect(harness.server.listenerCount('upgrade')).toBe(0);

    harness.server.on('upgrade', (request, socket, head) => endpoint.emit('upgrade', request, socket, head));
    await expect(WsClient.connect(port)).resolves.toBe(401);
    await expect((await connectAs('crew-token')).request('ping')).resolves.toMatchObject({ result: 'pong' });

    harness.plugin.stop();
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

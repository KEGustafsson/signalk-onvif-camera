import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { openWsEndpoint } from '../lib/ws-endpoint';
import type { WsEndpoint } from '../lib/ws-endpoint';

const config = require('../lib/config/defaults');

describe('WebSocket endpoint', () => {
  let server: Server;
  let endpoint: WsEndpoint | null;
  let sockets: WebSocket[];

  beforeEach(async () => {
    jest.replaceProperty(config, 'websocket', { ...config.websocket, pingInterval: 40 });
    jest.replaceProperty(config, 'server', { ...config.server, maxConnections: 2 });
    sockets = [];
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = openWsEndpoint({ pluginId: 'cam', path: '/ws', server, getSecurityStrategy: () => undefined, onConnection: () => undefined });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    endpoint?.close();
    sockets.forEach((socket) => socket.terminate());
    await new Promise((resolve) => server.close(resolve));
  });

  /** Resolves with what happens first. */
  function connect(options: { autoPong?: boolean } = {}): Promise<WebSocket | Error> {
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/plugins/cam/ws`, options);
    sockets.push(socket);
    return new Promise((resolve) => {
      socket.once('open', () => resolve(socket));
      socket.on('error', resolve);
    });
  }

  test('refuses more connections than the server can serve', async () => {
    const first = await connect() as WebSocket;
    await connect();
    await expect(connect()).resolves.toEqual(new Error('Unexpected server response: 503'));
    const closed = new Promise((resolve) => first.once('close', resolve));
    first.close();
    await closed;
    await expect(connect()).resolves.toBeInstanceOf(WebSocket);
  });

  test('drops connections whose other end is gone, and keeps the others', async () => {
    const healthy = await connect() as WebSocket;
    const gone = await connect({ autoPong: false }) as WebSocket;
    await new Promise((resolve) => gone.once('close', resolve));
    expect(healthy.readyState).toBe(WebSocket.OPEN);
  });

  test('listens on the HTTP server when registerWebSocket() returns no endpoint', async () => {
    endpoint?.close();
    const registerWebSocket = jest.fn(() => undefined);
    endpoint = openWsEndpoint({ pluginId: 'cam', path: '/ws', registerWebSocket, server, getSecurityStrategy: () => undefined, onConnection: () => undefined });
    expect(registerWebSocket).toHaveBeenCalledWith('/ws');
    await expect(connect()).resolves.toBeInstanceOf(WebSocket);
  });

  test('reports when the server offers no way to connect', () => {
    expect(openWsEndpoint({ pluginId: 'cam', path: '/ws', getSecurityStrategy: () => undefined, onConnection: () => undefined })).toBeNull();
  });
});

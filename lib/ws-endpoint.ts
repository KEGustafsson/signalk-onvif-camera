/**
 * The plugin's WebSocket endpoint: accepting, authenticating, supervising and
 * closing client connections.
 */

import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { SecurityStrategyLike } from './signalk-security';

const WebSocketModule = require('ws') as typeof import('ws');
const { isWsAuthenticated } = require('./signalk-security') as typeof import('./signalk-security');
const config = require('./config/defaults') as {
  server: { maxConnections: number };
  websocket: { pingInterval: number; closeTimeout: number; maxPayload: number };
};

type WsSocket = import('ws').WebSocket;
type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

const POLICY_VIOLATION = 1008;
const GOING_AWAY = 1001;

/** The subset of http.Server needed to receive WebSocket upgrades. */
export interface UpgradeServerLike {
  on(event: 'upgrade', listener: UpgradeListener): unknown;
  removeListener(event: 'upgrade', listener: UpgradeListener): unknown;
}

/** What app.registerWebSocket() returns (Signal K server 2.31 and later). */
export interface PluginWebSocketServerLike {
  on(event: 'upgrade', listener: UpgradeListener): unknown;
  close(): void;
}

export interface WsEndpointOptions {
  pluginId: string;
  /** Endpoint path below /plugins/<pluginId>. */
  path: string;
  registerWebSocket?(path: string): PluginWebSocketServerLike;
  /** Used only when the server does not provide registerWebSocket(). */
  server?: UpgradeServerLike;
  getSecurityStrategy(): SecurityStrategyLike | undefined;
  onConnection(socket: WsSocket, request: IncomingMessage): void;
}

export interface WsEndpoint {
  close(): void;
}

interface ClientState {
  request: IncomingMessage;
  isAlive: boolean;
}

function rejectUpgrade(socket: Duplex, status: string, body: string): void {
  // end() flushes the response before the socket is torn down.
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\n`
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
}

/**
 * Starts accepting WebSocket connections. Returns null when the host offers no
 * way to receive upgrade requests.
 */
export function openWsEndpoint(options: WsEndpointOptions): WsEndpoint | null {
  const clients = new Map<WsSocket, ClientState>();
  // noServer mode keeps ws from installing its own upgrade listener, which
  // would interfere with the Signal K stream on the same HTTP server.
  const wsServer = new WebSocketModule.Server({ noServer: true, maxPayload: config.websocket.maxPayload });

  const onUpgrade: UpgradeListener = (request, socket, head) => {
    // Node detaches its own error handler before emitting 'upgrade', so without
    // a listener a client disconnecting right now would crash the server.
    const ignoreSocketError = (): void => undefined;
    socket.on('error', ignoreSocketError);

    if (!isWsAuthenticated(options.getSecurityStrategy(), request)) {
      rejectUpgrade(socket, '401 Unauthorized', 'Unauthorized');
      return;
    }
    if (clients.size >= config.server.maxConnections) {
      rejectUpgrade(socket, '503 Service Unavailable', 'Too many connections');
      return;
    }

    wsServer.handleUpgrade(request, socket, head, (client) => {
      socket.removeListener('error', ignoreSocketError);
      clients.set(client, { request, isAlive: true });
      client.on('pong', () => {
        const state = clients.get(client);
        if (state) {
          state.isAlive = true;
        }
      });
      client.on('close', () => clients.delete(client));
      options.onConnection(client, request);
    });
  };

  // Drops connections whose peer has silently gone away, and those whose user
  // has been removed or whose token has expired since they connected.
  const superviseTimer = setInterval(() => {
    clients.forEach((state, client) => {
      if (!state.isAlive) {
        client.terminate();
        return;
      }
      if (!isWsAuthenticated(options.getSecurityStrategy(), state.request)) {
        client.close(POLICY_VIOLATION, 'Unauthorized');
        return;
      }
      state.isAlive = false;
      client.ping();
    });
  }, config.websocket.pingInterval);
  superviseTimer.unref();

  let detach: () => void;
  if (options.registerWebSocket) {
    const endpoint = options.registerWebSocket(options.path);
    endpoint.on('upgrade', onUpgrade);
    detach = () => endpoint.close();
  } else if (options.server) {
    const { server } = options;
    const pathname = `/plugins/${options.pluginId}${options.path}`;
    const onServerUpgrade: UpgradeListener = (request, socket, head) => {
      // Upgrades for other paths belong to Signal K itself or to other plugins.
      if ((request.url ?? '').split('?')[0] === pathname) {
        onUpgrade(request, socket, head);
      }
    };
    server.on('upgrade', onServerUpgrade);
    detach = () => server.removeListener('upgrade', onServerUpgrade);
  } else {
    clearInterval(superviseTimer);
    return null;
  }

  return {
    close(): void {
      clearInterval(superviseTimer);
      detach();
      const closing = Array.from(clients.keys());
      closing.forEach((client) => client.close(GOING_AWAY, 'Plugin stopped'));
      // Do not wait for peers that never complete the closing handshake.
      setTimeout(() => closing.forEach((client) => client.terminate()), config.websocket.closeTimeout).unref();
      wsServer.close();
    }
  };
}

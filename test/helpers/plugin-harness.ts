/**
 * Runs the real plugin inside a minimal Signal K stand-in: real HTTP routes,
 * real WebSocket upgrades and in-process cameras. Only the multicast search for
 * cameras is replaced, because its result must not depend on the network.
 */

import { createServer } from 'http';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import type { AddressInfo } from 'net';

import type { CreatePlugin, JsonRecord, PluginLike } from '../test-types';
import { WsClient } from './ws-client';

export interface PutResult {
  state: 'COMPLETED' | 'PENDING' | 'FAILED';
  statusCode?: number;
  message?: string;
}

type PutHandler = (context: string, path: string, value: unknown, callback: (result: PutResult) => void) => PutResult;
type RouteHandler = (request: IncomingMessage & { query: JsonRecord }, response: ServerResponse) => void;

export interface DiscoveredDevice {
  xaddrs: string[];
  name?: string;
  urn?: string;
}

const createPlugin = require('../../index') as CreatePlugin;
const onvif = require('../../lib/node-onvif') as { startProbe(address?: string): Promise<unknown[]> };

export async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for a condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export class PluginHarness {
  public readonly plugin: PluginLike;
  public readonly app: JsonRecord & { debug: jest.Mock; handleMessage: jest.Mock; setPluginStatus: jest.Mock; registerPutHandler: jest.Mock };
  public readonly probe = jest.spyOn(onvif, 'startProbe');
  public readonly server: Server;
  private readonly routes = new Map<string, RouteHandler>();
  private readonly putHandlers = new Map<string, PutHandler>();

  constructor(app: JsonRecord = {}) {
    this.server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const handler = this.routes.get(url.pathname);
      if (handler) {
        handler(Object.assign(request, { query: Object.fromEntries(url.searchParams) }), response);
      } else {
        response.writeHead(404).end();
      }
    });
    this.app = {
      debug: jest.fn(),
      handleMessage: jest.fn(),
      setPluginStatus: jest.fn(),
      registerPutHandler: jest.fn((_context: string, path: string, handler: PutHandler) => {
        this.putHandlers.set(path, handler);
      }),
      server: this.server,
      ...app
    };
    this.discover([]);
    this.plugin = createPlugin(this.app as never);
    this.plugin.registerWithRouter({
      get: jest.fn((path: string, handler: RouteHandler) => {
        this.routes.set('/plugins/signalk-onvif-camera' + path, handler);
      })
    });
  }

  public get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  public async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return this;
  }

  /** Determines what searches for cameras find from now on. */
  public discover(devices: DiscoveredDevice[]): void {
    this.probe.mockImplementation(() => Promise.resolve(devices.map((device) => ({ urn: '', name: '', scopes: [], types: [], ...device }))));
  }

  public start(options: JsonRecord = {}): void {
    this.plugin.start({ userName: 'onvif', password: 'secret', discoverOnStart: false, ...options });
  }

  public async connectClient(token?: string): Promise<WsClient> {
    const client = await WsClient.connect(this.port, { token });
    if (typeof client === 'number') {
      throw new Error(`The upgrade was refused with status ${client}`);
    }
    return client;
  }

  public get(path: string, query: Record<string, string> = {}, init?: RequestInit): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}/plugins/signalk-onvif-camera${path}?${new URLSearchParams(query)}`, init);
  }

  public put(command: 'move' | 'stop' | 'home' | 'preset', value: unknown): Promise<PutResult> {
    const path = `sensors.camera.ptz.${command}`;
    const handler = this.putHandlers.get(path);
    if (!handler) {
      throw new Error(`No PUT handler for ${path}`);
    }
    return new Promise((resolve) => {
      const result = handler('vessels.self', path, value, resolve);
      if (result.state !== 'PENDING') {
        resolve(result);
      }
    });
  }

  /** The values published to Signal K, by path. */
  public get published(): Record<string, JsonRecord> {
    const deltas = this.app.handleMessage.mock.calls.map((call) => call[1] as { updates: Array<{ values: Array<{ path: string; value: JsonRecord }> }> });
    return Object.fromEntries(deltas.flatMap(({ updates }) => updates.flatMap(({ values }) => values.map(({ path, value }) => [path, value]))));
  }

  public async stop(): Promise<void> {
    this.plugin.stop();
    this.server.closeAllConnections?.(); // Node.js 18.2+
    await new Promise((resolve) => this.server.close(resolve));
    this.probe.mockRestore();
  }
}

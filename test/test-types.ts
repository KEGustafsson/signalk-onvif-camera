import type { EventEmitter } from 'events';

export type JsonRecord = Record<string, unknown>;

export interface SchemaField extends JsonRecord {
  type?: string;
  default?: unknown;
  minimum?: number;
  properties?: Record<string, SchemaField>;
  items?: {
    properties: Record<string, SchemaField>;
  };
}

export interface PluginLike {
  id: string;
  name: string;
  start(options: JsonRecord): void;
  stop(): void;
  registerWithRouter(router: MockRouter): void;
  schema: {
    type?: string;
    properties: Record<string, SchemaField>;
  };
  uiSchema: {
    password: {
      'ui:widget'?: string;
    };
    cameras: {
      items: {
        password: {
          'ui:widget'?: string;
        };
      };
    };
  };
}

export interface MockRouter {
  get: jest.Mock;
  access?: jest.Mock;
}

/** The parts of the real Signal K security strategy that the plugin relies on. */
export interface SecurityStrategy {
  authorizeWS: jest.Mock<void, [unknown]>;
  shouldAllowPut: jest.Mock<boolean, [unknown, string, string | null, string]>;
}

export interface MockApp {
  setPluginStatus?: jest.Mock;
  setProviderStatus?: jest.Mock;
  debug: jest.Mock;
  handleMessage: jest.Mock;
  registerPutHandler?: jest.Mock;
  registerWebSocket?: jest.Mock;
  server: unknown | null;
  getDataDirPath: jest.Mock<string, []>;
  securityStrategy?: SecurityStrategy;
}

export type CreatePlugin = (app: MockApp) => PluginLike;

export interface MockSocket extends EventEmitter {
  readyState: number;
  send: jest.Mock<void, [string]>;
  close?: jest.Mock<void, []>;
  terminate?: jest.Mock<void, []>;
  ping?: jest.Mock<void, []>;
}

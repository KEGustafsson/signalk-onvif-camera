import http, { createServer } from 'http';
import type { RequestListener } from 'http';
import type { AddressInfo } from 'net';

export interface TestServer {
  url: string;
  close(): Promise<void>;
}

export async function startHttpServer(listener: RequestListener): Promise<TestServer> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections?.(); // Node.js 18.2+
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

/** Makes HTTP clients reuse connections, which Node.js does by default since version 19. */
export function reuseConnections(): void {
  const { globalAgent } = http;

  beforeAll(() => {
    http.globalAgent = new http.Agent({ keepAlive: true });
  });

  afterAll(() => {
    http.globalAgent.destroy();
    http.globalAgent = globalAgent;
  });
}

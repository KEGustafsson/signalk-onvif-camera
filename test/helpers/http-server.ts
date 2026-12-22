import { createServer } from 'http';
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

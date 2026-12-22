/**
 * Tests for the camera HTTP client, against real HTTP servers that behave the
 * way well-behaved, odd and hostile cameras do.
 */

import type { RequestListener } from 'http';
import { createServer } from 'net';
import type { AddressInfo, Socket } from 'net';

import { httpRequest, isOutcomeUnknown } from '../lib/modules/http-client';
import type { HttpRequest, HttpResponse } from '../lib/modules/http-client';
import { FakeCamera } from './helpers/fake-camera';
import { startHttpServer } from './helpers/http-server';
import type { TestServer } from './helpers/http-server';

const limits = { timeout: 1000, deadline: 2000, maxSize: 1000 };

describe('httpRequest', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function serve(listener: RequestListener): Promise<TestServer> {
    const server = await startHttpServer(listener);
    cleanups.push(() => server.close());
    return server;
  }

  function get(url: string, options: Partial<HttpRequest> = {}): Promise<HttpResponse> {
    return httpRequest({ ...limits, user: 'onvif', pass: 'secret', allowBasicAuth: true, ...options, url: new URL(url) });
  }

  async function snapshotCamera(options: ConstructorParameters<typeof FakeCamera>[0]): Promise<{ camera: FakeCamera; url: string }> {
    const camera = await new FakeCamera(options).start();
    cleanups.push(() => camera.stop());
    return { camera, url: `http://127.0.0.1:${camera.port}/snapshot.jpg?channel=1` };
  }

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  test('sends the body and headers and returns the response', async () => {
    const server = await serve((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        response.writeHead(202, { 'X-Type': String(request.headers['content-type']) });
        response.end(`${request.method} ${request.url} ${request.headers['content-length']} ${Buffer.concat(chunks)}`);
      });
    });
    const response = await get(server.url + '/a?b=c', { method: 'POST', body: 'hällo', headers: { 'Content-Type': 'text/x' } });
    expect(response.statusCode).toBe(202);
    expect(response.headers['x-type']).toBe('text/x');
    expect(response.body.toString()).toBe('POST /a?b=c 6 hällo');
  });

  describe('authentication', () => {
    test('reveals no credentials until the camera asks for them', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'none' });
      await get(url);
      expect(camera.requests.map((request) => request.authorization)).toEqual([undefined]);
    });

    test('answers a Digest challenge once and reuses it for later requests', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'digest' });
      for (let i = 0; i < 4; i++) {
        expect((await get(url)).statusCode).toBe(200);
      }
      expect(camera.requests.map((request) => request.status)).toEqual([401, 200, 200, 200, 200]);
      expect(camera.requests.some((request) => request.authorization?.startsWith('Basic'))).toBe(false);
    });

    test('authenticates concurrent requests', async () => {
      const { url } = await snapshotCamera({ snapshotAuth: 'digest' });
      const responses = await Promise.all(Array.from({ length: 8 }, () => get(url)));
      expect(responses.map((response) => response.statusCode)).toEqual(Array(8).fill(200));
    });

    test('uses Basic when that is all the camera offers', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'basic' });
      expect((await get(url)).statusCode).toBe(200);
      expect((await get(url)).statusCode).toBe(200);
      expect(camera.requests.map((request) => request.status)).toEqual([401, 200, 200]);
    });

    test('does not reveal the password over Basic unless allowed', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'basic' });
      expect((await get(url, { allowBasicAuth: false })).statusCode).toBe(401);
      expect(camera.requests.map((request) => request.authorization)).toEqual([undefined]);
    });

    test('does not reveal it either after a request for which that was allowed', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'basic' });
      await get(url);
      camera.requests.length = 0;
      expect((await get(url, { allowBasicAuth: false, pass: 'other' })).statusCode).toBe(401);
      expect(camera.requests.map((request) => request.authorization)).toEqual([undefined]);
    });

    test('keeps the client nonce of a session, from which some algorithms derive the key', async () => {
      const cnonces: Array<string | undefined> = [];
      const server = await serve((request, response) => {
        const { authorization } = request.headers;
        if (authorization) {
          cnonces.push(authorization.match(/cnonce="([^"]+)"/)?.[1]);
        }
        response.writeHead(authorization ? 200 : 401, { 'WWW-Authenticate': 'Digest realm="r", qop="auth", nonce="n", algorithm=MD5-sess' }).end();
      });
      await get(server.url);
      await get(server.url);
      expect(cnonces).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), cnonces[0]]);
    });

    test('stops after one attempt with wrong credentials, and accepts corrected ones', async () => {
      const { camera, url } = await snapshotCamera({ snapshotAuth: 'digest' });
      expect((await get(url, { pass: 'wrong' })).statusCode).toBe(401);
      expect(camera.requests).toHaveLength(2);
      expect((await get(url)).statusCode).toBe(200);
    });

    test('stops reusing nonces with a camera that accepts each only once', async () => {
      const seen = new Set<string>();
      const statuses: number[] = [];
      let nonce = 0;
      const server = await serve((request, response) => {
        const used = request.headers.authorization?.match(/nonce="(\d+)"/)?.[1];
        const accepted = used !== undefined && !seen.has(used);
        if (accepted) {
          seen.add(used);
          response.writeHead(200);
        } else {
          response.writeHead(401, { 'WWW-Authenticate': `Digest realm="r", qop="auth", nonce="${++nonce}"` });
        }
        statuses.push(accepted ? 200 : 401);
        response.end();
      });
      for (let i = 0; i < 4; i++) {
        expect((await get(server.url)).statusCode).toBe(200);
      }
      // After the one failed reuse every request starts without credentials.
      expect(statuses).toEqual([401, 200, 401, 200, 401, 200, 401, 200]);
      expect(nonce).toBe(4);
    });

    test('answers a challenge even when the rest of the response is lost', async () => {
      const server = await serve((request, response) => {
        if (request.headers.authorization) {
          response.end('image');
          return;
        }
        response.writeHead(401, { 'WWW-Authenticate': 'Digest realm="r", qop="auth", nonce="n"', 'Content-Length': 100 });
        response.write('partial');
        setTimeout(() => response.destroy(), 10);
      });
      await expect(get(server.url)).resolves.toMatchObject({ statusCode: 200 });
      await expect(get(server.url, { user: '' })).resolves.toMatchObject({ statusCode: 401 });
    });

    test('returns the 401 for a challenge it cannot answer instead of crashing', async () => {
      const server = await serve((_request, response) => {
        response.writeHead(401, { 'WWW-Authenticate': 'Digest realm="r", nonce="n", algorithm=FOO-1' });
        response.end();
      });
      await expect(get(server.url)).resolves.toMatchObject({ statusCode: 401 });
    });
  });

  describe('misbehaving cameras', () => {
    test('gives up on a camera that never answers', async () => {
      const server = await serve(() => undefined);
      await expect(get(server.url, { timeout: 50 })).rejects.toThrow('did not respond in time');
    });

    test('gives up on a camera that trickles data forever', async () => {
      const server = await serve((_request, response) => {
        const timer = setInterval(() => response.write('x'), 10);
        response.on('close', () => clearInterval(timer));
      });
      await expect(get(server.url, { timeout: 100, deadline: 150 })).rejects.toThrow('took too long');
    });

    test('limits the size of a response', async () => {
      const server = await serve((_request, response) => response.end(Buffer.alloc(5000)));
      await expect(get(server.url)).rejects.toThrow('exceeds 1000 bytes');
    });

    test('rejects a response that is cut short', async () => {
      const server = await serve((_request, response) => {
        response.writeHead(200, { 'Content-Length': 100 });
        response.write('partial');
        setTimeout(() => response.destroy(), 10);
      });
      await expect(get(server.url)).rejects.toThrow(/aborted/);
    });

    test('rejects unreachable cameras and unusable URLs', async () => {
      const server = await startHttpServer(() => undefined);
      await server.close();
      await expect(get(server.url)).rejects.toThrow('ECONNREFUSED');
      await expect(get('ftp://127.0.0.1/')).rejects.toThrow('Unsupported protocol');
    });

    test('tells whether the camera may have received a request that failed', async () => {
      const getError = (url: string): Promise<unknown> => get(url, { timeout: 50 }).then(() => null, (error: unknown) => error);
      const silent = await serve(() => undefined);
      const error = await getError(silent.url);
      expect(isOutcomeUnknown(error)).toBe(true);
      expect(isOutcomeUnknown(new Error('wrapped', { cause: error }))).toBe(true);

      const closed = await startHttpServer(() => undefined);
      await closed.close();
      expect(isOutcomeUnknown(await getError(closed.url))).toBe(false);
      expect(isOutcomeUnknown(new Error('400 Bad Request'))).toBe(false);
    });

    describe('that close an idle connection just as it is reused', () => {
      const connections: Socket[] = [];

      /** Answers one request per connection, then resets it on the next one. */
      async function start(maxConnections = Infinity): Promise<string> {
        connections.length = 0;
        const server = createServer((socket) => {
          connections.push(socket);
          let requests = 0;
          socket.on('error', () => undefined);
          socket.on('data', () => {
            if (++requests > 1 || connections.length > maxConnections) {
              socket.resetAndDestroy();
            } else {
              socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
            }
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise((resolve) => {
          connections.forEach((socket) => socket.destroy());
          server.close(() => resolve());
        }));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
        await get(url);
        await new Promise((resolve) => setImmediate(resolve));
        return url;
      }

      test('get a request again if repeating it makes no difference', async () => {
        await expect(get(await start())).resolves.toMatchObject({ statusCode: 200 });
        expect(connections).toHaveLength(2);
        await expect(get(await start(), { method: 'POST', body: 'x', isRepeatable: true })).resolves.toMatchObject({ statusCode: 200 });
        expect(connections).toHaveLength(2);
      });

      test('do not get any other request again, as they may have carried it out', async () => {
        const error: unknown = await get(await start(), { method: 'POST', body: 'x' }).catch((cause: unknown) => cause);
        expect(isOutcomeUnknown(error)).toBe(true);
        expect(connections).toHaveLength(1);
      });

      test('may have carried out a request that they do not answer the second time either', async () => {
        const error: unknown = await get(await start(1), { method: 'POST', body: 'x', isRepeatable: true }).catch((cause: unknown) => cause);
        expect(isOutcomeUnknown(error)).toBe(true);
        expect(connections).toHaveLength(2);
      });
    });
  });
});

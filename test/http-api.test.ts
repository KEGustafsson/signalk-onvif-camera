import { get as httpGet } from 'http';
import type { IncomingMessage } from 'http';

import { mockClock } from './helpers/clock';
import { FakeCamera, JPEG_FRAME } from './helpers/fake-camera';
import type { FakeCameraOptions } from './helpers/fake-camera';
import { PluginHarness, waitFor } from './helpers/plugin-harness';

const config = require('../lib/config/defaults') as { websocket: Record<string, number> };

const ADDRESS = '127.0.0.1';

describe('HTTP API', () => {
  let camera: FakeCamera;
  let harness: PluginHarness;
  const viewers: IncomingMessage[] = [];

  /** Starts the plugin with one camera, known from the Camera List. */
  async function setUp(cameraOptions: FakeCameraOptions = {}, options: Record<string, unknown> = {}): Promise<void> {
    camera = await new FakeCamera(cameraOptions).start();
    harness = await new PluginHarness().listen();
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }], ...options });
  }

  /** Opens an MJPEG stream without reading from it. */
  function openStream(query = ''): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      httpGet(`http://127.0.0.1:${harness.port}/plugins/signalk-onvif-camera/mjpeg?address=${ADDRESS}${query}`, (response) => {
        viewers.push(response);
        response.on('error', () => undefined);
        resolve(response);
      }).on('error', reject);
    });
  }

  /**
   * Switches the camera off, and waits until the plugin has noticed. Before that,
   * an image may still be on its way, which counts as a sign of life.
   */
  async function switchCameraOff(): Promise<void> {
    await camera.stop();
    let status;
    do {
      ({ status } = await harness.get('/snapshot', { address: ADDRESS }));
    } while (status === 200);
  }

  function countSnapshots(): number {
    return camera.requests.filter((request) => request.kind === 'snapshot' && request.status === 200).length;
  }

  afterEach(async () => {
    viewers.splice(0).forEach((viewer) => viewer.destroy());
    await harness.stop();
    await camera.stop();
  });

  describe.each(['/mjpeg', '/snapshot', '/api/streams', '/api/profiles'])('%s', (path) => {
    test('rejects unusable requests', async () => {
      await setUp();
      expect((await harness.get(path)).status).toBe(400);
      expect((await harness.get(path, { address: 'not an address' })).status).toBe(400);
      expect((await harness.get(path, { address: '10.0.0.1' })).status).toBe(404);
    });

    test('is unavailable while the plugin is stopped', async () => {
      await setUp();
      harness.plugin.stop();
      expect((await harness.get(path, { address: ADDRESS })).status).toBe(503);
    });

    test('reports a camera that cannot be connected', async () => {
      await setUp({}, { password: 'wrong' });
      const response = await harness.get(path, { address: ADDRESS });
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('Sender not authorized');
    });
  });

  describe('/snapshot', () => {
    test('connects to the camera on demand and returns its image', async () => {
      await setUp();
      const response = await harness.get('/snapshot', { address: ADDRESS });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/jpeg');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-captured-at')).toMatch(/^\d{13}$/);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(JPEG_FRAME);
    });

    test('accepts a profile, and rejects one that does not exist', async () => {
      await setUp();
      expect((await harness.get('/snapshot', { address: ADDRESS, profile: 'sub' })).status).toBe(200);
      expect((await harness.get('/snapshot', { address: ADDRESS, index: '1' })).status).toBe(200);
      const response = await harness.get('/snapshot', { address: ADDRESS, profile: 'nope' });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('Profile not found: nope');
    });

    test('reports camera errors', async () => {
      await setUp({ onSnapshot: (_request, response) => response.writeHead(503).end() });
      const response = await harness.get('/snapshot', { address: ADDRESS });
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Failed to fetch snapshot: 503 Service Unavailable');
    });

    test('serves simultaneous requests with one image', async () => {
      await setUp();
      const responses = await Promise.all(Array.from({ length: 6 }, () => harness.get('/snapshot', { address: ADDRESS })));
      expect(responses.map((response) => response.status)).toEqual(Array(6).fill(200));
      expect(countSnapshots()).toBe(1);
      expect(camera.actions.filter((action) => action === 'GetProfiles')).toHaveLength(1);
    });

    test('does not hammer a camera that rejects the credentials', async () => {
      await setUp({}, { password: 'wrong' });
      for (let i = 0; i < 5; i++) {
        await harness.get('/snapshot', { address: ADDRESS });
      }
      expect(camera.requests.filter((request) => request.action === 'GetDeviceInformation')).toHaveLength(1);
    });
  });

  test('/api/streams lists the stream addresses of every profile', async () => {
    await setUp();
    await expect((await harness.get('/api/streams', { address: ADDRESS })).json()).resolves.toMatchObject({
      streams: [
        { token: 'main', name: 'Main', rtsp: 'rtsp://127.0.0.1:554/main' },
        { token: 'sub', name: 'Sub' }
      ]
    });
  });

  test('/api/profiles lists the profiles and the selected one', async () => {
    await setUp();
    await expect((await harness.get('/api/profiles', { address: ADDRESS })).json()).resolves.toEqual({
      profiles: [
        { token: 'main', name: 'Main', resolution: { width: 1920, height: 1080 }, framerate: 25, encoding: 'H264' },
        { token: 'sub', name: 'Sub', resolution: null, framerate: null, encoding: null }
      ],
      current: 'main'
    });
  });

  describe('/mjpeg', () => {
    test('ends when the viewer has lost access, which Signal K checks only at the start', async () => {
      const interval = jest.replaceProperty(config, 'websocket', { ...config.websocket, pingInterval: 60 });
      await setUp();
      const access = { isValid: true };
      harness.app.securityStrategy = {
        authorizeWS: ({ query }: { query: Record<string, string> }) => {
          if (query.address !== ADDRESS || !access.isValid) {
            throw new Error('Expired access token');
          }
        }
      };
      const viewer = (await openStream()).resume();
      const ended = new Promise((resolve) => viewer.once('end', resolve));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(viewer.readableEnded).toBe(false);
      access.isValid = false;
      await ended;
      interval.restore();
    });

    test('streams images, each ended by its boundary right away', async () => {
      await setUp();
      const viewer = await openStream();
      expect(viewer.headers['content-type']).toBe('multipart/x-mixed-replace; boundary=mjpegboundary');
      let data = Buffer.alloc(0);
      viewer.on('data', (chunk: Buffer) => { data = Buffer.concat([data, chunk]); });
      const frame = [
        `Content-Type: image/jpeg\r\nContent-Length: ${JPEG_FRAME.length}\r\nX-Captured-At: <time>\r\n\r\n`,
        JPEG_FRAME.toString('latin1'),
        '\r\n--mjpegboundary\r\n'
      ].join('');
      const received = (): string => data.toString('latin1').replace(/(X-Captured-At: )\d{13}/g, '$1<time>');
      const expected = `--mjpegboundary\r\n${frame}${frame}`;
      await waitFor(() => received().length >= expected.length);
      expect(received().slice(0, expected.length)).toBe(expected);
    });

    test('goes on when a camera comes back, even if it had been forgotten', async () => {
      await setUp({}, { cameras: [] });
      const devices = [{ urn: 'a', name: 'Found', xaddrs: [camera.xaddr] }];
      const search = async (): Promise<void> => {
        await (await harness.connectClient()).request('startDiscovery');
      };
      harness.discover(devices);
      await search();
      const viewer = await openStream();
      let size = 0;
      viewer.on('data', (chunk: Buffer) => { size += chunk.length; });
      await waitFor(() => size > 0);

      await switchCameraOff();
      const restoreClock = mockClock((real) => real + 3600000);
      harness.discover([]);
      await search();
      await search();
      await search();
      expect((await harness.get('/snapshot', { address: ADDRESS })).status).toBe(404);
      await camera.start(camera.port);
      harness.discover(devices);
      await search();
      const before = size;
      await waitFor(() => size > before);
      restoreClock();
    });

    test('ends when another camera has got the address', async () => {
      await setUp({}, { cameras: [] });
      const search = async (): Promise<void> => {
        await (await harness.connectClient()).request('startDiscovery');
      };
      harness.discover([{ urn: 'bow', xaddrs: [camera.xaddr] }]);
      await search();
      const viewer = await openStream();
      viewer.resume();
      const ended = new Promise((resolve) => viewer.on('end', resolve));
      await switchCameraOff();
      const restoreClock = mockClock((real) => real + 3600000);
      harness.discover([]);
      await search();
      await search();
      await search();
      await camera.start(camera.port);
      harness.discover([{ urn: 'stern', xaddrs: [camera.xaddr] }]);
      await search();
      await ended;
      restoreClock();
    });

    test('polls the camera at the same rate for any number of viewers', async () => {
      await setUp();
      (await Promise.all(Array.from({ length: 5 }, () => openStream()))).forEach((viewer) => viewer.resume());
      const before = countSnapshots();
      await new Promise((resolve) => setTimeout(resolve, 500));
      // 5 images are due in 500 ms. Five viewers polling separately would make it 25.
      expect(countSnapshots() - before).toBeLessThanOrEqual(8);
    });

    test('does not queue images for a viewer that cannot keep up', async () => {
      const image = Buffer.concat([JPEG_FRAME, Buffer.alloc(4 * 1024 * 1024)]);
      await setUp({ onSnapshot: (_request, response) => response.writeHead(200).end(image) }, { snapshotInterval: 50 });
      (await openStream()).pause();
      await waitFor(() => countSnapshots() > 0);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(countSnapshots()).toBeLessThanOrEqual(3);
    });

    test('stops polling when the viewer leaves', async () => {
      await setUp({}, { snapshotInterval: 50 });
      const viewer = await openStream();
      viewer.resume();
      await waitFor(() => countSnapshots() > 1);
      viewer.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const after = countSnapshots();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(countSnapshots()).toBe(after);
    });

    test('ends streams when the plugin stops', async () => {
      await setUp();
      const viewer = await openStream();
      const ended = new Promise((resolve) => viewer.on('end', resolve));
      viewer.resume();
      harness.plugin.stop();
      await ended;
    });

    test('limits the number of streams, and frees them again', async () => {
      await setUp();
      const streams = await Promise.all(Array.from({ length: 10 }, () => openStream()));
      expect(streams.map((stream) => stream.statusCode)).toEqual(Array(10).fill(200));
      expect((await harness.get('/mjpeg', { address: ADDRESS })).status).toBe(503);
      streams[0].destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await openStream()).statusCode).toBe(200);
    });

    test('never exceeds the limit, even while the camera is still being connected', async () => {
      await setUp();
      const responses = await Promise.all(Array.from({ length: 13 }, () => openStream()));
      expect(responses.map((response) => response.statusCode).sort()).toEqual([...Array(10).fill(200), 503, 503, 503]);
    });

    test('forgets a viewer that leaves while the camera is still being connected', async () => {
      await setUp({}, { snapshotInterval: 50 });
      camera.latency.GetProfiles = 100;
      const abandoned = new AbortController();
      const request = harness.get('/mjpeg', { address: ADDRESS }, { signal: abandoned.signal });
      await waitFor(() => camera.actions.includes('GetDeviceInformation'));
      abandoned.abort();
      await expect(request).rejects.toThrow();
      await waitFor(() => camera.actions.includes('GetSnapshotUri'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(countSnapshots()).toBe(0);
    });

    test('rejects a profile that does not exist', async () => {
      await setUp();
      expect((await harness.get('/mjpeg', { address: ADDRESS, profile: 'nope' })).status).toBe(404);
    });
  });
});

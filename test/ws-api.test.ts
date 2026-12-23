import { PtzOperators } from '../lib/ptz-operators';
import { FakeCamera, JPEG_FRAME } from './helpers/fake-camera';
import type { FakeCameraOptions } from './helpers/fake-camera';
import { PluginHarness, waitFor } from './helpers/plugin-harness';
import type { WsClient } from './helpers/ws-client';

const ADDRESS = '127.0.0.1';

describe('WebSocket API', () => {
  let camera: FakeCamera;
  let harness: PluginHarness;
  let client: WsClient;

  async function setUp(cameraOptions: FakeCameraOptions = {}, options: Record<string, unknown> = {}): Promise<void> {
    camera = await new FakeCamera(cameraOptions).start();
    harness = await new PluginHarness().listen();
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}`, name: 'Bow' }], ...options });
    client = await harness.connectClient();
  }

  afterEach(async () => {
    await harness.stop();
    await camera.stop();
  });

  describe('messages', () => {
    test.each(['{bad-json}', '5', 'null'])('rejects %s', async (data) => {
      await setUp();
      await expect(client.exchange(data)).resolves.toEqual({ error: 'Invalid JSON format' });
    });

    test.each([['nonExistent', 'nonExistent'], ['constructor', 'constructor'], [undefined, 'undefined']])('rejects the method %p', async (method, name) => {
      await setUp();
      await expect(client.exchange(JSON.stringify({ method }))).resolves.toEqual({ error: `Unknown method: ${name}` });
    });

    test('answers pings', async () => {
      await setUp();
      await expect(client.request('ping')).resolves.toEqual({ id: 'ping', result: 'pong' });
    });

    test('returns the request ID, whether sent with the message or as a parameter', async () => {
      await setUp();
      await expect(client.request('ping', {}, { requestId: 'a' })).resolves.toMatchObject({ requestId: 'a' });
      await expect(client.request('getProfiles', { address: '10.0.0.1', requestId: 'b' })).resolves.toMatchObject({ requestId: 'b' });
    });
  });

  describe.each([
    'connect', 'fetchSnapshot', 'getProfiles', 'changeProfile', 'getStreams', 'getDeviceInfo', 'ptzMove', 'ptzStop', 'ptzHome'
  ])('%s', (method) => {
    test('rejects missing, malformed and unknown addresses', async () => {
      await setUp();
      await expect(client.request(method)).resolves.toEqual({ id: method, error: 'Device address is required' });
      await expect(client.request(method, { address: '999.1.1.1' })).resolves.toEqual({ id: method, error: 'Invalid device address format' });
      await expect(client.request(method, { address: '10.0.0.1' })).resolves.toEqual({ id: method, error: 'The specified device is not found: 10.0.0.1' });
    });
  });

  describe('startDiscovery', () => {
    test('lists configured and discovered cameras', async () => {
      await setUp();
      harness.discover([{ xaddrs: ['http://10.0.0.40/onvif/device_service'], name: 'Stern Cam' }, { xaddrs: [] }]);
      await expect(client.request('startDiscovery')).resolves.toEqual({
        id: 'startDiscovery',
        result: {
          '127.0.0.1': { address: '127.0.0.1', name: 'Bow' },
          '10.0.0.40': { address: '10.0.0.40', name: 'Stern Cam' }
        }
      });
    });

    test('is not needed to list the cameras that are known already', async () => {
      await setUp();
      await expect(client.request('getCameras')).resolves.toEqual({ id: 'getCameras', result: { '127.0.0.1': { address: '127.0.0.1', name: 'Bow' } } });
      expect(harness.probe).not.toHaveBeenCalled();
    });

    test('reports a failed search', async () => {
      await setUp();
      harness.probe.mockRejectedValue(new Error('No network'));
      await expect(client.request('startDiscovery')).resolves.toEqual({ id: 'startDiscovery', error: 'No network' });
    });
  });

  describe('connect', () => {
    test('returns what a client needs to show the camera', async () => {
      await setUp();
      await expect(client.request('connect', { address: ADDRESS })).resolves.toEqual({
        id: 'connect',
        result: {
          address: ADDRESS,
          Manufacturer: 'Fake',
          Model: 'Camera',
          hasPtz: true,
          canControl: true,
          snapshotInterval: 100,
          streams: { udp: expect.any(String), http: expect.any(String), rtsp: 'rtsp://127.0.0.1:554/main' },
          mjpegUrl: '/plugins/signalk-onvif-camera/mjpeg?address=127.0.0.1',
          snapshotUrl: '/plugins/signalk-onvif-camera/snapshot?address=127.0.0.1'
        }
      });
    });

    test('uses the credentials of the Camera List entry', async () => {
      await setUp({ user: 'bow', pass: 'pw' }, {
        cameras: [{ address: ADDRESS, userName: 'bow', password: 'pw' }]
      });
      harness.discover([{ xaddrs: [camera.xaddr] }]);
      await client.request('startDiscovery');
      await expect(client.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
    });

    test('uses and remembers credentials sent by the client', async () => {
      await setUp({ user: 'guest', pass: 'pw' });
      await expect(client.request('connect', { address: ADDRESS })).resolves.toHaveProperty('error');
      await expect(client.request('connect', { address: ADDRESS, user: 'guest', pass: 'pw' })).resolves.toHaveProperty('result');
      await expect(client.request('connect', { address: ADDRESS })).resolves.toHaveProperty('result');
    });

    test('takes a password on its own as one for the configured user', async () => {
      await setUp({ pass: 'new' });
      await expect(client.request('connect', { address: ADDRESS, pass: 'new' })).resolves.toHaveProperty('result');
    });

    test('does not disturb other viewers when it fails', async () => {
      await setUp();
      await client.request('connect', { address: ADDRESS });
      const other = await harness.connectClient();
      await expect(other.request('connect', { address: ADDRESS, user: 'x', pass: 'y' })).resolves.toHaveProperty('error');
      await expect(client.request('fetchSnapshot', { address: ADDRESS })).resolves.toHaveProperty('result');
    });
  });

  test('fetchSnapshot returns the image as a data URL', async () => {
    await setUp();
    const result = `data:image/jpeg;base64,${JPEG_FRAME.toString('base64')}`;
    await expect(client.request('fetchSnapshot', { address: ADDRESS, requestId: '1' })).resolves.toEqual({ id: 'fetchSnapshot', requestId: '1', result });
    await expect(client.request('fetchSnapshot', { address: ADDRESS, profile: 'nope' })).resolves.toHaveProperty('error', 'Profile not found: nope');
  });

  test('tells when an image was taken, in a time that clients can ask for', async () => {
    await setUp();
    const before = (await client.request('getTime')).result as number;
    const { result } = await client.request('fetchSnapshot', { address: ADDRESS, withTime: true });
    const after = (await client.request('getTime')).result as number;
    expect(result).toEqual({ image: expect.stringMatching(/^data:image\/jpeg;base64,/), capturedAt: expect.any(Number) });
    const { capturedAt } = result as { capturedAt: number };
    expect(capturedAt).toBeGreaterThanOrEqual(before);
    expect(capturedAt).toBeLessThanOrEqual(after);
  });

  test('loads the images of several cameras at the same time', async () => {
    const waiting: Array<() => void> = [];
    await setUp({ onSnapshot: (_request, response) => waiting.push(() => response.writeHead(200).end(JPEG_FRAME)) });
    const second = await new FakeCamera().start();
    harness.discover([{ xaddrs: [camera.xaddr] }, { xaddrs: [second.xaddr] }]);
    await client.request('startDiscovery');
    const slow = client.request('fetchSnapshot', { address: ADDRESS }, { requestId: 'slow' });
    const addresses = Object.keys((await client.request('getCameras')).result as object);
    const other = addresses.find((address) => address !== ADDRESS);
    await waitFor(() => waiting.length === 1);
    client.send(JSON.stringify({ method: 'fetchSnapshot', params: { address: other }, requestId: 'quick' }));
    await expect(slow).resolves.toMatchObject({ requestId: 'quick', result: expect.any(String) });
    waiting[0]();
    await second.stop();
  });

  test('does not queue images for a client that does not read them', async () => {
    const image = Buffer.concat([JPEG_FRAME, Buffer.alloc(8 * 1024 * 1024)]);
    await setUp({ onSnapshot: (_request, response) => response.writeHead(200).end(image) });
    await client.request('fetchSnapshot', { address: ADDRESS });
    client.pause();
    for (let i = 0; i < 100; i++) {
      client.send(JSON.stringify({ method: 'fetchSnapshot', params: { address: ADDRESS }, requestId: String(i) }));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const replies: Record<string, unknown>[] = [];
    client.onMessage((message) => replies.push(message));
    client.resume();
    await waitFor(() => replies.length === 100);
    expect(replies.filter((reply) => reply.result).length).toBeLessThanOrEqual(2);
    expect(replies.find((reply) => reply.error)).toHaveProperty('error', 'The previous image has not been received yet');
  });

  test('changes the profile, which reconnecting preserves', async () => {
    await setUp();
    await expect(client.request('getStreams', { address: ADDRESS })).resolves.toHaveProperty('error', 'No profile selected');
    await client.request('connect', { address: ADDRESS });
    await expect(client.request('changeProfile', { address: ADDRESS })).resolves.toHaveProperty('error', 'Profile token or index is required');
    await expect(client.request('changeProfile', { address: ADDRESS, token: 'nope' })).resolves.toHaveProperty('error', 'Profile not found: nope');
    await expect(client.request('changeProfile', { address: ADDRESS, index: 1 })).resolves.toHaveProperty('result.token', 'sub');
    await client.request('connect', { address: ADDRESS });
    await expect(client.request('getProfiles', { address: ADDRESS })).resolves.toMatchObject({
      result: { current: 'sub', profiles: [{ token: 'main', encoding: 'H264' }, { token: 'sub', encoding: null }] }
    });
    await expect(client.request('getStreams', { address: ADDRESS })).resolves.toHaveProperty('result.profile', 'Sub');
    await expect(client.request('getDeviceInfo', { address: ADDRESS })).resolves.toMatchObject({
      result: { hasPtz: true, hasEvents: false, profileCount: 2, currentProfile: { token: 'sub' } }
    });
  });

  describe('PTZ', () => {
    test('moves, stops and homes the camera', async () => {
      await setUp();
      await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout: 5 })).resolves.toEqual({ id: 'ptzMove', result: true });
      await expect(client.request('ptzStop', { address: ADDRESS })).resolves.toEqual({ id: 'ptzStop', result: true });
      await expect(client.request('ptzHome', { address: ADDRESS })).resolves.toEqual({ id: 'ptzHome', result: true });
      expect(camera.actions.slice(-3)).toEqual(['ContinuousMove', 'Stop', 'GotoHomePosition']);
    });

    test('tells which commands were carried out when a later one replaces them', async () => {
      await setUp();
      await client.request('connect', { address: ADDRESS });
      const release = camera.hold('ContinuousMove');
      const other = await harness.connectClient();
      const first = client.request('ptzMove', { address: ADDRESS, speed: { x: 1 } });
      await waitFor(() => camera.pendingActions.has('ContinuousMove'));
      const put = harness.put('home', ADDRESS);
      const homing = client.request('ptzHome', { address: ADDRESS });
      await expect(put).resolves.toEqual({ state: 'COMPLETED', statusCode: 409, message: 'Replaced by a later command' });
      const stopping = other.request('ptzStop', { address: ADDRESS });
      await expect(homing).resolves.toEqual({ id: 'ptzHome', result: false });
      release();
      await expect(first).resolves.toMatchObject({ result: true });
      await expect(stopping).resolves.toMatchObject({ result: true });
      expect(camera.actions).not.toContain('GotoHomePosition');
    });

    test('counts a fractional timeout like the camera, in whole seconds', async () => {
      const run = jest.spyOn(PtzOperators.prototype, 'run');
      await setUp();
      await client.request('ptzMove', { address: ADDRESS, speed: { x: 1 }, timeout: 1.1 });
      expect(run).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ duration: 2000 }), expect.anything());
      expect(camera.requests.find((request) => request.action === 'ContinuousMove')?.body).toContain('PT2S');
      run.mockRestore();
    });

    test('never moves after a stop, even while still connecting', async () => {
      await setUp();
      client.send(JSON.stringify({ method: 'ptzMove', params: { address: ADDRESS, speed: { x: 1 }, timeout: 30 } }));
      client.send(JSON.stringify({ method: 'ptzStop', params: { address: ADDRESS } }));
      await waitFor(() => camera.actions.includes('Stop'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(camera.actions.pop()).toBe('Stop');
    });

    test('keeps commands in order while another client connects', async () => {
      await setUp();
      await client.request('connect', { address: ADDRESS });
      camera.latency.ContinuousMove = 100;
      client.send(JSON.stringify({ method: 'ptzMove', params: { address: ADDRESS, speed: { x: 1 }, timeout: 30 } }));
      await (await harness.connectClient()).request('connect', { address: ADDRESS });
      await client.request('ptzStop', { address: ADDRESS });
      expect(camera.actions.filter((action) => /Move|Stop/.test(action))).toEqual(['ContinuousMove', 'Stop']);
    });

    test('ends zooming when only panning continues', async () => {
      await setUp();
      const move = (speed: Record<string, number>): Promise<unknown> => client.request('ptzMove', { address: ADDRESS, speed });
      await move({ x: -1 });
      await move({ x: -1, z: 1 });
      await move({ x: -1 });
      await move({ x: -1 });
      const zooms = camera.requests.filter((request) => request.action === 'ContinuousMove').map((request) => request.body.match(/<tt:Zoom x="(.*?)"/)?.[1]);
      expect(zooms).toEqual([undefined, '1', '0', undefined]);
    });

    test('rejects invalid speeds and cameras without PTZ', async () => {
      await setUp({ ptz: false });
      await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 2 } })).resolves.toHaveProperty('error', 'Speed X must be between -1 and 1');
      await expect(client.request('ptzMove', { address: ADDRESS, speed: { x: 1 } })).resolves.toHaveProperty('error', 'The specified device does not support PTZ.');
      await expect(client.request('ptzHome', { address: ADDRESS })).resolves.toHaveProperty('error', 'The specified device does not support PTZ.');
    });
  });
});

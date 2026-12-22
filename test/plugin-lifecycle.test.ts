/**
 * Tests for what the plugin does by itself: searching for cameras, publishing
 * them to Signal K and reporting its status.
 */

import { FakeCamera } from './helpers/fake-camera';
import { PluginHarness, waitFor } from './helpers/plugin-harness';

const ADDRESS = '127.0.0.1';

describe('plugin lifecycle', () => {
  let camera: FakeCamera;
  let harness: PluginHarness;

  function lastStatus(): unknown {
    return harness.app.setPluginStatus.mock.calls.pop()?.[0];
  }

  beforeEach(async () => {
    camera = await new FakeCamera().start();
    harness = await new PluginHarness().listen();
  });

  afterEach(async () => {
    jest.useRealTimers();
    await harness.stop();
    await camera.stop();
  });

  test('starts without a configuration', () => {
    harness.plugin.start(undefined as never);
    expect(lastStatus()).toBe('No cameras found yet');
  });

  test('reports the number of cameras', async () => {
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }] });
    expect(lastStatus()).toBe('1 camera available, 0 connected');
    harness.discover([{ xaddrs: ['http://10.0.0.40/onvif/device_service'], name: 'Other' }]);
    const client = await harness.connectClient();
    await client.request('startDiscovery');
    await client.request('connect', { address: ADDRESS });
    expect(lastStatus()).toBe('2 cameras available, 1 connected');
  });

  test('publishes discovered cameras, and connects to those in the Camera List', async () => {
    harness.discover([{ xaddrs: ['http://10.0.0.40/onvif/device_service'], name: 'Other' }]);
    harness.start({
      enableSignalKIntegration: true,
      discoverOnStart: true,
      startupDiscoveryDelay: 0,
      cameras: [{ address: `${ADDRESS}:${camera.port}`, nickname: 'Bow' }]
    });
    await waitFor(() => 'sensors.camera.bow' in harness.published);
    expect(harness.published).toEqual({
      'sensors.camera.10_0_0_40': { address: '10.0.0.40', discovered: true, connected: false },
      'sensors.camera.bow': {
        manufacturer: 'Fake',
        model: 'Camera',
        address: ADDRESS,
        connected: true,
        snapshot: '/plugins/signalk-onvif-camera/snapshot?address=127.0.0.1',
        mjpeg: '/plugins/signalk-onvif-camera/mjpeg?address=127.0.0.1'
      }
    });
  });

  test('reports a camera that is gone, and connects to it again when it is back', async () => {
    let skipped = 0;
    const original = performance.now.bind(performance);
    const time = jest.spyOn(performance, 'now').mockImplementation(() => original() + skipped);
    try {
      harness.start({ enableSignalKIntegration: true, cameras: [{ address: `${ADDRESS}:${camera.port}`, nickname: 'Bow' }] });
      expect((await harness.get('/snapshot', { address: ADDRESS })).status).toBe(200);
      await camera.stop();
      // Until then, the last image is still current.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await harness.get('/snapshot', { address: ADDRESS });
      skipped += 20000;
      await harness.get('/snapshot', { address: ADDRESS });
      await waitFor(() => harness.published['sensors.camera.bow']?.connected === false);
      expect(lastStatus()).toBe('1 camera available, 0 connected');

      await camera.start(camera.port);
      skipped += 20000;
      expect((await harness.get('/snapshot', { address: ADDRESS })).status).toBe(200);
      expect(harness.published['sensors.camera.bow']).toMatchObject({ connected: true });
    } finally {
      time.mockRestore();
    }
  });

  test('publishes nothing unless that is enabled', async () => {
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }] });
    await (await harness.connectClient()).request('connect', { address: ADDRESS });
    expect(harness.app.handleMessage).not.toHaveBeenCalled();
  });

  test('searches at start and at the configured interval, but not too often', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    harness.start({ discoverOnStart: true, startupDiscoveryDelay: 2, autoDiscoveryInterval: 1 });
    await jest.advanceTimersByTimeAsync(1999);
    expect(harness.probe).toHaveBeenCalledTimes(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(harness.probe).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(28000);
    expect(harness.probe).toHaveBeenCalledTimes(4); // Every 10 seconds at most.
    harness.plugin.stop();
    await jest.advanceTimersByTimeAsync(60000);
    expect(harness.probe).toHaveBeenCalledTimes(4);
  });

  test('counts a search only once, however many clients have asked for it', async () => {
    let found: unknown[] = [{ urn: 'a', name: 'Found', xaddrs: ['http://10.0.0.40/onvif'], scopes: [] }];
    harness.probe.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(found), 50)));
    harness.start();
    const clients = await Promise.all([1, 2, 3].map(() => harness.connectClient()));
    const search = (): Promise<unknown[]> => Promise.all(clients.map((client) => client.request('startDiscovery')));
    await search();
    expect(harness.probe).toHaveBeenCalledTimes(1);
    found = [];
    // A single lost reply does not remove the camera.
    await expect(search()).resolves.toMatchObject([1, 2, 3].map(() => ({ result: { '10.0.0.40': { name: 'Found' } } })));
  });

  test('does not move a camera anymore once it is stopped', async () => {
    camera.latency.GetSystemDateAndTime = 100;
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }] });
    const result = harness.put('move', { address: ADDRESS, speed: { x: 1 }, timeout: 300 });
    await waitFor(() => camera.pendingActions.size > 0);
    harness.plugin.stop();
    await expect(result).resolves.toMatchObject({ statusCode: 503 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(camera.actions).not.toContain('ContinuousMove');
  });

  test('keeps going when a search fails', async () => {
    harness.probe.mockRejectedValue(new Error('No network'));
    harness.start({ discoverOnStart: true, startupDiscoveryDelay: 0 });
    await waitFor(() => harness.app.debug.mock.calls.some((call) => call.join(' ') === 'Discovery failed: No network'));
  });

  test('discards the result of a search that outlives the plugin run', async () => {
    let finish: (devices: unknown[]) => void = () => undefined;
    harness.probe.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    harness.start({ discoverOnStart: true, startupDiscoveryDelay: 0, enableSignalKIntegration: true });
    await waitFor(() => harness.probe.mock.calls.length > 0);
    harness.start();
    finish([{ urn: 'a', name: 'Late', xaddrs: ['http://10.0.0.40/onvif'], scopes: [] }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.published).toEqual({});
    expect(lastStatus()).toBe('No cameras found yet');
  });
});

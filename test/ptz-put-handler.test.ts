/**
 * Tests for the Signal K PUT-based PTZ API on sensors.camera.ptz.{move,stop,home}.
 */

import { FakeCamera } from './helpers/fake-camera';
import type { FakeCameraOptions } from './helpers/fake-camera';
import { PluginHarness } from './helpers/plugin-harness';

const ADDRESS = '127.0.0.1';
const OK = { state: 'COMPLETED', statusCode: 200 };

describe('PTZ PUT API', () => {
  let camera: FakeCamera;
  let harness: PluginHarness;

  async function setUp(cameraOptions: FakeCameraOptions = {}, options: Record<string, unknown> = {}): Promise<void> {
    camera = await new FakeCamera(cameraOptions).start();
    harness = await new PluginHarness().listen();
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }], ...options });
  }

  function bodyOf(action: string): string {
    return camera.requests.find((request) => request.action === action)?.body ?? '';
  }

  afterEach(async () => {
    await harness.stop();
    await camera.stop();
  });

  test('registers its handlers on every start, as Signal K removes them on stop', async () => {
    await setUp();
    harness.plugin.stop();
    harness.start();
    expect(harness.app.registerPutHandler.mock.calls.map((call) => call.slice(0, 2))).toEqual(Array(2).fill([
      ['vessels.self', 'sensors.camera.ptz.move'],
      ['vessels.self', 'sensors.camera.ptz.stop'],
      ['vessels.self', 'sensors.camera.ptz.home'],
      ['vessels.self', 'sensors.camera.ptz.preset']
    ]).flat());
  });

  test('connects on demand, once, and carries out commands', async () => {
    await setUp();
    await expect(harness.put('move', { address: ADDRESS, speed: { x: 0.5, y: -0.25 }, timeout: 2 })).resolves.toEqual(OK);
    await expect(harness.put('stop', { address: ADDRESS })).resolves.toEqual(OK);
    await expect(harness.put('home', ADDRESS)).resolves.toEqual(OK);
    expect(bodyOf('ContinuousMove')).toContain('<tt:PanTilt x="0.5" y="-0.25">');
    expect(bodyOf('ContinuousMove')).toContain('PT2S');
    expect(bodyOf('GotoHomePosition')).not.toContain('Speed');
    expect(camera.actions.filter((action) => action === 'GetProfiles')).toHaveLength(1);
  });

  test('accepts the address as it is written in the Camera List', async () => {
    await setUp();
    await expect(harness.put('stop', `${ADDRESS}:${camera.port}`)).resolves.toEqual(OK);
  });

  test('goes to a saved position by name or token', async () => {
    await setUp();
    await expect(harness.put('preset', { address: ADDRESS, preset: 'dock' })).resolves.toEqual(OK);
    await expect(harness.put('preset', { address: ADDRESS, preset: '1' })).resolves.toEqual(OK);
    expect(bodyOf('GotoPreset')).toContain('<tptz:PresetToken>1</tptz:PresetToken>');
    await expect(harness.put('preset', { address: ADDRESS, preset: 'nowhere' })).resolves.toMatchObject({ statusCode: 404 });
    await expect(harness.put('preset', { address: ADDRESS })).resolves.toMatchObject({ statusCode: 400 });
  });

  test('passes the requested speed for going home', async () => {
    await setUp();
    await expect(harness.put('home', { address: ADDRESS, speed: 0.5 })).resolves.toEqual(OK);
    expect(bodyOf('GotoHomePosition')).toContain('<tt:PanTilt x="0.5" y="0.5"/>');
  });

  test.each([
    ['move', { address: 'not valid' }],
    ['move', { address: ADDRESS, speed: { x: 5 } }],
    ['move', { address: ADDRESS, timeout: 0 }],
    ['stop', {}],
    ['stop', null],
    ['home', {}],
    ['home', { address: ADDRESS, speed: 1.1 }],
    ['home', { address: ADDRESS, speed: -0.1 }],
    ['home', { address: ADDRESS, speed: 'fast' }]
  ] as const)('answers %s %j with 400', async (command, value) => {
    await setUp();
    await expect(harness.put(command, value)).resolves.toMatchObject({ state: 'COMPLETED', statusCode: 400 });
    expect(camera.requests).toHaveLength(0);
  });

  test('answers 404 for an unknown camera, and 503 while the plugin is stopped', async () => {
    await setUp();
    await expect(harness.put('stop', '10.0.0.1')).resolves.toMatchObject({ statusCode: 404 });
    harness.plugin.stop();
    await expect(harness.put('stop', ADDRESS)).resolves.toMatchObject({ statusCode: 503 });
  });

  test('answers 405 for a camera without PTZ', async () => {
    await setUp({ ptz: false });
    await expect(harness.put('move', { address: ADDRESS })).resolves.toMatchObject({ statusCode: 405 });
    await expect(harness.put('preset', { address: ADDRESS, preset: 'dock' })).resolves.toMatchObject({ statusCode: 405 });
  });

  test('does not make a stop wait for outdated moves', async () => {
    await setUp();
    await harness.put('stop', ADDRESS);
    camera.latency.ContinuousMove = 50;
    const moves = Array.from({ length: 20 }, (_value, index) => harness.put('move', { address: ADDRESS, speed: { x: index / 20 } }));
    await expect(harness.put('stop', ADDRESS)).resolves.toEqual(OK);
    const carriedOut = camera.actions.filter((action) => action === 'ContinuousMove').length;
    expect(carriedOut).toBeLessThanOrEqual(1);
    const statuses = (await Promise.all(moves)).map(({ statusCode }) => statusCode);
    expect(statuses).toEqual([...Array(carriedOut).fill(200), ...Array(20 - carriedOut).fill(409)]);
    expect(camera.actions.pop()).toBe('Stop');
  });

  test('answers 502 when the camera cannot be connected or refuses the command', async () => {
    await setUp();
    camera.rejectedActions.add('Stop');
    await expect(harness.put('stop', ADDRESS)).resolves.toMatchObject({ statusCode: 502, message: '400 Bad Request - Action failed' });
    harness.start({ cameras: [{ address: `${ADDRESS}:${camera.port}` }], password: 'wrong' });
    await expect(harness.put('stop', ADDRESS)).resolves.toMatchObject({ statusCode: 502, message: expect.stringContaining('Failed to connect') });
  });
});

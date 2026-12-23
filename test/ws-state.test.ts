/**
 * Tests for what the webapp builds on: the state of all cameras, setting them up
 * and saved positions.
 */

import { FakeCamera } from './helpers/fake-camera';
import type { FakeCameraOptions } from './helpers/fake-camera';
import { startHttpServer } from './helpers/http-server';
import { PluginHarness, waitFor } from './helpers/plugin-harness';
import type { WsClient } from './helpers/ws-client';
import type { JsonRecord } from './test-types';

interface State {
  cameras: Array<JsonRecord & { address: string; name: string; status: string }>;
  environmentMode: string | null;
  canControl: boolean;
  canConfigure: boolean;
}

const ADDRESS = '127.0.0.1';

describe('webapp state and setup', () => {
  let camera: FakeCamera;
  let harness: PluginHarness;
  let client: WsClient;
  let saved: JsonRecord[];
  let states: State[];

  async function setUp(options: JsonRecord | null = null, cameraOptions: FakeCameraOptions = {}, app: JsonRecord = {}): Promise<void> {
    camera = await new FakeCamera(cameraOptions).start();
    saved = [];
    harness = await new PluginHarness({
      savePluginOptions: (configuration: JsonRecord, callback: () => void) => {
        saved.push(configuration);
        callback();
      },
      ...app
    }).listen();
    harness.start(options ?? { cameras: [{ address: `${ADDRESS}:${camera.port}`, name: 'Bow' }] });
    client = await harness.connectClient();
    states = [];
    client.onMessage((message) => {
      if (message.id === 'state') {
        states.push(message.result as State);
      }
    });
  }

  async function getState(): Promise<State> {
    return (await client.request('getState')).result as State;
  }

  /** Gets the state once no camera is being connected any more. */
  async function getSettledState(): Promise<State> {
    for (;;) {
      const state = await getState();
      if (state.cameras.every(({ status }) => status !== 'connecting')) {
        return state;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  afterEach(async () => {
    await harness.stop();
    await camera.stop();
  });

  test('describes every camera', async () => {
    await setUp();
    await expect(getState()).resolves.toEqual({
      cameras: [{
        address: ADDRESS,
        name: 'Bow',
        status: 'idle',
        message: null,
        isConfigured: true,
        settings: { name: 'Bow', userName: null, hasPassword: false },
        hasPtz: false,
        model: null,
        profiles: [],
        previewProfile: null,
        snapshotUrl: '/plugins/signalk-onvif-camera/snapshot?address=127.0.0.1',
        mjpegUrl: '/plugins/signalk-onvif-camera/mjpeg?address=127.0.0.1',
        streams: { rtsp: '', http: '' }
      }],
      snapshotInterval: 100,
      environmentMode: null,
      canControl: true,
      canConfigure: true
    });
  });

  test('announces changes to clients that have asked for the state', async () => {
    await setUp();
    const other = await harness.connectClient();
    const received = jest.fn();
    other.onMessage(received);
    await getState();
    await harness.get('/snapshot', { address: ADDRESS });
    await waitFor(() => states.some((state) => state.cameras[0].status === 'connected'));
    expect(states[states.length - 1].cameras[0]).toMatchObject({
      hasPtz: true,
      model: 'Fake Camera',
      previewProfile: 'main',
      profiles: [{ token: 'main', name: 'Main', width: 1920, height: 1080, encoding: 'H264' }, { token: 'sub', width: null }],
      streams: { rtsp: 'rtsp://127.0.0.1:554/main' }
    });
    expect(received).not.toHaveBeenCalled();
  });

  test('tells a wrong password from an unreachable camera', async () => {
    await setUp({ password: 'wrong', cameras: [{ address: '[::1]:1', name: 'Gone' }] });
    harness.discover([{ urn: 'a', name: 'Locked', xaddrs: [camera.xaddr] }]);
    await client.request('startDiscovery');
    const { cameras } = await getState();
    await Promise.all(cameras.map(({ address }) => harness.get('/snapshot', { address })));
    const status = Object.fromEntries((await getState()).cameras.map(({ name, status: value }) => [name, value]));
    expect(status).toEqual({ Gone: 'unreachable', Locked: 'unauthorized' });
  });

  test('follows the day and night mode of Signal K', async () => {
    let mode: unknown = { value: 'day', timestamp: '' };
    await setUp(null, {}, { getSelfPath: (path: string) => (path === 'environment.mode' ? mode : undefined) });
    expect((await getState()).environmentMode).toBe('day');
    mode = 'night';
    expect((await getState()).environmentMode).toBe('night');
  });

  describe('setting up a camera', () => {
    test('adds one that works, and keeps the other settings', async () => {
      await setUp({ snapshotInterval: 200, cameras: [{ address: '10.0.0.9', name: 'Other', nickname: 'x' }] });
      const address = `${ADDRESS}:${camera.port}`;
      await expect(client.request('saveCamera', { address: ` ${address} `, name: 'Stern', user: 'onvif', pass: 'secret' }))
        .resolves.toHaveProperty('result', { address: ADDRESS });
      expect(saved).toEqual([{
        userName: 'onvif',
        password: 'secret',
        discoverOnStart: false,
        snapshotInterval: 200,
        cameras: [
          { address: '10.0.0.9', name: 'Other', nickname: 'x' },
          { address, name: 'Stern', userName: 'onvif', password: 'secret' }
        ]
      }]);
      expect((await getSettledState()).cameras).toMatchObject([{ name: 'Other' }, { name: 'Stern', status: 'connected', isConfigured: true }]);
    });

    test('can be tried without saving anything', async () => {
      await setUp({ cameras: [] });
      const address = `${ADDRESS}:${camera.port}`;
      await expect(client.request('testCamera', { address, user: 'onvif', pass: 'secret' })).resolves.toHaveProperty('result', true);
      await expect(client.request('testCamera', { address, user: 'onvif', pass: 'wrong' })).resolves.toHaveProperty('error', 'The camera does not accept this user name or password.');
      expect(saved).toEqual([]);
      expect((await getState()).cameras).toEqual([]);
      await expect(client.request('saveCamera', { address, user: 'onvif', pass: 'wrong' })).resolves.toHaveProperty('result');
      expect(saved).toHaveLength(1);
      expect((await getSettledState()).cameras).toMatchObject([{ status: 'unauthorized' }]);
    });

    test('says what is wrong with an address', async () => {
      await setUp({ cameras: [] });
      const other = await startHttpServer((_request, response) => response.writeHead(404).end());
      const { host } = new URL(other.url);
      await expect(client.request('testCamera', { address: host })).resolves
        .toHaveProperty('error', 'The device at this address does not respond like an ONVIF camera: 404 Not Found');
      await other.close();
      await expect(client.request('testCamera', { address: host })).resolves
        .toHaveProperty('error', 'Nothing answers at this address. Check the address and that the camera is switched on.');
      expect(saved).toEqual([]);
    });

    test('fixes the password of a discovered camera', async () => {
      await setUp({ password: 'outdated' });
      harness.discover([{ urn: 'a', name: 'Found', xaddrs: [camera.xaddr] }]);
      await client.request('startDiscovery');
      await harness.get('/snapshot', { address: ADDRESS });
      expect((await getState()).cameras).toMatchObject([{ status: 'unauthorized', isConfigured: false }]);
      await client.request('saveCamera', { address: ADDRESS, user: 'onvif', pass: 'secret' });
      expect((await getSettledState()).cameras).toMatchObject([{ name: 'Found', status: 'connected', isConfigured: true }]);
      expect((await harness.get('/snapshot', { address: ADDRESS })).status).toBe(200);
    });

    test('changes only what is given', async () => {
      await setUp();
      await client.request('saveCamera', { address: ADDRESS, name: 'Anchor' });
      expect(saved[0].cameras).toEqual([{ address: `${ADDRESS}:${camera.port}`, name: 'Anchor' }]);
      expect((await getState()).cameras).toMatchObject([{ name: 'Anchor' }]);
    });

    test('returns to the defaults for what is emptied', async () => {
      await setUp({ cameras: [] });
      const address = `${ADDRESS}:${camera.port}`;
      harness.discover([{ urn: 'a', name: 'Found', xaddrs: [camera.xaddr] }]);
      await client.request('startDiscovery');
      await client.request('saveCamera', { address, name: 'Bow', user: 'onvif', pass: 'secret' });
      expect((await getState()).cameras[0].settings).toEqual({ name: 'Bow', userName: 'onvif', hasPassword: true });
      await expect(client.request('testCamera', { address, user: '', pass: '' })).resolves.toHaveProperty('result');
      await client.request('saveCamera', { address, name: '', user: '', pass: '' });
      expect(saved[1].cameras).toEqual([{ address }]);
      expect((await getSettledState()).cameras[0]).toMatchObject({ name: 'Found', status: 'connected', settings: { name: null, userName: null, hasPassword: false } });
    });

    test('does not take the default password for that of another user', async () => {
      await setUp();
      await expect(client.request('testCamera', { address: ADDRESS, user: 'onvif' })).resolves.toHaveProperty('error');
      await client.request('saveCamera', { address: ADDRESS, user: 'guest', pass: '' });
      expect(saved[0].cameras).toMatchObject([{ userName: 'guest', password: '' }]);
    });

    test('keeps the Signal K path of a camera that others may be using', async () => {
      await setUp({ enableSignalKIntegration: true, cameras: [{ address: '127.0.0.9', name: 'Bow' }] });
      await client.request('saveCamera', { address: '127.0.0.9', name: 'Anchor' });
      expect(saved[0].cameras).toEqual([{ address: '127.0.0.9', name: 'Anchor', nickname: 'bow' }]);
    });

    test('does not wait for a camera that does not answer', async () => {
      await setUp();
      const release = camera.hold('GetSystemDateAndTime');
      await expect(client.request('saveCamera', { address: ADDRESS, name: 'Anchor' })).resolves.toHaveProperty('result');
      expect((await getState()).cameras).toMatchObject([{ name: 'Anchor', status: 'connecting' }]);
      release();
      expect((await getSettledState()).cameras).toMatchObject([{ name: 'Anchor', status: 'connected' }]);
    });

    test('removes a camera', async () => {
      await setUp();
      await expect(client.request('removeCamera', { address: ADDRESS })).resolves.toHaveProperty('result', true);
      expect(saved[0].cameras).toEqual([]);
      expect((await getState()).cameras).toEqual([]);
    });

    test.each([
      [{ address: 'not an address' }],
      [{ address: '' }],
      [{}],
      [{ address: '10.0.0.1', name: 5 }],
      [{ address: '10.0.0.1', pass: 'x'.repeat(300) }]
    ])('rejects %j', async (params) => {
      await setUp();
      await expect(client.request('saveCamera', params)).resolves.toHaveProperty('error');
      expect(saved).toEqual([]);
    });

    test('is for administrators only', async () => {
      const permissions = { value: 'readwrite' };
      await setUp(null, {}, {
        securityStrategy: {
          authorizeWS: (request: JsonRecord) => { request.skPrincipal = { permissions: permissions.value }; },
          shouldAllowPut: () => true
        }
      });
      await expect(getState()).resolves.toMatchObject({ canControl: true, canConfigure: false, cameras: [{ settings: null }] });
      await expect(client.request('testCamera', { address: ADDRESS })).resolves.toHaveProperty('error', 'Unauthorized');
      await expect(client.request('saveCamera', { address: ADDRESS, name: 'x' })).resolves.toHaveProperty('error', 'Unauthorized');
      await expect(client.request('removeCamera', { address: ADDRESS })).resolves.toHaveProperty('error', 'Unauthorized');
      permissions.value = 'admin';
      const admin = await harness.connectClient();
      await expect(admin.request('saveCamera', { address: ADDRESS, name: 'x' })).resolves.toHaveProperty('result');
      // Rights may change while the connection is open.
      permissions.value = 'readwrite';
      await expect(admin.request('saveCamera', { address: ADDRESS, name: 'y' })).resolves.toHaveProperty('error', 'Unauthorized');
      await expect(admin.request('getState')).resolves.toHaveProperty('result.canConfigure', false);
    });

    test('loses nothing when several are changed at the same time', async () => {
      const finish: Array<() => void> = [];
      const configurations: JsonRecord[] = [];
      await setUp({ cameras: [{ address: '127.0.0.8' }] }, {}, {
        savePluginOptions: (configuration: JsonRecord, callback: () => void) => {
          configurations.push(configuration);
          finish.push(callback);
        }
      });
      const requests = [
        client.request('saveCamera', { address: '127.0.0.9' }),
        (await harness.connectClient()).request('removeCamera', { address: '127.0.0.8' })
      ];
      await waitFor(() => finish.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(finish).toHaveLength(1);
      finish[0]();
      await waitFor(() => finish.length === 2);
      finish[1]();
      await Promise.all(requests);
      expect(configurations[1].cameras).toEqual([{ address: '127.0.0.9' }]);
    });

    test('does not affect a plugin that was restarted in the meantime', async () => {
      let finish: (() => void) | undefined;
      const savePluginOptions = jest.fn((_configuration: JsonRecord, callback: () => void) => { finish = callback; });
      await setUp(null, {}, { savePluginOptions });
      const response = client.request('saveCamera', { address: ADDRESS, name: 'x' });
      await waitFor(() => finish !== undefined);
      const waiting = client.request('saveCamera', { address: ADDRESS, name: 'y' });
      await client.request('getTime');
      // This also closes the connection, so there is nobody to tell.
      harness.plugin.stop();
      harness.start({ cameras: [] });
      finish?.();
      await Promise.race([response, waiting, new Promise((resolve) => setTimeout(resolve, 20))]);
      expect(savePluginOptions).toHaveBeenCalledTimes(1);
      client = await harness.connectClient();
      expect((await getState()).cameras).toEqual([]);
    });

    test('explains when the server cannot save settings', async () => {
      await setUp(null, {}, { savePluginOptions: undefined });
      await expect(client.request('saveCamera', { address: ADDRESS, name: 'x' })).resolves.toHaveProperty('error', 'This Signal K server cannot save plugin settings');
    });
  });

  describe('saved positions', () => {
    test('are listed, used, added and removed', async () => {
      await setUp();
      await expect(client.request('getPresets', { address: ADDRESS })).resolves.toHaveProperty('result', [{ token: '1', name: 'Dock' }]);
      await expect(client.request('gotoPreset', { address: ADDRESS, token: '1' })).resolves.toHaveProperty('result', true);
      await expect(client.request('savePreset', { address: ADDRESS, name: ' Mäst head ' })).resolves.toHaveProperty('result', [
        { token: '1', name: 'Dock' }, { token: '2', name: 'Mäst head' }
      ]);
      await expect(client.request('removePreset', { address: ADDRESS, token: '1' })).resolves.toHaveProperty('result', [{ token: '2', name: 'Mäst head' }]);
      expect(camera.actions).toContain('GotoPreset');
    });

    test('are known to be changed even if the new list cannot be read', async () => {
      await setUp();
      camera.rejectedActions.add('GetPresets');
      await expect(client.request('savePreset', { address: ADDRESS, name: 'Anchor' })).resolves.toHaveProperty('result', null);
      await expect(client.request('removePreset', { address: ADDRESS, token: '1' })).resolves.toHaveProperty('result', null);
      expect(Array.from(camera.presets.values())).toEqual(['Anchor']);
    });

    test('may be identified by any text', async () => {
      await setUp();
      const token = ' Mäst "1" <&> ';
      camera.presets.set(token, 'Bow & stern');
      await expect(client.request('getPresets', { address: ADDRESS })).resolves.toHaveProperty('result.1', { token, name: 'Bow & stern' });
      await expect(client.request('gotoPreset', { address: ADDRESS, token })).resolves.toHaveProperty('result', true);
      await expect(client.request('removePreset', { address: ADDRESS, token })).resolves.toHaveProperty('result', [{ token: '1', name: 'Dock' }]);
      expect(camera.presets.has(token)).toBe(false);
      await expect(client.request('gotoPreset', { address: ADDRESS })).resolves.toHaveProperty('error', 'The token of a preset is required');
    });

    test('can be changed only by those who may change the camera', async () => {
      await setUp(null, {}, {
        securityStrategy: {
          authorizeWS: () => undefined,
          shouldAllowPut: (_request: unknown, _context: string, _source: unknown, path: string) => path.startsWith('sensors.camera.ptz.')
        }
      });
      await expect(client.request('gotoPreset', { address: ADDRESS, token: '1' })).resolves.toHaveProperty('result', true);
      await expect(client.request('savePreset', { address: ADDRESS, name: 'x' })).resolves.toHaveProperty('error', 'Unauthorized');
      await expect(client.request('removePreset', { address: ADDRESS, token: '1' })).resolves.toHaveProperty('error', 'Unauthorized');
    });

    test('need a name of reasonable length', async () => {
      await setUp();
      await expect(client.request('savePreset', { address: ADDRESS, name: ' ' })).resolves.toHaveProperty('error');
      await expect(client.request('savePreset', { address: ADDRESS, name: 'x'.repeat(65) })).resolves.toHaveProperty('error');
    });

    test('are empty for a camera without PTZ', async () => {
      await setUp(null, { ptz: false });
      await expect(client.request('getPresets', { address: ADDRESS })).resolves.toHaveProperty('result', []);
    });
  });
});

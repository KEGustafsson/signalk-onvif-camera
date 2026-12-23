import { parseCameraList } from '../lib/camera-config';
import { DeviceRegistry } from '../lib/device-registry';
import type { DeviceFactory, DeviceRegistryOptions } from '../lib/device-registry';
import { RequestError, UnauthorizedError } from '../lib/modules/http-client';
import type { DeviceInformation, OnvifDiscoveryDevice } from '../lib/types';
import { mockClock } from './helpers/clock';

type InitCallback = (error: Error | null, information?: DeviceInformation) => void;

/** A device whose connection attempts the test completes by hand. */
class StubDevice {
  public static created: StubDevice[] = [];
  public readonly address: string;
  public auth: [string, string] | null = null;
  public finishInit: InitCallback = () => undefined;
  public profile: { token: string } | null = null;

  constructor(public readonly params: { xaddr: string; keepAddr?: boolean }) {
    this.address = new URL(params.xaddr).hostname;
    StubDevice.created.push(this);
  }

  public static get last(): StubDevice {
    return StubDevice.created[StubDevice.created.length - 1];
  }

  public setAuth(user: string, pass: string): void {
    this.auth = [user, pass];
  }

  public init(callback: InitCallback): void {
    this.finishInit = (error, information) => {
      this.profile = error ? null : { token: 'first' };
      callback(error, information);
    };
  }

  public getCurrentProfile(): { token: string } | null {
    return this.profile;
  }

  public changeProfile(token: string): void {
    this.profile = { token };
  }
}

function found(xaddr: string, urn = xaddr, name = ''): OnvifDiscoveryDevice {
  return { urn, name, xaddrs: [xaddr], hardware: '', location: '', types: [], scopes: [] };
}

describe('DeviceRegistry', () => {
  const defaultCredentials = { user: 'default', pass: 'pw' };
  let now: number;
  let restoreClock: () => void;

  function create(cameras: unknown[] = [], options: Partial<DeviceRegistryOptions> = {}): DeviceRegistry {
    return new DeviceRegistry({
      OnvifDevice: StubDevice as unknown as DeviceFactory,
      configs: parseCameraList(cameras, defaultCredentials, () => undefined),
      defaultCredentials,
      log: () => undefined,
      ...options
    });
  }

  function addresses(registry: DeviceRegistry): string[] {
    return registry.list().map((camera) => camera.address);
  }

  function get(registry: DeviceRegistry, address: string): NonNullable<ReturnType<DeviceRegistry['find']>> {
    const camera = registry.find(address);
    if (!camera) {
      throw new Error(`No camera at ${address}`);
    }
    return camera;
  }

  beforeEach(() => {
    StubDevice.created = [];
    now = 1e12;
    restoreClock = mockClock(() => now);
  });

  afterEach(() => {
    restoreClock();
  });

  describe('known cameras', () => {
    test('include the Camera List from the start, reached through the entered address', () => {
      const registry = create([{ address: 'bow.local:8080', name: 'Bow' }]);
      expect(registry.list()).toMatchObject([{ address: 'bow.local', name: 'Bow', nickname: 'bow', isConnected: false }]);
      expect(StubDevice.last.params).toEqual({ xaddr: 'http://bow.local:8080/onvif/device_service', keepAddr: true });
    });

    test('keep a discovered camera and its Camera List entry together', () => {
      const registry = create([{ address: '10.0.0.1', name: 'Bow' }, { address: '10.0.0.2' }]);
      expect(registry.update([
        found('http://10.0.0.1:8000/onvif/device_service', 'a', 'Generic'),
        found('http://10.0.0.2/onvif/device_service', 'b', 'Stern%20Cam')
      ])).toEqual([]);
      expect(registry.list().map(({ address, name }) => [address, name])).toEqual([['10.0.0.1', 'Bow'], ['10.0.0.2', 'Stern Cam']]);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params).toEqual({ xaddr: 'http://10.0.0.1:8000/onvif/device_service' });
    });

    test('give cameras that share a host distinct, stable addresses', () => {
      const devices = [found('http://10.0.0.1:8002/onvif', 'b'), found('http://10.0.0.1:8001/onvif', 'a')];
      const registry = create();
      registry.update(devices);
      registry.update([...devices].reverse());
      expect(addresses(registry)).toEqual(['10.0.0.1', '10.0.0.1:8002']);
      expect(registry.find('10.0.0.1:8002')?.address).toBe('10.0.0.1:8002');
    });

    test('match the exact port before anything else, in any order', () => {
      const registry = create([{ address: '10.0.0.1:8080', name: 'Bow' }]);
      const bow = found('http://10.0.0.1:8080/onvif', 'bow');
      const other = found('http://10.0.0.1/onvif', 'other', 'Other');
      registry.update([other, bow]);
      expect(registry.list().map(({ address, name }) => [address, name])).toEqual([['10.0.0.1', 'Bow'], ['10.0.0.1:80', 'Other']]);
      registry.update([other]);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params.xaddr).toBe('http://10.0.0.1:8080/onvif');
    });

    test('correct a guess once the camera itself is found', () => {
      const registry = create([{ address: '10.0.0.1:8080', name: 'Bow' }]);
      registry.update([found('http://10.0.0.1/onvif', 'other')]);
      registry.update([found('http://10.0.0.1/onvif', 'other'), found('http://10.0.0.1:8080/onvif', 'bow')]);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params.xaddr).toBe('http://10.0.0.1:8080/onvif');
      expect(addresses(registry)).toEqual(['10.0.0.1', '10.0.0.1:80']);
    });

    test('never lead a Camera List entry to another host, whatever a reply claims', () => {
      const registry = create([{ address: '10.0.0.1', userName: 'bow', password: 'secret' }]);
      registry.update([found('http://10.0.0.1/onvif', 'urn:bow')]);
      registry.update([found('http://10.6.6.6/onvif', 'urn:bow')]);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params.xaddr).toBe('http://10.0.0.1/onvif');
      void registry.connect(get(registry, '10.6.6.6'));
      expect(StubDevice.last.auth).toEqual(['default', 'pw']);
    });

    test('follow a camera to another port', () => {
      const registry = create([{ address: '10.0.0.1' }]);
      registry.update([found('http://10.0.0.1/onvif', 'urn:bow')]);
      registry.update([found('http://10.0.0.1:8000/onvif', 'urn:bow')]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params.xaddr).toBe('http://10.0.0.1:8000/onvif');
    });

    test('use the credentials of the entry for other devices on its host', () => {
      const registry = create([{ address: '10.0.0.1', userName: 'nvr', password: 'x' }]);
      registry.update([found('http://10.0.0.1/onvif', 'a'), found('http://10.0.0.1:81/onvif', 'b')]);
      void registry.connect(get(registry, '10.0.0.1:81'));
      expect(StubDevice.last.auth).toEqual(['nvr', 'x']);
    });

    test('do not use the credentials of an entry for anything at another port than it names', () => {
      const registry = create([{ address: '10.0.0.1:8080', userName: 'bow', password: 'secret' }]);
      registry.update([found('http://10.0.0.1:8080/onvif', 'a'), found('http://10.0.0.1:81/onvif', 'b')]);
      void registry.connect(get(registry, '10.0.0.1:81'));
      expect(StubDevice.last.auth).toEqual(['default', 'pw']);
      void registry.connect(get(registry, '10.0.0.1:8080'));
      expect(StubDevice.last.auth).toEqual(['bow', 'secret']);
    });

    test('are not affected by an entry that repeats another one', () => {
      const registry = create([{ address: '10.0.0.1', userName: 'nvr', password: 'x' }, { address: 'http://10.0.0.1/', userName: 'y' }]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
      registry.update([found('http://10.0.0.1/onvif', 'a'), found('http://10.0.0.1:81/onvif', 'b')]);
      void registry.connect(get(registry, '10.0.0.1:81'));
      expect(StubDevice.last.auth).toEqual(['nvr', 'x']);
    });

    test('have distinct nicknames', () => {
      const registry = create([{ address: '10.0.0.9', nickname: 'cam_a_local' }]);
      registry.update([found('http://cam-a.local/onvif'), found('http://cam.a-local/onvif'), found('http://ptz/onvif')]);
      expect(registry.list().map(({ nickname }) => nickname)).toEqual(['cam_a_local', 'cam_a_local_2', 'cam_a_local_3', 'camera_ptz']);
    });

    test('accept no more commands once they have been removed', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const waiting = expect(camera.ptz.move({ speed: { x: 1 } })).rejects.toMatchObject({ reason: 'closed' });
      registry.reconfigure([]);
      await waiting;
      expect(registry.list()).toEqual([]);
    });

    test('keep distinct nicknames when the Camera List changes', () => {
      const registry = create();
      registry.update([found('http://10.0.0.1/onvif'), found('http://10.0.0.2/onvif')]);
      registry.reconfigure(parseCameraList([{ address: '10.0.0.2', nickname: '10_0_0_1' }], defaultCredentials, () => undefined));
      expect(registry.list().map(({ nickname }) => nickname)).toEqual(['10_0_0_1_2', '10_0_0_1']);
    });

    test('get another address when the port in it has changed', () => {
      const registry = create();
      const first = found('http://10.0.0.1:8001/onvif', 'a');
      registry.update([first, found('http://10.0.0.1:8002/onvif', 'b')]);
      const moved = get(registry, '10.0.0.1:8002');
      for (let i = 0; i < 3; i++) {
        registry.update([first, found('http://10.0.0.1:8003/onvif', 'b')]);
      }
      expect(addresses(registry)).toEqual(['10.0.0.1', '10.0.0.1:8003']);
      expect(registry.find('10.0.0.1:8002')).toBeUndefined();
      expect(registry.isSame(moved, get(registry, '10.0.0.1:8003'))).toBe(true);
      expect(registry.isSame(moved, get(registry, '10.0.0.1'))).toBe(false);
    });

    test('survive lost replies, and are forgotten only when really gone', () => {
      const registry = create([{ address: '10.0.0.9' }]);
      const a = found('http://10.0.0.1/onvif');
      registry.update([a]);
      registry.update([]);
      registry.update([]);
      registry.update([a]);
      registry.update([]);
      registry.update([]);
      expect(addresses(registry)).toEqual(['10.0.0.9', '10.0.0.1']);
      registry.update([]);
      expect(addresses(registry)).toEqual(['10.0.0.9']);
    });

    test('are kept while they still respond, whatever discovery says', () => {
      const registry = create();
      registry.update([found('http://10.0.0.1/onvif')]);
      registry.markSeen(get(registry, '10.0.0.1'));
      for (let i = 0; i < 5; i++) {
        registry.update([]);
      }
      expect(addresses(registry)).toEqual(['10.0.0.1']);
    });

    test('follow a camera to a new address, but not to a second one', () => {
      const registry = create();
      registry.update([found('http://10.0.0.1/onvif', 'cam')]);
      registry.markSeen(get(registry, '10.0.0.1'));
      registry.update([found('http://10.0.0.2/onvif', 'cam')]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
      now += 120000;
      // The camera may have two addresses, and the answer from the first one was lost.
      registry.update([found('http://10.0.0.2/onvif', 'cam')]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
      registry.update([found('http://10.0.0.2/onvif', 'cam')]);
      expect(addresses(registry)).toEqual(['10.0.0.2']);
    });

    test('follow a camera at once when it no longer answers at the old address', async () => {
      const registry = create();
      registry.update([found('http://10.0.0.1/onvif', 'cam')]);
      const attempt = registry.connect(get(registry, '10.0.0.1'));
      StubDevice.last.finishInit(new RequestError('timed out', false));
      await expect(attempt).rejects.toThrow('timed out');
      registry.update([found('http://10.0.0.2/onvif', 'cam')]);
      expect(addresses(registry)).toEqual(['10.0.0.2']);
    });

    test('are never mistaken for another one on the same host', () => {
      const registry = create([{ address: 'vpn.boat:8001', name: 'Bow' }, { address: 'vpn.boat:8002', name: 'Stern' }]);
      expect(['vpn.boat:8001', 'http://VPN.boat:8002/x', 'vpn.boat'].map((address) => registry.find(address)?.name)).toEqual(['Bow', 'Stern', 'Bow']);
      expect(registry.find('vpn.boat:8003')).toBeUndefined();
      expect(create([{ address: 'vpn.boat:8001' }]).find('vpn.boat:80')).toBeUndefined();
    });

    test('stay at the port that was entered, whatever else is found on the host', () => {
      const registry = create([{ address: 'http://10.0.0.1:8001', name: 'Stern' }]);
      registry.update([found('http://10.0.0.1/onvif', 'recorder', 'Recorder')]);
      expect(registry.list().map(({ address, name }) => [address, name])).toEqual([['10.0.0.1', 'Stern'], ['10.0.0.1:80', 'Recorder']]);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params.xaddr).toBe('http://10.0.0.1:8001/onvif/device_service');
    });

    test('stay encrypted when that was asked for', () => {
      const registry = create([{ address: 'https://10.0.0.1', name: 'Bow' }]);
      registry.update([found('http://10.0.0.1/onvif', 'bow')]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
      void registry.connect(get(registry, '10.0.0.1'));
      expect(StubDevice.last.params).toEqual({ xaddr: 'https://10.0.0.1/onvif/device_service', keepAddr: true });
    });

    test('are found by any unambiguous form of their address', () => {
      const registry = create([{ address: 'Bow.local' }]);
      registry.update([found('http://[fe80::1]/onvif')]);
      expect(registry.find('BOW.local:80')?.address).toBe('bow.local');
      expect(registry.find('fe80::1')?.address).toBe('[fe80::1]');
      expect(registry.find('stern.local')).toBeUndefined();
    });

    test('skip devices with unusable addresses', () => {
      const registry = create();
      registry.update([found('nonsense'), found('ftp://10.0.0.1/'), { ...found('x'), xaddrs: [] }, found('http://10.0.0.1/onvif')]);
      expect(addresses(registry)).toEqual(['10.0.0.1']);
    });
  });

  describe('connections', () => {
    test('are shared by simultaneous requests with the same credentials', async () => {
      const onConnected = jest.fn();
      const registry = create([{ address: '10.0.0.1' }], { onConnected });
      const camera = get(registry, '10.0.0.1');
      const attempts = [registry.connect(camera), registry.ensureConnected(camera), registry.connect(camera)];
      expect(StubDevice.created).toHaveLength(2); // The placeholder and one attempt.
      StubDevice.last.finishInit(null, { Model: 'X' });
      await Promise.all(attempts);
      expect(camera.isConnected).toBe(true);
      expect(onConnected.mock.calls).toEqual([[camera, { Model: 'X' }]]);
      await registry.ensureConnected(camera);
      expect(StubDevice.created).toHaveLength(2);
    });

    test('stay in use until a new one is ready, and pass on the selected profile', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const first = registry.connect(camera);
      StubDevice.last.finishInit(null);
      await first;
      const original = camera.device;
      camera.device.changeProfile('second');

      const failing = registry.connect(camera, { user: 'x', pass: 'y' });
      StubDevice.last.finishInit(new Error('denied'));
      await expect(failing).rejects.toThrow('denied');
      expect(camera.device).toBe(original);
      expect(camera.isConnected).toBe(true);

      const second = registry.connect(camera);
      expect(camera.device).toBe(original);
      StubDevice.last.finishInit(null);
      await second;
      expect(camera.device).not.toBe(original);
      expect(camera.device.getCurrentProfile()?.token).toBe('second');
    });

    test('remember working credentials and fall back to the configured ones', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const connecting = registry.connect(camera, { user: 'guest', pass: 'g' });
      StubDevice.last.finishInit(null);
      await connecting;

      for (const error of [new RequestError('restarting', false), new UnauthorizedError('changed')]) {
        const again = registry.connect(camera);
        expect(StubDevice.last.auth).toEqual(['guest', 'g']);
        StubDevice.last.finishInit(error);
        await expect(again).rejects.toThrow(error);
      }

      void registry.connect(camera);
      expect(StubDevice.last.auth).toEqual(['default', 'pw']);
    });

    test('follow what was entered last, in whatever order the camera answers', async () => {
      const onConnected = jest.fn();
      const registry = create([{ address: '10.0.0.1' }], { onConnected });
      const camera = get(registry, '10.0.0.1');
      const viewing = registry.connect(camera);
      const viewer = StubDevice.last;
      const first = registry.connect(camera, { user: 'first', pass: '' });
      const firstDevice = StubDevice.last;
      const second = registry.connect(camera, { user: 'second', pass: '' });
      const secondDevice = StubDevice.last;

      secondDevice.finishInit(null);
      await second;
      firstDevice.finishInit(null);
      viewer.finishInit(null);
      await Promise.all([first, viewing]);
      expect(camera.device).toBe(secondDevice);
      expect(onConnected).toHaveBeenCalledTimes(1);
      void registry.connect(camera);
      expect(StubDevice.last.auth).toEqual(['second', '']);
    });

    test('follow what was entered last even if someone is connecting with that already', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const other = registry.connect(camera, { user: 'other', pass: '' });
      const otherDevice = StubDevice.last;
      const viewing = registry.ensureConnected(camera);
      const device = StubDevice.last;
      const chosen = registry.connect(camera, { ...defaultCredentials });
      expect(StubDevice.last).toBe(device);
      device.finishInit(null);
      await Promise.all([viewing, chosen]);
      otherDevice.finishInit(null);
      await other;
      expect(camera.device).toBe(device);
    });

    test('are not reported for a camera that is listed anew in the meantime', async () => {
      const onConnected = jest.fn();
      const onConnectionLost = jest.fn();
      const registry = create([], { onConnected, onConnectionLost });
      registry.update([found('http://10.0.0.1/onvif', 'a')]);
      const former = get(registry, '10.0.0.1');
      const attempt = registry.connect(former);
      StubDevice.last.finishInit(null);
      await attempt;
      onConnected.mockClear();

      now += 3600000;
      registry.markFailed(former, new UnauthorizedError('401'));
      const renewal = StubDevice.last;
      const late = registry.connect(former, { user: 'x', pass: '' });
      const lateDevice = StubDevice.last;
      now += 3600000;
      registry.update([]);
      registry.update([]);
      registry.update([]);
      registry.update([found('http://10.0.0.1/onvif', 'a')]);
      expect(get(registry, '10.0.0.1')).not.toBe(former);
      renewal.finishInit(new UnauthorizedError('401'));
      lateDevice.finishInit(null);
      await late;
      expect(onConnected).not.toHaveBeenCalled();
      expect(onConnectionLost).not.toHaveBeenCalled();
    });

    test('keep credentials that a client has entered when other cameras are changed', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const connecting = registry.connect(camera, { user: 'guest', pass: 'g' });
      StubDevice.last.finishInit(null);
      await connecting;
      const { device } = camera;
      registry.reconfigure(parseCameraList([{ address: '10.0.0.1', name: 'Bow' }, { address: '10.0.0.2' }], defaultCredentials, () => undefined));
      expect(camera.device).toBe(device);
      void registry.connect(camera);
      expect(StubDevice.last.auth).toEqual(['guest', 'g']);
    });

    test('are not used any more once their credentials have been removed', async () => {
      const onConnectionLost = jest.fn();
      const registry = create([{ address: '10.0.0.1', userName: 'bow', password: 'x' }], { onConnectionLost });
      registry.update([found('http://10.0.0.1/onvif', 'a')]);
      const camera = get(registry, '10.0.0.1');
      const connecting = registry.connect(camera);
      StubDevice.last.finishInit(null);
      await connecting;
      registry.reconfigure([]);
      expect(StubDevice.last.auth).toEqual(['default', 'pw']);
      StubDevice.last.finishInit(new UnauthorizedError('401'));
      await new Promise((resolve) => setImmediate(resolve));
      expect(registry.getStatus(camera).status).toBe('unauthorized');
      expect(onConnectionLost).toHaveBeenCalledTimes(1);
    });

    test('do not bring back credentials that have been changed in the Camera List', async () => {
      const registry = create([{ address: '10.0.0.1', userName: 'old', password: '' }]);
      const camera = get(registry, '10.0.0.1');
      const outdated = registry.connect(camera);
      const device = StubDevice.last;
      registry.reconfigure(parseCameraList([{ address: '10.0.0.1', userName: 'new', password: '' }], defaultCredentials, () => undefined));
      device.finishInit(null);
      await outdated;
      expect(camera.isConnected).toBe(false);
      void registry.ensureConnected(camera);
      expect(StubDevice.last.auth).toEqual(['new', '']);
    });

    test('are tried ever less often with a password that the camera rejects', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const attempts: number[] = [];
      const start = now;
      while (now < start + 8 * 3600000) {
        const count = StubDevice.created.length;
        const attempt = registry.ensureConnected(camera);
        if (StubDevice.created.length > count) {
          attempts.push((now - start) / 60000);
          StubDevice.last.finishInit(new UnauthorizedError('401'));
        }
        await expect(attempt).rejects.toThrow('401');
        now += 60000;
      }
      expect(attempts).toEqual([0, 5, 15, 35, 75, 135, 195, 255, 315, 375, 435]);
    });

    test('are not retried right after a failure, unless requested explicitly', async () => {
      const registry = create([{ address: '10.0.0.1' }]);
      const camera = get(registry, '10.0.0.1');
      const attempt = registry.ensureConnected(camera);
      StubDevice.last.finishInit(new Error('denied'));
      await expect(attempt).rejects.toThrow('denied');
      const count = StubDevice.created.length;
      await expect(registry.ensureConnected(camera)).rejects.toThrow('denied');
      expect(StubDevice.created).toHaveLength(count);
      void registry.connect(camera);
      expect(StubDevice.created).toHaveLength(count + 1);
      StubDevice.last.finishInit(null);

      now += 11000;
      await registry.ensureConnected(camera);
      expect(camera.isConnected).toBe(true);
    });

    describe('that fail', () => {
      const noResponse = new RequestError('timed out', true);
      let onConnectionLost: jest.Mock;
      let registry: DeviceRegistry;
      let camera: ReturnType<typeof get>;

      beforeEach(async () => {
        onConnectionLost = jest.fn();
        registry = create([{ address: '10.0.0.1' }], { onConnectionLost });
        camera = get(registry, '10.0.0.1');
        const attempt = registry.connect(camera);
        StubDevice.last.finishInit(null);
        await attempt;
        now += 3600000; // Nobody has used the camera for a while.
      });

      /** Lets the camera answer an attempt to connect again, if there is one. */
      async function answer(count: number, error: Error | null): Promise<boolean> {
        const isAttempt = StubDevice.created.length > count;
        if (isAttempt) {
          StubDevice.last.finishInit(error);
          await new Promise((resolve) => setImmediate(resolve));
        }
        return isAttempt;
      }

      test('are checked after some time, and lost when the camera is gone', async () => {
        const count = StubDevice.created.length;
        registry.markFailed(camera, noResponse);
        now += 14000;
        registry.markFailed(camera, noResponse);
        expect(StubDevice.created).toHaveLength(count);
        now += 1000;
        registry.markFailed(camera, noResponse);
        registry.markFailed(camera, noResponse);
        expect(StubDevice.created).toHaveLength(count + 1);
        expect(camera.isConnected).toBe(true);
        await answer(count, noResponse);
        expect(camera.isConnected).toBe(false);
        expect(onConnectionLost.mock.calls).toEqual([[camera]]);
      });

      test('are not lost when a client has replaced them in the meantime', async () => {
        registry.markFailed(camera, new UnauthorizedError('Sender not authorized'));
        const renewal = StubDevice.last;
        const attempt = registry.connect(camera, { user: 'new', pass: '' });
        StubDevice.last.finishInit(null);
        await attempt;
        renewal.finishInit(new UnauthorizedError('Sender not authorized'));
        await new Promise((resolve) => setImmediate(resolve));
        expect(camera.isConnected).toBe(true);
        expect(onConnectionLost).not.toHaveBeenCalled();
      });

      test('are left alone when the camera responds in between', () => {
        const count = StubDevice.created.length;
        registry.markFailed(camera, noResponse);
        now += 14000;
        registry.markSeen(camera);
        registry.markFailed(camera, noResponse);
        now += 14000;
        registry.markFailed(camera, noResponse);
        expect(StubDevice.created).toHaveLength(count);
      });

      test('are renewed ever less often when that does not help', async () => {
        const start = now;
        const attempts: number[] = [];
        while (now < start + 3600000) {
          const count = StubDevice.created.length;
          registry.markFailed(camera, new Error('404 Not Found'));
          if (await answer(count, null)) {
            attempts.push((now - start) / 1000);
          }
          now += 5000;
        }
        expect(attempts.slice(0, 6)).toEqual([15, 45, 105, 225, 465, 945]);
        expect(attempts.length).toBeLessThan(11);
        expect(camera.isConnected).toBe(true);
        expect(onConnectionLost).not.toHaveBeenCalled();
      });

      test('are renewed at once when the camera no longer accepts the login', async () => {
        const count = StubDevice.created.length;
        registry.markFailed(camera, new UnauthorizedError('Sender not authorized'));
        await answer(count, null);
        expect(StubDevice.created).toHaveLength(count + 1);
        // It works again, so the time of the server was just wrong before.
        registry.markFailed(camera, new UnauthorizedError('Sender not authorized'));
        expect(StubDevice.created).toHaveLength(count + 1);
      });

      test('are tried again long after a password was rejected, in case it was corrected', async () => {
        const count = StubDevice.created.length;
        registry.markFailed(camera, new UnauthorizedError('401 Unauthorized'));
        await answer(count, new UnauthorizedError('401 Unauthorized'));
        expect(registry.getStatus(camera).status).toBe('unauthorized');

        now += 299000;
        registry.retryRejected();
        expect(registry.getStatus(camera).status).toBe('unauthorized');
        now += 1000;
        registry.retryRejected();
        expect(registry.getStatus(camera).status).toBe('connecting');
        StubDevice.last.finishInit(null);
        await new Promise((resolve) => setImmediate(resolve));
        expect(registry.getStatus(camera).status).toBe('connected');
      });
    });

    test.each([
      [{ user: 'a', pass: 'b' }, { user: 'a', pass: 'b' }],
      [{ user: 'a' }, { user: 'a', pass: '' }],
      [{ pass: 'b' }, { user: 'default', pass: 'b' }]
    ])('complete the partial credentials %j', (partial, expected) => {
      const registry = create([{ address: '10.0.0.1' }]);
      expect(registry.completeCredentials(get(registry, '10.0.0.1'), partial)).toEqual(expected);
    });
  });
});

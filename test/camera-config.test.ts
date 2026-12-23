import { lookup } from 'dns/promises';

import { findCameraConfig, getNamedPort, keepResolvedHosts, normalizeAddressKey, parseCameraAddress, parseCameraList, resolveCameraHosts } from '../lib/camera-config';
import type { CameraConfig } from '../lib/camera-config';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));

const defaults = { user: 'default', pass: 'default-pass' };

function parse(...entries: unknown[]): CameraConfig[] {
  return parseCameraList(entries, defaults, () => undefined);
}

describe('normalizeAddressKey', () => {
  test.each([
    ['192.168.1.50', '192.168.1.50'],
    ['192.168.1.50:8000', '192.168.1.50'],
    ['http://192.168.1.50/onvif/device_service', '192.168.1.50'],
    ['http://192.168.1.50:8080/onvif/device_service', '192.168.1.50'],
    ['192.168.1.50?profile=1', '192.168.1.50'],
    ['  Camera-Bow.Local  ', 'camera-bow.local'],
    ['[fe80::1]:8000', 'fe80::1'],
    ['fe80::1', 'fe80::1'],
    ['http://[fe80::1]/onvif/device_service', 'fe80::1'],
    ['http://admin:secret@camera.local/', 'camera.local'],
    ['rtsp://admin:p@ss@10.0.0.5:554/live', '10.0.0.5'],
    ['', ''],
    ['   ', '']
  ])('reduces %p to %p', (address, expected) => {
    expect(normalizeAddressKey(address)).toBe(expected);
  });
});

describe('parseCameraAddress', () => {
  test.each([
    ['192.168.1.50', 'http://192.168.1.50/onvif/device_service', null],
    [' camera.local:8080 ', 'http://camera.local:8080/onvif/device_service', 8080],
    ['https://camera.local', 'https://camera.local/onvif/device_service', null],
    ['http://10.0.0.5:81/custom', 'http://10.0.0.5:81/custom', 81],
    ['rtsp://10.0.0.5:554/live', 'http://10.0.0.5/onvif/device_service', null],
    ['fe80::1', 'http://[fe80::1]/onvif/device_service', null],
    ['[fe80::1]:8080', 'http://[fe80::1]:8080/onvif/device_service', 8080],
    ['http://admin:secret@10.0.0.5/', 'http://10.0.0.5/onvif/device_service', null],
    ['http://admin:secret@10.0.0.5:81/', 'http://10.0.0.5:81/onvif/device_service', 81]
  ])('understands %p', (address, xaddr, port) => {
    const { hostname } = new URL(xaddr);
    expect(parseCameraAddress(address)).toMatchObject({ host: hostname.replace(/[[\]]/g, ''), xaddr, port, isExact: port !== null });
  });

  test.each([
    ['10.0.0.5:80', 80],
    ['http://10.0.0.5:80/onvif', 80],
    ['https://cam.local:443', 443],
    ['[fe80::1]:81', 81],
    ['fe80::1', null],
    ['10.0.0.5', null],
    ['http://10.0.0.5/x:81', null],
    ['http://10.0.0.5:0008080/onvif', 8080],
    ['http://admin:81@10.0.0.5', null]
  ])('finds the port that %p names, even if it is the usual one', (address, port) => {
    expect(getNamedPort(address)).toBe(port);
    expect(parseCameraAddress(address)?.isExact).toBe(port !== null);
  });

  test.each(['', 'http://', 'bad address!', '10.0.0.5:99999'])('rejects %p', (address) => {
    expect(parseCameraAddress(address)).toBeNull();
  });
});

describe('parseCameraList', () => {
  test('fills in default credentials only where none are given', () => {
    expect(parse(
      { address: '10.0.0.1' },
      { address: '10.0.0.2', userName: 'bow', password: 'pw' },
      { address: '10.0.0.3', userName: '', password: '' }
    ).map((config) => config.credentials)).toEqual([defaults, { user: 'bow', pass: 'pw' }, { user: '', pass: '' }]);
  });

  test('creates unique, valid path segments', () => {
    expect(parse(
      { address: '10.0.0.1', nickname: 'Bow Camera!' },
      { address: '10.0.0.2', name: 'bow camera?' },
      { address: '10.0.0.3', nickname: '???' },
      { address: 'cam-4.local' },
      { address: '10.0.0.5', nickname: 'PTZ' }
    ).map((config) => config.nickname)).toEqual(['bow_camera_', 'bow_camera__2', 'camera_10_0_0_3', 'cam_4_local', 'camera_ptz']);
  });

  test('skips unusable entries and tolerates unexpected types', () => {
    const log = jest.fn();
    expect(parseCameraList([null, 'x', {}, { address: 'bad address!' }, { address: '10.0.0.1', nickname: 5 }], defaults, log)).toMatchObject([
      { host: '10.0.0.1', nickname: '5' }
    ]);
    expect(log).toHaveBeenCalledTimes(4);
    expect(parseCameraList(undefined, defaults, log)).toEqual([]);
    expect(parseCameraList('nonsense', defaults, log)).toEqual([]);
  });
});

describe('findCameraConfig', () => {
  test('matches by host alone when that is unambiguous', () => {
    const configs = parse({ address: '10.0.0.1', name: 'a' }, { address: 'http://10.0.0.2/onvif', name: 'b' });
    expect(findCameraConfig(configs, 'http://10.0.0.1:8000/onvif/device_service')?.name).toBe('a');
    expect(findCameraConfig(configs, 'http://10.0.0.2:81/onvif/device_service')?.name).toBe('b');
    expect(findCameraConfig(configs, 'http://10.0.0.3/onvif/device_service')).toBeUndefined();
  });

  test('requires the port to match when the entry names one', () => {
    const configs = parse({ address: '10.0.0.1:8000', name: 'a' });
    expect(findCameraConfig(configs, 'http://10.0.0.1:8000/onvif/device_service')?.name).toBe('a');
    expect(findCameraConfig(configs, 'http://10.0.0.1/onvif/device_service')).toBeUndefined();
  });

  test('requires the port to match when entries share a host', () => {
    const configs = parse({ address: 'nvr.local:8000', name: 'a' }, { address: 'nvr.local:8080', name: 'b' }, { address: 'nvr.local', name: 'c' });
    expect(findCameraConfig(configs, 'http://nvr.local:8080/onvif/device_service')?.name).toBe('b');
    expect(findCameraConfig(configs, 'http://nvr.local/onvif/device_service')?.name).toBe('c');
    expect(findCameraConfig(configs, 'http://nvr.local:9000/onvif/device_service')).toBeUndefined();
  });

  test('does not wait for name servers that do not answer', async () => {
    jest.useFakeTimers();
    try {
      const configs = parse({ address: 'camera.local' });
      let answer: (addresses: unknown[]) => void = () => undefined;
      jest.mocked(lookup).mockImplementation((() => new Promise((resolve) => { answer = resolve; })) as never);
      const onDone = jest.fn();
      void resolveCameraHosts(configs).then(onDone);
      await jest.advanceTimersByTimeAsync(3000);
      expect(onDone).toHaveBeenCalled();
      answer([{ address: '10.0.0.9', family: 4 }]);
      await jest.advanceTimersByTimeAsync(0);
      expect(configs[0].resolvedHosts).toEqual(['10.0.0.9']);
    } finally {
      jest.useRealTimers();
      jest.mocked(lookup).mockReset();
    }
  });

  test('remembers host names across changes of the Camera List', () => {
    const known = parse({ address: 'recorder.local' }, { address: 'other.local' });
    known[0].resolvedHosts = ['10.0.0.9'];
    const configs = parse({ address: 'new.local' }, { address: 'recorder.local', name: 'Recorder' });
    keepResolvedHosts(configs, known);
    expect(findCameraConfig(configs, 'http://10.0.0.9:81/onvif/device_service')?.name).toBe('Recorder');
    expect(configs[0].resolvedHosts).toBeUndefined();
  });

  test('matches a host name by any address it resolves to', async () => {
    const configs = parse({ address: 'camera.local' }, { address: 'unknown.local' }, { address: '10.0.0.1' });
    jest.mocked(lookup).mockImplementation((async (host: string) => {
      if (host === 'camera.local') {
        return [{ address: 'fd00::9', family: 6 }, { address: '10.0.0.9', family: 4 }];
      }
      throw new Error('ENOTFOUND');
    }) as never);
    await resolveCameraHosts(configs);
    expect(findCameraConfig(configs, 'http://10.0.0.9/onvif/device_service')?.host).toBe('camera.local');
    expect(jest.mocked(lookup)).toHaveBeenCalledTimes(2);
  });
});

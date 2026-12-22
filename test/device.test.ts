/**
 * Tests for the ONVIF device, against an in-process camera.
 */

import type { NodeStyleCallback, OnvifDeviceLike, SnapshotResponse } from '../lib/types';
import { FakeCamera, JPEG_FRAME } from './helpers/fake-camera';
import type { FakeCameraOptions } from './helpers/fake-camera';

interface OnvifDeviceInternal extends OnvifDeviceLike {
  init(): Promise<unknown>;
  init(callback: NodeStyleCallback<unknown>): void;
  fetchSnapshot(): Promise<SnapshotResponse>;
  fetchSnapshot(callback: NodeStyleCallback<SnapshotResponse>): void;
  ptzMove(params: Record<string, unknown>): Promise<void>;
  ptzStop(): Promise<unknown>;
  ptzHome(speed?: number): Promise<void>;
  _getXaddr(directXaddr: string): string;
  _getUri(directUri: unknown): string;
  _getSnapshotUri(directUri: unknown): string;
}

const OnvifDevice = require('../lib/modules/device') as new (params: { address?: string; xaddr?: string; keepAddr?: boolean }) => OnvifDeviceInternal;

describe('device module', () => {
  let camera: FakeCamera;

  async function connect(options: FakeCameraOptions = {}, credentials = { user: options.user ?? 'onvif', pass: options.pass ?? 'secret' }): Promise<OnvifDeviceInternal> {
    camera = await new FakeCamera(options).start();
    const device = new OnvifDevice({ xaddr: camera.xaddr });
    device.setAuth(credentials.user, credentials.pass);
    await device.init();
    return device;
  }

  function bodyOf(action: string): string {
    return camera.requests.find((request) => request.action === action)?.body ?? '';
  }

  afterEach(async () => {
    await camera?.stop();
  });

  test.each([
    ['a UsernameToken', { soapAuth: 'wsse' }],
    ['HTTP Digest authentication', { soapAuth: 'digest' }],
    ['no authentication', { soapAuth: 'none', snapshotAuth: 'none' }]
  ] as Array<[string, FakeCameraOptions]>)('connects to a camera that requires %s', async (_name, options) => {
    const device = await connect(options);
    expect(device.getInformation()).toMatchObject({ Manufacturer: 'Fake' });
    expect(device.getProfileList().map((profile) => profile.token)).toEqual(['main', 'sub']);
    await expect(device.fetchSnapshot()).resolves.toMatchObject({ body: JPEG_FRAME });
  });

  test.each(['wsse', 'digest'] as const)('accepts special characters in %s credentials', async (soapAuth) => {
    await expect(connect({ soapAuth, user: 'jörg-łódź<&>"', pass: "p<ä>&%41'\"" })).resolves.toBeDefined();
  });

  test('reports why connecting failed', async () => {
    await expect(connect({}, { user: 'onvif', pass: 'wrong' })).rejects.toThrow('400 Bad Request - Sender not authorized');
  });

  describe('snapshots', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);

    test.each([
      ['a mislabelled JPEG', 'application/octet-stream', JPEG_FRAME, 'image/jpeg'],
      ['a PNG', 'image/png', png, 'image/png']
    ])('identifies %s by its content', async (_name, contentType, body, expected) => {
      const device = await connect({
        onSnapshot: (_request, response) => response.writeHead(200, { 'Content-Type': contentType }).end(body)
      });
      await expect(device.fetchSnapshot()).resolves.toEqual({ headers: { 'content-type': expected }, body });
    });

    test.each([
      ['text/html; x=image/', '<script>alert(1)</script>'],
      ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
      ['image/jpeg', '']
    ])('rejects %s data that is not an image', async (contentType, body) => {
      const device = await connect({
        onSnapshot: (_request, response) => response.writeHead(200, { 'Content-Type': contentType }).end(body)
      });
      await expect(device.fetchSnapshot()).rejects.toThrow('did not return an image');
    });

    test('reports HTTP errors', async () => {
      const device = await connect({ onSnapshot: (_request, response) => response.writeHead(503).end() });
      await expect(device.fetchSnapshot()).rejects.toThrow('503 Service Unavailable');
    });
  });

  describe('PTZ', () => {
    test('rounds fractional timeouts up to whole seconds', async () => {
      const device = await connect();
      await device.ptzMove({ speed: { x: 0.5, y: 0, z: 0 }, timeout: 1.5 });
      expect(bodyOf('ContinuousMove')).toContain('<tptz:Timeout>PT2S</tptz:Timeout>');
    });

    test('sends the home speed as the vectors the ONVIF schema requires', async () => {
      const device = await connect();
      await device.ptzHome(0.5);
      expect(bodyOf('GotoHomePosition')).toContain('<tptz:Speed><tt:PanTilt x="0.5" y="0.5"/><tt:Zoom x="0.5"/></tptz:Speed>');
    });

    test('omits the home speed unless one is requested', async () => {
      const device = await connect();
      await device.ptzHome();
      expect(bodyOf('GotoHomePosition')).not.toContain('Speed');
    });

    test('rejects commands for a camera without PTZ', async () => {
      const device = await connect({ ptz: false });
      await expect(device.ptzHome()).rejects.toThrow('does not support PTZ');
    });
  });

  test('keep-address URI rewriting preserves protocol, port, and query string', async () => {
    const device = new OnvifDevice({ address: '10.0.0.99' });

    expect(device._getXaddr('https://192.168.1.20:8443/onvif/device_service?mode=secure'))
      .toBe('https://10.0.0.99:8443/onvif/device_service?mode=secure');
    expect(device._getUri('rtsp://192.168.1.20:8554/stream/path?profile=1'))
      .toBe('rtsp://10.0.0.99:8554/stream/path?profile=1');
    expect(device._getSnapshotUri({ _: 'https://192.168.1.20/onvif/snapshot.jpg?token=abc' }))
      .toBe('https://10.0.0.99/onvif/snapshot.jpg?token=abc');
  });

  test('reaches a camera behind port forwarding, which reports its internal address', async () => {
    camera = await new FakeCamera({ reportedOrigin: 'http://192.168.1.108:8000' }).start();
    const device = new OnvifDevice({ xaddr: camera.xaddr, keepAddr: true });
    device.setAuth('onvif', 'secret');
    await device.init();
    await expect(device.fetchSnapshot()).resolves.toMatchObject({ body: JPEG_FRAME });
    expect(device._getUri('rtsp://192.168.1.108:554/live')).toBe('rtsp://127.0.0.1:554/live');
    expect(device._getUri('http://192.168.1.108:9000/live')).toBe('http://127.0.0.1:9000/live');
  });
});

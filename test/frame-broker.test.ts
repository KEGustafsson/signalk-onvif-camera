import type { Camera } from '../lib/device-registry';
import { FrameBroker } from '../lib/frame-broker';
import { UnauthorizedError } from '../lib/modules/http-client';
import { getServerTime } from '../lib/server-clock';
import type { SnapshotResponse } from '../lib/types';

type SnapshotCallback = (error: Error | null, frame?: SnapshotResponse) => void;

function createCamera(): { camera: Camera; pending: Array<{ profile: unknown; finish: SnapshotCallback }> } {
  const pending: Array<{ profile: unknown; finish: SnapshotCallback }> = [];
  const camera = {
    address: '10.0.0.1',
    device: {
      getCurrentProfile: () => ({ token: 'main' }),
      getProfile: (profile: string | number) => ({ token: profile === 0 ? 'main' : String(profile) }),
      fetchSnapshot: (finish: SnapshotCallback) => pending.push({ profile: undefined, finish }),
      fetchSnapshotForProfile: (profile: string | number, finish: SnapshotCallback) => pending.push({ profile, finish })
    }
  };
  return { camera: camera as unknown as Camera, pending };
}

const frame: SnapshotResponse = { headers: { 'content-type': 'image/jpeg' }, body: Buffer.from('x') };

describe('FrameBroker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('shares a fetch, and its image until that is too old', async () => {
    const { camera, pending } = createCamera();
    const onFrame = jest.fn();
    const broker = new FrameBroker({ maxAge: 100, onFrame });
    const first = broker.getFrame(camera);
    expect(broker.getFrame(camera)).toBe(first);
    jest.advanceTimersByTime(60);
    pending[0].finish(null, frame);
    await first;

    // The age counts from when the image was requested.
    jest.advanceTimersByTime(39);
    expect(broker.getFrame(camera)).toBe(first);
    jest.advanceTimersByTime(1);
    void broker.getFrame(camera);
    expect(pending).toHaveLength(2);
    expect(onFrame).toHaveBeenCalledTimes(1);
  });

  test('does not keep an image longer when the clock is set back', async () => {
    const { camera, pending } = createCamera();
    const broker = new FrameBroker({ maxAge: 100 });
    const first = broker.getFrame(camera);
    jest.setSystemTime(Date.now() - 3600000);
    pending[0].finish(null, frame);
    await first;
    jest.advanceTimersByTime(100);
    void broker.getFrame(camera);
    expect(pending).toHaveLength(2);
  });

  test('does not reuse an image that took longer than its lifetime', async () => {
    const { camera, pending } = createCamera();
    const broker = new FrameBroker({ maxAge: 100 });
    const first = broker.getFrame(camera);
    jest.advanceTimersByTime(500);
    pending[0].finish(null, frame);
    await first;
    await Promise.resolve();
    void broker.getFrame(camera);
    expect(pending).toHaveLength(2);
  });

  test('keeps profiles apart, but recognises the same one', () => {
    const { camera, pending } = createCamera();
    const broker = new FrameBroker({ maxAge: 100 });
    void broker.getFrame(camera);
    void broker.getFrame(camera, 0);
    void broker.getFrame(camera, 'main');
    void broker.getFrame(camera, 'sub');
    expect(pending.map(({ profile }) => profile)).toEqual([undefined, 'sub']);
  });

  test('tells when an image was requested from the camera', async () => {
    const { camera, pending } = createCamera();
    const requestedAt = getServerTime();
    const result = new FrameBroker({ maxAge: 100 }).getFrame(camera);
    jest.advanceTimersByTime(700);
    pending[0].finish(null, frame);
    await expect(result).resolves.toEqual({ ...frame, capturedAt: requestedAt });
  });

  test('does not repeat a rejected password at once, unless the camera is connected again', async () => {
    const { camera, pending } = createCamera();
    const broker = new FrameBroker({ maxAge: 100 });
    const first = broker.getFrame(camera);
    pending[0].finish(new UnauthorizedError('401'));
    await expect(first).rejects.toThrow('401');
    jest.advanceTimersByTime(59000);
    await expect(broker.getFrame(camera)).rejects.toThrow('401');
    expect(pending).toHaveLength(1);
    jest.advanceTimersByTime(1000);
    const second = broker.getFrame(camera);
    pending[1].finish(new UnauthorizedError('401'));
    await expect(second).rejects.toThrow('401');

    camera.device = { ...camera.device };
    void broker.getFrame(camera);
    expect(pending).toHaveLength(3);
  });

  test('reports failures to everyone waiting and tries again next time', async () => {
    const { camera, pending } = createCamera();
    const onFailure = jest.fn();
    const broker = new FrameBroker({ maxAge: 100, onFailure });
    const requests = [broker.getFrame(camera), broker.getFrame(camera)];
    pending[0].finish(new Error('offline'));
    for (const request of requests) {
      await expect(request).rejects.toThrow('offline');
    }
    expect(onFailure.mock.calls).toEqual([[camera, new Error('offline')]]);

    const next = broker.getFrame(camera);
    pending[1].finish(null, { ...frame, body: Buffer.alloc(0) });
    await expect(next).rejects.toThrow('Snapshot returned no data');
  });
});

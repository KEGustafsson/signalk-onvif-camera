import { RequestError } from '../lib/modules/http-client';
import { PtzChannel, PtzError } from '../lib/ptz-channel';
import { getServerTime } from '../lib/server-clock';
import type { OnvifDeviceLike } from '../lib/types';

type Finish = (error: Error | null) => void;

class StubPtzDevice {
  public services: { ptz: object | null } = { ptz: {} };
  public profile: string | null = 'main';
  public pending: Finish[] = [];

  constructor(private readonly sent: unknown[], private readonly name = '') {}

  public getCurrentProfile(): { token: string } | null {
    return this.profile ? { token: this.profile } : null;
  }

  public ptzMove(params: { speed?: { x?: number; z?: number }; profileToken: string; includeZoom: boolean }, finish: Finish): void {
    this.sent.push(`${this.name}move ${params.speed?.x ?? 0} ${params.speed?.z ?? 0}${params.includeZoom ? ' zoom' : ''} ${params.profileToken}`);
    this.pending.push(finish);
  }

  public ptzStop(finish: Finish, profileToken: string): void {
    this.sent.push(`${this.name}stop ${profileToken}`);
    this.pending.push(finish);
  }

  public ptzHome(speed: number | undefined, finish: Finish): void {
    this.sent.push(`${this.name}home ${speed}`);
    this.pending.push(finish);
  }
}

describe('PtzChannel', () => {
  let sent: string[];
  let device: StubPtzDevice;
  let connect: jest.Mock<Promise<void>, []>;
  let onSuccess: jest.Mock;
  let onFailure: jest.Mock;
  let channel: PtzChannel;

  const move = (x: number, z = 0): Promise<void> => channel.move({ speed: { x, z }, timeout: 30 });

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  }

  async function finish(error: Error | null = null): Promise<void> {
    await settle();
    device.pending.shift()?.(error);
    await settle();
  }

  beforeEach(() => {
    sent = [];
    device = new StubPtzDevice(sent);
    connect = jest.fn(() => Promise.resolve());
    onSuccess = jest.fn();
    onFailure = jest.fn();
    channel = new PtzChannel({ getDevice: () => device as unknown as OnvifDeviceLike, connect, onSuccess, onFailure });
  });

  test('sends one command at a time', async () => {
    const results = [move(1)];
    await settle();
    results.push(channel.stop(), channel.home(0.5));
    expect(sent).toEqual(['move 1 0 main']);
    await finish();
    expect(sent).toEqual(['move 1 0 main', 'stop main']);
    await finish();
    await finish();
    expect(sent).toEqual(['move 1 0 main', 'stop main', 'home 0.5']);
    await Promise.all(results);
    expect(onSuccess).toHaveBeenCalledTimes(3);
  });

  test('replaces moves that are waiting, and tells those who sent them', async () => {
    const first = move(0.1);
    await settle();
    const outdated = [move(0.2), move(0.3)].map((result) => expect(result).rejects.toMatchObject({ reason: 'replaced' }));
    const latest = expect(move(0.4)).rejects.toThrow('refused');
    await finish();
    await first;
    await finish(new Error('refused'));
    expect(sent).toEqual(['move 0.1 0 main', 'move 0.4 0 main']);
    await Promise.all([...outdated, latest]);
  });

  test('lets a stop replace everything that is waiting', async () => {
    void move(0.1);
    await settle();
    const replaced = [move(0.2), channel.home()].map((result) => expect(result).rejects.toMatchObject({ reason: 'replaced' }));
    const stops = [channel.stop(), channel.stop()];
    await finish();
    await finish();
    await Promise.all([...replaced, ...stops]);
    expect(sent).toEqual(['move 0.1 0 main', 'stop main']);
  });

  test('keeps a waiting stop when a new move follows, as that may fail', async () => {
    void move(0.1);
    await settle();
    void channel.stop();
    void move(0.2);
    await finish();
    await finish();
    await finish();
    expect(sent).toEqual(['move 0.1 0 main', 'stop main', 'move 0.2 0 main']);
  });

  test('stops at once while a move is still waiting for a connection', async () => {
    connect.mockReturnValue(new Promise(() => undefined));
    const replaced = expect(move(1)).rejects.toMatchObject({ reason: 'replaced' });
    await settle();
    const stopped = channel.stop();
    await finish();
    await Promise.all([replaced, stopped]);
    expect(sent).toEqual(['stop main']);
  });

  test('connects before stopping only when that is unavoidable', async () => {
    device.services.ptz = null;
    connect.mockImplementation(async () => {
      device.services.ptz = {};
    });
    const result = channel.stop();
    await finish();
    await result;
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['stop main']);
  });

  test('stops a movement with its own profile, also after reconnecting', async () => {
    void move(1);
    await finish();
    device = new StubPtzDevice(sent, 'new ');
    device.profile = 'sub';
    void channel.stop();
    await finish();
    void channel.stop();
    await finish();
    expect(sent).toEqual(['move 1 0 main', 'new stop main', 'new stop sub']);
  });

  test('ends a zoom explicitly, and remembers a move whose answer was lost', async () => {
    void move(0, 1).catch(() => undefined);
    await finish(new RequestError('timed out', true));
    void move(1);
    await finish();
    void move(1);
    await finish();
    expect(sent).toEqual(['move 0 1 main', 'move 1 0 zoom main', 'move 1 0 main']);
  });

  test('reports commands that the camera refuses', async () => {
    const result = expect(channel.stop()).rejects.toThrow('refused');
    await finish(new Error('refused'));
    await result;
    expect(onFailure.mock.calls).toEqual([[new Error('refused')]]);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  test('sends nothing but stops once it is closed', async () => {
    let finishConnecting: () => void = () => undefined;
    connect.mockImplementation(() => new Promise((resolve) => { finishConnecting = resolve; }));
    const waiting = expect(move(1)).rejects.toMatchObject({ reason: 'closed' });
    await settle();
    channel.close();
    await waiting;
    await expect(channel.home()).rejects.toMatchObject({ reason: 'closed' });
    finishConnecting();
    await settle();
    expect(sent).toEqual([]);
    const stopped = channel.stop();
    await finish();
    await stopped;
    expect(sent).toEqual(['stop main']);
  });

  test('explains why a command cannot be sent', async () => {
    device.profile = null;
    await expect(move(1)).rejects.toMatchObject({ reason: 'no-profile' });
    device.services.ptz = null;
    await expect(channel.home()).rejects.toMatchObject({ reason: 'unsupported' });
    connect.mockRejectedValue(new Error('offline'));
    await expect(move(1)).rejects.toEqual(new PtzError('offline', 'unreachable'));
    expect(sent).toEqual([]);
  });

  describe('stopPersistently', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test('tries again until it succeeds', async () => {
      const result = channel.stopPersistently(getServerTime() + 30000);
      await finish(new Error('lost'));
      await jest.advanceTimersByTimeAsync(1000);
      await finish();
      await result;
      expect(sent).toEqual(['stop main', 'stop main']);
    });

    test('gives up when the movement is over', async () => {
      const result = expect(channel.stopPersistently(getServerTime() + 1500)).rejects.toThrow('lost');
      await finish(new Error('lost'));
      await jest.advanceTimersByTimeAsync(1000);
      await finish(new Error('lost'));
      await result;
      expect(sent).toHaveLength(2);
    });

    test('leaves the camera to someone who takes over', async () => {
      const result = channel.stopPersistently(getServerTime() + 30000);
      await finish(new Error('lost'));
      void move(1);
      await finish();
      await jest.advanceTimersByTimeAsync(5000);
      await result;
      expect(sent).toEqual(['stop main', 'move 1 0 main']);
    });

    test('waits for the outcome of what someone else has sent', async () => {
      const result = channel.stopPersistently(getServerTime() + 30000);
      await finish(new Error('lost'));
      const taking = move(1);
      await jest.advanceTimersByTimeAsync(5000);
      expect(sent).toEqual(['stop main', 'move 1 0 main']);
      await finish();
      await Promise.all([taking, result]);
      expect(sent).toHaveLength(2);
    });

    test('gives up when it is no longer wanted', async () => {
      let isObsolete = false;
      const result = channel.stopPersistently(getServerTime() + 30000, () => isObsolete);
      await finish(new Error('lost'));
      isObsolete = true;
      await jest.advanceTimersByTimeAsync(5000);
      await result;
      expect(sent).toEqual(['stop main']);
    });

    test('goes on when the camera refuses what someone else has sent', async () => {
      const result = channel.stopPersistently(getServerTime() + 30000);
      await finish(new Error('lost'));
      const refused = expect(move(1)).rejects.toThrow('refused');
      await finish(new Error('refused'));
      await refused;
      await jest.advanceTimersByTimeAsync(1000);
      await finish();
      await result;
      expect(sent).toEqual(['stop main', 'move 1 0 main', 'stop main']);
    });
  });
});

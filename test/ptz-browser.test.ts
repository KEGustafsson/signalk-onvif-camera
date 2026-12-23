import { getJoystickVelocity, getKeyVelocity, getPadVelocity, getPinchVelocity, isPtzKey, JOYSTICK_RADIUS, PtzDriver } from '../src/ptz';
import type { PtzVelocity } from '../src/ptz';

describe('getPadVelocity', () => {
  const rect = { left: 100, top: 100, width: 200, height: 200 };

  test.each([
    ['the center', 200, 200, 0, 0],
    ['the right edge', 300, 200, 1, 0],
    ['half way up', 200, 150, 0, 0.5],
    ['the far left, outside the pad', -500, 200, -1, 0],
    ['a corner', 300, 100, Math.SQRT1_2, Math.SQRT1_2]
  ])('translates %s', (_name, clientX, clientY, x, y) => {
    const velocity = getPadVelocity(clientX, clientY, rect);
    expect(velocity.x).toBeCloseTo(x);
    expect(velocity.y).toBeCloseTo(y);
    expect(velocity.z).toBe(0);
  });

  test('tolerates an invisible pad', () => {
    expect(getPadVelocity(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0, z: 0 });
  });
});

describe('getJoystickVelocity', () => {
  test('does nothing for a small movement of the finger', () => {
    expect(getJoystickVelocity(0, 0)).toEqual({ x: 0, y: 0, z: 0 });
    expect(getJoystickVelocity(6, -6)).toEqual({ x: 0, y: 0, z: 0 });
  });

  test('moves in the direction of the drag, with up being up', () => {
    const { x, y } = getJoystickVelocity(60, -60);
    expect(x).toBeGreaterThan(0);
    expect(y).toBeCloseTo(x);
  });

  test('gets faster with the distance, up to full speed', () => {
    const speeds = [20, 40, 80, JOYSTICK_RADIUS, 500].map((distance) => getJoystickVelocity(distance, 0).x);
    expect(speeds).toEqual([...speeds].sort((a, b) => a - b));
    expect(speeds[1]).toBeLessThan(0.2);
    expect(speeds.slice(-2)).toEqual([1, 1]);
  });
});

describe('getPinchVelocity', () => {
  test('zooms in when the fingers spread, and out when they close', () => {
    expect(getPinchVelocity(1.5).z).toBeGreaterThan(0);
    expect(getPinchVelocity(1 / 1.5).z).toBeCloseTo(-getPinchVelocity(1.5).z);
    expect(getPinchVelocity(8)).toEqual({ x: 0, y: 0, z: 1 });
  });

  test('ignores fingers that are merely resting', () => {
    expect(getPinchVelocity(1.03)).toEqual({ x: 0, y: 0, z: 0 });
    expect(getPinchVelocity(1)).toEqual({ x: 0, y: 0, z: 0 });
  });
});

describe('getKeyVelocity', () => {
  test('combines keys and applies the speed', () => {
    expect(getKeyVelocity(['ArrowUp', 'ArrowLeft'], 0.5)).toEqual({ x: -0.5, y: 0.5, z: 0 });
    expect(getKeyVelocity(['+', '='], 1)).toEqual({ x: 0, y: 0, z: 1 });
  });

  test('is null when nothing is left to do', () => {
    expect(getKeyVelocity([], 1)).toBeNull();
    expect(getKeyVelocity(['ArrowUp', 'ArrowDown'], 1)).toBeNull();
  });

  test('knows its keys', () => {
    expect(isPtzKey('ArrowUp')).toBe(true);
    expect(isPtzKey('a')).toBe(false);
    expect(isPtzKey('constructor')).toBe(false);
  });
});

describe('PtzDriver', () => {
  const left: PtzVelocity = { x: -1, y: 0, z: 0 };
  const right: PtzVelocity = { x: 1, y: 0, z: 0 };
  const up: PtzVelocity = { x: 0, y: 1, z: 0 };
  let commands: Array<PtzVelocity | 'stop'>;
  let finishMove: Array<(error?: Error) => void>;
  let onError: jest.Mock;
  let stopError: Error | null;
  let driver: PtzDriver;

  async function settle(error?: Error): Promise<void> {
    finishMove.shift()?.(error);
    await jest.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    jest.useFakeTimers();
    commands = [];
    finishMove = [];
    stopError = null;
    onError = jest.fn();
    driver = new PtzDriver({
      move: (velocity) => {
        commands.push(velocity);
        return new Promise((resolve, reject) => {
          finishMove.push((error) => (error ? reject(error) : resolve(true)));
        });
      },
      stop: () => {
        commands.push('stop');
        return stopError ? Promise.reject(stopError) : Promise.resolve();
      },
      onError
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('stops at once, even while the move is still being sent', () => {
    driver.setVelocity(left);
    driver.stop();
    expect(commands).toEqual([left, 'stop']);
  });

  test('sends only the latest of several changes made in the meantime', async () => {
    driver.setVelocity(left);
    driver.setVelocity(up);
    driver.setVelocity(right);
    expect(commands).toEqual([left]);
    await settle();
    expect(commands).toEqual([left, right]);
  });

  test('does not repeat itself when nothing changes', async () => {
    driver.setVelocity(left);
    await settle();
    driver.setVelocity({ ...left });
    expect(commands).toEqual([left]);
  });

  test('sends nothing more once stopped, and does not stop twice', async () => {
    driver.setVelocity(left);
    driver.setVelocity(up);
    driver.stop();
    driver.stop();
    await settle();
    await jest.advanceTimersByTimeAsync(60000);
    expect(commands).toEqual([left, 'stop']);
  });

  test('does not send a stop when nothing moves', () => {
    driver.stop();
    expect(commands).toEqual([]);
  });

  test('renews a long move before it times out', async () => {
    driver.setVelocity(left);
    await settle();
    await jest.advanceTimersByTimeAsync(6000);
    expect(commands).toEqual([left, left]);
    await settle();
    driver.stop();
    await jest.advanceTimersByTimeAsync(60000);
    expect(commands).toEqual([left, left, 'stop']);
  });

  test('counts the time from when it sent the move, not from the answer', async () => {
    driver.setVelocity(left);
    await jest.advanceTimersByTimeAsync(5000);
    await settle();
    await jest.advanceTimersByTimeAsync(999);
    expect(commands).toEqual([left]);
    await jest.advanceTimersByTimeAsync(1);
    expect(commands).toEqual([left, left]);
  });

  test('repeats a stop that has failed until it succeeds', async () => {
    driver.setVelocity(left);
    await settle();
    stopError = new Error('Not connected');
    driver.stop();
    await jest.advanceTimersByTimeAsync(2500);
    expect(commands).toEqual([left, 'stop', 'stop', 'stop']);
    expect(onError).toHaveBeenCalledWith(stopError);
    stopError = null;
    await jest.advanceTimersByTimeAsync(60000);
    expect(commands).toEqual([left, 'stop', 'stop', 'stop', 'stop']);
  });

  test('repeats a stop only for as long as the camera could still be moving', async () => {
    driver.setVelocity(left);
    await settle();
    stopError = new Error('Not connected');
    driver.stop();
    await jest.advanceTimersByTimeAsync(60000);
    expect(commands).toHaveLength(11);
  });

  test('does not repeat a stop once the user moves the camera again', async () => {
    driver.setVelocity(left);
    await settle();
    stopError = new Error('Not connected');
    driver.stop();
    await jest.advanceTimersByTimeAsync(500);
    driver.setVelocity(right);
    await settle();
    await jest.advanceTimersByTimeAsync(5000);
    expect(commands).toEqual([left, 'stop', right]);
  });

  test('goes on stopping the camera when a new move fails that should have replaced the old one', async () => {
    driver.setVelocity(left);
    await settle();
    stopError = new Error('Not connected');
    driver.stop();
    await jest.advanceTimersByTimeAsync(500);
    driver.setVelocity(right);
    stopError = null;
    await settle(new Error('Not connected'));
    expect(commands).toEqual([left, 'stop', right, 'stop']);
    // Letting go changes nothing any more.
    driver.stop();
    await jest.advanceTimersByTimeAsync(60000);
    expect(commands).toHaveLength(4);
  });

  test('reports a failed move and still stops, as an earlier one may be in effect', async () => {
    driver.setVelocity(left);
    await settle();
    driver.setVelocity(right);
    await settle(new Error('refused'));
    expect(onError).toHaveBeenCalledWith(new Error('refused'));
    driver.stop();
    expect(commands).toEqual([left, right, 'stop']);
    driver.setVelocity(up);
    expect(commands).toHaveLength(4);
  });
});

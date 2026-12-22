import { PtzOperators } from '../lib/ptz-operators';
import type { PtzCommand } from '../lib/ptz-operators';

const { RequestError } = require('../lib/modules/http-client') as typeof import('../lib/modules/http-client');

describe('PtzOperators', () => {
  let connected: Set<string>;
  let stop: jest.Mock<void, [string, number]>;
  let operators: PtzOperators<string, string>;

  interface Command {
    finish(error?: Error): Promise<void>;
  }

  function move(client: string | null, { camera = 'bow', duration = 30000 } = {}): Command {
    return run({ client, duration }, camera);
  }

  function run(command: PtzCommand<string>, camera = 'bow'): Command {
    let settle: (error?: Error) => void = () => undefined;
    const result = operators.run(camera, command, () => new Promise((resolve, reject) => {
      settle = (error) => (error ? reject(error) : resolve());
    }));
    return {
      finish: async (error) => {
        settle(error);
        await (error ? expect(result).rejects.toBe(error) : result);
      }
    };
  }

  function disconnect(client: string): void {
    connected.delete(client);
    operators.release(client);
  }

  beforeEach(() => {
    connected = new Set(['a', 'b']);
    stop = jest.fn();
    operators = new PtzOperators({ isConnected: (client) => connected.has(client), stop });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('stops the camera a departed client left moving, once', async () => {
    await move('a').finish();
    disconnect('a');
    disconnect('a');
    expect(stop.mock.calls).toEqual([['bow', expect.any(Number)]]);
  });

  test('ignores movements that have ended by themselves', async () => {
    await move('a', { duration: 0 }).finish();
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('ignores clients that have not moved the camera, or no longer do', async () => {
    await move('a').finish();
    disconnect('b');
    await run({ client: null }).finish();
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('keeps the operator responsible when a later command fails', async () => {
    await move('a').finish();
    await move('b').finish(new Error('refused'));
    disconnect('b');
    expect(stop).not.toHaveBeenCalled();
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('does not interrupt what another client has requested in the meantime', async () => {
    await move('a').finish();
    const other = move('b');
    disconnect('a');
    await other.finish();
    expect(stop).not.toHaveBeenCalled();
    disconnect('b');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('stops the camera when what another client has requested fails', async () => {
    await move('a').finish();
    const other = move('b');
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
    await other.finish(new Error('refused'));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('stops at once when the client left before its move was accepted', async () => {
    const command = move('a');
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
    await command.finish();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('assumes that a camera moves when its answer was lost', async () => {
    const lost = new RequestError('No response', true);
    await move('a').finish(lost);
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('does not rely on a stop whose answer was lost', async () => {
    await move('a').finish();
    await run({ client: null }).finish(new RequestError('No response', true));
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('allows for the longer movement when it is unknown which one is going on', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(0);
    await move('a', { duration: 300000 }).finish();
    await move('b', { duration: 1000 }).finish(new RequestError('No response', true));
    time.mockReturnValue(5000);
    disconnect('b');
    expect(stop).toHaveBeenCalledTimes(1);

    await move('a', { duration: 300000 }).finish();
    await move('a', { duration: 1000 }).finish();
    time.mockReturnValue(10000);
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('is not misled by a correction of the clock', async () => {
    await move('a').finish();
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('knows whose movement a stop would end', async () => {
    const first = move('a');
    expect(operators.isOperator('bow', 'a')).toBe(true);
    await first.finish();
    expect(operators.isOperator('bow', 'a')).toBe(true);
    expect(operators.isOperator('bow', 'b')).toBe(false);

    const second = move('b');
    expect(operators.isOperator('bow', 'a')).toBe(false);
    expect(operators.isOperator('bow', 'b')).toBe(true);
    await second.finish(new Error('refused'));
    expect(operators.isOperator('bow', 'a')).toBe(true);

    const stopping = run({ client: 'a' });
    expect(operators.isOperator('bow', 'a')).toBe(true);
    await stopping.finish();
    expect(operators.isOperator('bow', 'a')).toBe(false);
  });

  test('knows how long a client has to stay', async () => {
    const time = jest.spyOn(performance, 'now').mockReturnValue(0);
    const command = move('a', { duration: 1000 });
    time.mockReturnValue(60000); // Connecting may take long.
    expect(operators.isMoving('a')).toBe(true);
    await command.finish();
    time.mockReturnValue(60999);
    expect(operators.isMoving('a')).toBe(true);
    expect(operators.isMoving('b')).toBe(false);
    time.mockReturnValue(61000);
    expect(operators.isMoving('a')).toBe(false);
  });

  test('stops everything at the end, even with another command on its way', async () => {
    await move('a').finish();
    await move('b', { camera: 'stern' }).finish();
    const last = move('b');
    operators.releaseAll();
    expect(stop.mock.calls.map(([camera]) => camera).sort()).toEqual(['bow', 'stern']);
    connected.clear();
    await last.finish();
    expect(stop).toHaveBeenCalledTimes(3);
  });
});

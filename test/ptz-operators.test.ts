import { PtzOperators } from '../lib/ptz-operators';

const { RequestError } = require('../lib/modules/http-client') as typeof import('../lib/modules/http-client');

describe('PtzOperators', () => {
  let connected: Set<string>;
  let stop: jest.Mock<void, [string, number]>;
  let operators: PtzOperators<string, string>;

  interface Command {
    finish(error?: Error): Promise<void>;
  }

  function run(operator: string | null, { camera = 'bow', duration = 30000 } = {}): Command {
    let settle: (error?: Error) => void = () => undefined;
    const result = operators.run(camera, { operator, duration }, () => new Promise((resolve, reject) => {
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

  test('stops the camera a departed client left moving, once', async () => {
    await run('a').finish();
    disconnect('a');
    disconnect('a');
    expect(stop.mock.calls).toEqual([['bow', expect.any(Number)]]);
  });

  test('ignores movements that have ended by themselves', async () => {
    await run('a', { duration: 0 }).finish();
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('ignores clients that have not moved the camera, or no longer do', async () => {
    await run('a').finish();
    disconnect('b');
    await run(null).finish();
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('keeps the operator responsible when a later command fails', async () => {
    await run('a').finish();
    await run('b').finish(new Error('refused'));
    disconnect('b');
    expect(stop).not.toHaveBeenCalled();
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('does not interrupt what another client has requested in the meantime', async () => {
    await run('a').finish();
    const other = run('b');
    disconnect('a');
    await other.finish();
    expect(stop).not.toHaveBeenCalled();
    disconnect('b');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('stops the camera when what another client has requested fails', async () => {
    await run('a').finish();
    const other = run('b');
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
    await other.finish(new Error('refused'));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('stops at once when the client left before its move was accepted', async () => {
    const move = run('a');
    disconnect('a');
    expect(stop).not.toHaveBeenCalled();
    await move.finish();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('assumes that a camera moves when its answer was lost', async () => {
    const lost = new RequestError('No response', true);
    await run('a').finish(lost);
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('does not rely on a stop whose answer was lost', async () => {
    await run('a').finish();
    await run(null).finish(new RequestError('No response', true));
    disconnect('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('stops everything at the end, even with another command on its way', async () => {
    await run('a').finish();
    await run('b', { camera: 'stern' }).finish();
    const last = run('b');
    operators.releaseAll();
    expect(stop.mock.calls.map(([camera]) => camera).sort()).toEqual(['bow', 'stern']);
    connected.clear();
    await last.finish();
    expect(stop).toHaveBeenCalledTimes(3);
  });
});

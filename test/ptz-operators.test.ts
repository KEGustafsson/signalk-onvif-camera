import { PtzOperators } from '../lib/ptz-operators';

describe('PtzOperators', () => {
  let connected: Set<string>;
  let stop: jest.Mock<void, [string]>;
  let operators: PtzOperators<string, string>;

  function move(client: string, duration = 30000): () => void {
    return operators.issue('bow', { operator: client, duration });
  }

  beforeEach(() => {
    connected = new Set(['a', 'b']);
    stop = jest.fn();
    operators = new PtzOperators({ isConnected: (client) => connected.has(client), stop });
  });

  test('stops the camera a departed client left moving, once', () => {
    move('a')();
    operators.release('a');
    operators.release('a');
    expect(stop.mock.calls).toEqual([['bow']]);
  });

  test('ignores movements that have ended by themselves', () => {
    move('a', 0)();
    operators.release('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('keeps the operator responsible when a later command fails', () => {
    move('a')();
    move('b');
    operators.release('b');
    expect(stop).not.toHaveBeenCalled();
    operators.release('a');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('goes by the order in which commands were issued, not completed', () => {
    const acceptMove = move('a');
    const acceptOther = operators.issue('bow', { operator: null });
    acceptOther();
    acceptMove();
    operators.release('a');
    expect(stop).not.toHaveBeenCalled();
  });

  test('stops at once when the client left before its move was accepted', () => {
    const accept = move('a');
    connected.delete('a');
    operators.release('a');
    expect(stop).not.toHaveBeenCalled();
    accept();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('releases all clients', () => {
    move('a')();
    operators.issue('stern', { operator: 'b', duration: 30000 })();
    operators.releaseAll();
    expect(stop.mock.calls.flat().sort()).toEqual(['bow', 'stern']);
  });
});

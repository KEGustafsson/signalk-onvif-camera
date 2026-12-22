import { CameraMovers } from '../lib/camera-movers';

describe('CameraMovers', () => {
  let movers: CameraMovers<string>;

  beforeEach(() => {
    movers = new CameraMovers();
  });

  function getMovers(): string[] {
    return ['a', 'b'].filter((client) => movers.isMover('bow', client));
  }

  test('knows who has moved a camera last', () => {
    expect(getMovers()).toEqual([]);
    movers.begin('bow', 'a')(true);
    movers.begin('stern', 'b')(true);
    expect(getMovers()).toEqual(['a']);
    movers.begin('bow', 'b')(true);
    expect(getMovers()).toEqual(['b']);
    movers.begin('bow', null)(true);
    expect(getMovers()).toEqual([]);
  });

  test('is not changed by commands that the camera refuses', () => {
    movers.begin('bow', 'a')(true);
    movers.begin('bow', 'b')(false);
    movers.begin('bow', null)(false);
    expect(getMovers()).toEqual(['a']);
  });

  test('includes a client whose movement has not been answered yet', () => {
    movers.begin('bow', 'a')(true);
    const finish = movers.begin('bow', 'b');
    expect(getMovers()).toEqual(['a', 'b']);
    finish(false);
    expect(getMovers()).toEqual(['a']);
  });

  test('no longer includes it once a later command of someone else was accepted', () => {
    const finish = movers.begin('bow', 'a');
    movers.begin('bow', 'b')(true);
    expect(getMovers()).toEqual(['b']);
    finish(true);
    expect(getMovers()).toEqual(['b']);
  });

  test('ignores the late answer to a movement that has been stopped', () => {
    const finish = movers.begin('bow', 'a');
    movers.begin('bow', null)(true);
    expect(getMovers()).toEqual([]);
    finish(true);
    expect(getMovers()).toEqual([]);
  });

  test('forgets a client that is gone, even if a camera answers it later', () => {
    movers.begin('bow', 'a')(true);
    const finish = movers.begin('bow', 'a');
    movers.forget('a');
    expect(getMovers()).toEqual([]);
    finish(true);
    expect(getMovers()).toEqual([]);
  });
});

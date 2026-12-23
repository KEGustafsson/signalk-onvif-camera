import { getCameraChanges, isAccessChanged } from '../src/camera-changes';
import { getColorMode, toggleColorMode } from '../src/color-mode';
import { FULL_VIEW, getContainedExtent, MAX_SCALE, pan, toTransform, zoomAt } from '../src/digital-zoom';
import { getFreshness } from '../src/freshness';
import { getTileLayout } from '../src/layout';
import { splitPresets } from '../src/presets';
import { ServerClock } from '../src/server-clock';

describe('getFreshness', () => {
  const now = 10_000_000;

  test.each([
    ['live', 'Live', 0],
    ['live', 'Live', 2900],
    ['live', '4 s old', 4000],
    ['delayed', '5 s old', 5000],
    ['lost', 'No picture for 15 s', 15_000],
    ['lost', 'No picture for 2 min', 150_000],
    ['lost', 'No picture for 2 h', 7_300_000]
  ])('is %s (%s) after %i ms', (freshness, label, age) => {
    expect(getFreshness(now - age, 1000, now)).toEqual({ freshness, label });
  });

  test('does not worry about a camera that is only asked rarely, but tells the age', () => {
    expect(getFreshness(now - 12_000, 5000, now)).toEqual({ freshness: 'live', label: '12 s old' });
  });

  test('is waiting before the first picture', () => {
    expect(getFreshness(null, 1000).freshness).toBe('waiting');
  });
});

describe('color mode', () => {
  test('follows Signal K by default', () => {
    expect(getColorMode('auto', 'night')).toBe('night');
    expect(getColorMode('auto', 'day')).toBe('day');
    expect(getColorMode('auto', null)).toBe('day');
  });

  test('can be switched by hand', () => {
    expect(getColorMode('night', 'day')).toBe('night');
    expect(toggleColorMode('auto', 'day')).toBe('night');
    expect(toggleColorMode('auto', 'night')).toBe('day');
  });

  test('follows Signal K again once the choice agrees with it', () => {
    expect(toggleColorMode('night', 'day')).toBe('auto');
    expect(toggleColorMode('day', 'night')).toBe('auto');
    expect(toggleColorMode('night', 'night')).toBe('day');
  });
});

describe('getTileLayout', () => {
  test.each([
    ['one camera', 1, 1200, 700, 1, 1200],
    ['one on a very wide screen', 1, 2000, 450, 1, 800],
    ['two on a wide screen', 2, 1200, 400, 2, 594],
    ['two on an upright phone', 2, 390, 700, 1, 390],
    ['four on a chart plotter', 4, 1200, 700, 2, 594],
    ['four when a message takes some height', 4, 1200, 612, 2, 533],
    ['six on a wide screen', 6, 1200, 500, 3, 392],
    ['four on an upright phone', 4, 390, 700, 1, 295],
    ['four on a small phone, which scrolls', 4, 390, 600, 1, 390],
    ['many on a tablet, which scrolls', 40, 800, 600, 3, 258],
    ['none', 0, 1200, 700, 1, 1200]
  ])('fits %s', (_name, count, width, height, columns, tileWidth) => {
    expect(getTileLayout(count, width, height)).toEqual({ columns, tileWidth });
  });
});

describe('digital zoom', () => {
  test('keeps the point under the pointer in place', () => {
    const view = zoomAt(FULL_VIEW, 2, 0.25, -0.1);
    expect(view.scale).toBe(2);
    // The point at p of the picture is displayed at p * scale + offset.
    expect(0.25 * view.scale + view.x).toBeCloseTo(0.25);
    expect(-0.1 * view.scale + view.y).toBeCloseTo(-0.1);
  });

  test('never shows less than the picture, nor beyond its edges', () => {
    expect(zoomAt(FULL_VIEW, 0.5, 0.3, 0.3)).toEqual(FULL_VIEW);
    expect(zoomAt(FULL_VIEW, 100, 0, 0).scale).toBe(MAX_SCALE);
    expect(pan(FULL_VIEW, 1, 1)).toEqual(FULL_VIEW);
    expect(pan(zoomAt(FULL_VIEW, 2, 0, 0), 5, -5)).toEqual({ scale: 2, x: 0.5, y: -0.5 });
  });

  test('never shows more of the bars beside a picture of another shape than it has to', () => {
    const extent = getContainedExtent({ width: 1920, height: 1080 }, { width: 1000, height: 1000 });
    expect(extent).toEqual({ width: 1, height: 0.5625 });
    // Twice as large, the picture is just a little higher than the view.
    expect(pan(zoomAt(FULL_VIEW, 2, 0, 0, extent), 5, 5, extent)).toEqual({ scale: 2, x: 0.5, y: 0.0625 });
    // It still fits in, so it stays in the middle.
    expect(zoomAt(FULL_VIEW, 1.5, 0.4, 0.4, extent)).toMatchObject({ y: 0 });
    expect(getContainedExtent({ width: 600, height: 800 }, { width: 800, height: 600 })).toEqual({ width: 0.5625, height: 1 });
    expect(getContainedExtent({ width: 0, height: 0 }, { width: 800, height: 600 })).toEqual({ width: 1, height: 1 });
  });

  test('is undone by zooming out again', () => {
    expect(zoomAt(zoomAt(FULL_VIEW, 4, 0.4, 0.4), 0.25, -0.2, 0)).toEqual(FULL_VIEW);
    expect(toTransform(FULL_VIEW)).toBe('none');
    expect(toTransform({ scale: 2, x: 0.25, y: 0 })).toBe('translate(25.000%, 0.000%) scale(2.0000)');
  });
});

describe('splitPresets', () => {
  const toPresets = (names: string[]) => names.map((name, index) => ({ token: String(index + 1), name }));
  const namesOf = (presets: Array<{ name: string }>): string[] => presets.map(({ name }) => name);

  test('features the positions that somebody has named', () => {
    const { featured, others } = splitPresets(toPresets(['Preset 1', 'Dock lines', 'preset_3', '4', 'Anchor']));
    expect(namesOf(featured)).toEqual(['Dock lines', 'Anchor']);
    expect(namesOf(others)).toEqual(['Preset 1', 'preset_3', '4']);
  });

  test('features unnamed positions only when there are few', () => {
    expect(splitPresets(toPresets(['1', '2'])).featured).toHaveLength(2);
    const many = splitPresets(toPresets(Array.from({ length: 256 }, (_item, index) => `Preset ${index + 1}`)));
    expect(many.featured).toEqual([]);
    expect(many.others).toHaveLength(256);
  });

  test('has no use for a long row of positions', () => {
    const { featured, others } = splitPresets(toPresets(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
    expect(featured).toHaveLength(6);
    expect(others).toHaveLength(1);
  });
});

describe('ServerClock', () => {
  test('translates the time of the server', () => {
    const clock = new ServerClock();
    expect(clock.toLocal(5000)).toBeNull();
    clock.addSample(1000, 1100, 501_050);
    expect(clock.toLocal(501_050)).toBe(1050);
    clock.reset();
    expect(clock.toLocal(5000)).toBeNull();
  });

  test('trusts quick answers more than slow ones', () => {
    const clock = new ServerClock();
    clock.addSample(0, 4000, 500_100);
    clock.addSample(10_000, 10_020, 510_010);
    clock.addSample(20_000, 25_000, 520_050);
    expect(clock.toLocal(500_000)).toBe(0);
  });

  test('notices when a clock has been changed', () => {
    const clock = new ServerClock();
    clock.addSample(0, 10, 500_005);
    clock.addSample(3_600_000, 3_600_100, 500_050);
    expect(clock.toLocal(500_050)).toBe(3_600_050);
  });
});

describe('isAccessChanged', () => {
  test('is about what it takes to reach the camera, not its name', () => {
    const camera = { settings: { name: 'Bow', userName: 'onvif', hasPassword: true } };
    expect(isAccessChanged(camera, { address: '10.0.0.1', name: 'Anchor' })).toBe(false);
    expect(isAccessChanged(camera, { address: '10.0.0.1', pass: 'new' })).toBe(true);
    expect(isAccessChanged(camera, { address: '10.0.0.1', user: '' })).toBe(true);
    expect(isAccessChanged(null, { address: '10.0.0.1', name: 'Anchor' })).toBe(true);
  });
});

describe('getCameraChanges', () => {
  const fields = { address: ' 10.0.0.1 ', name: '', user: '', pass: '' };
  const settings = { name: 'Bow', userName: 'onvif', hasPassword: true };

  test('leaves out what has not been touched', () => {
    expect(getCameraChanges(null, fields)).toEqual({ address: '10.0.0.1' });
    expect(getCameraChanges({ settings }, { ...fields, name: 'Bow', user: 'onvif' })).toEqual({ address: '10.0.0.1' });
  });

  test.each([
    ['a new name', { name: ' Stern ', user: 'onvif' }, { name: 'Stern' }],
    ['a removed name', { name: '', user: 'onvif' }, { name: '' }],
    ['a new password', { name: 'Bow', user: 'onvif', pass: 'x' }, { pass: 'x' }],
    ['another user without a password', { name: 'Bow', user: 'guest' }, { user: 'guest', pass: '' }],
    ['the default user', { name: 'Bow', user: '' }, { user: '', pass: '' }]
  ])('sends %s', (_name, changed, expected) => {
    expect(getCameraChanges({ settings }, { ...fields, ...changed })).toEqual({ address: '10.0.0.1', ...expected });
  });
});

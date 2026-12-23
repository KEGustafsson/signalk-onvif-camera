import { GestureRecognizer } from '../src/gestures';
import type { GestureHandlers } from '../src/gestures';

describe('GestureRecognizer', () => {
  let events: Array<[name: string, ...values: number[]]>;
  let recognizer: GestureRecognizer;

  beforeEach(() => {
    events = [];
    const record = (name: string) => (...values: number[]): void => {
      events.push([name, ...values]);
    };
    const handlers: GestureHandlers = {
      onTap: record('tap'),
      onDoubleTap: record('double tap'),
      onDragStart: record('drag start'),
      onDrag: record('drag'),
      onDragEnd: record('drag end'),
      onPinchStart: record('pinch start'),
      onPinch: record('pinch'),
      onPinchEnd: record('pinch end')
    };
    recognizer = new GestureRecognizer(handlers);
  });

  test('recognizes a tap despite a trembling finger', () => {
    recognizer.press(1, 100, 100);
    recognizer.move(1, 103, 102);
    recognizer.release(1, 0);
    expect(events).toEqual([['tap', 100, 100]]);
  });

  test('tells a double tap from two taps', () => {
    [0, 200, 400, 1000].forEach((time) => {
      recognizer.press(1, 100, 100);
      recognizer.release(1, time);
    });
    expect(events.map(([name]) => name)).toEqual(['tap', 'double tap', 'tap', 'tap']);
  });

  test('does not take taps in different places for a double tap', () => {
    recognizer.press(1, 100, 100);
    recognizer.release(1, 0);
    recognizer.press(1, 300, 100);
    recognizer.release(1, 100);
    expect(events.map(([name]) => name)).toEqual(['tap', 'tap']);
  });

  test('reports a drag relative to where it began', () => {
    recognizer.press(1, 100, 100);
    recognizer.move(1, 120, 100);
    recognizer.move(1, 130, 90);
    recognizer.release(1);
    expect(events).toEqual([
      ['drag start', 100, 100],
      ['drag', 20, 0, 20, 0],
      ['drag', 30, -10, 10, -10],
      ['drag end']
    ]);
  });

  test('ends a drag when a second finger starts a pinch', () => {
    recognizer.press(1, 100, 100);
    recognizer.move(1, 200, 100);
    recognizer.press(2, 300, 100);
    recognizer.move(2, 400, 100);
    expect(events.slice(2)).toEqual([
      ['drag end'],
      ['pinch start'],
      ['pinch', 2, 2, 300, 100]
    ]);
  });

  test('does not steer with the finger that remains after a pinch', () => {
    recognizer.press(1, 100, 100);
    recognizer.press(2, 200, 100);
    recognizer.release(2);
    events = [];
    recognizer.move(1, 300, 300);
    recognizer.release(1);
    expect(events).toEqual([]);
    recognizer.press(1, 0, 0);
    recognizer.release(1);
    expect(events).toEqual([['tap', 0, 0]]);
  });

  test('ends what is going on when the system takes over the pointer', () => {
    recognizer.press(1, 100, 100);
    recognizer.move(1, 200, 100);
    recognizer.cancel();
    recognizer.move(1, 300, 100);
    recognizer.release(1);
    expect(events.map(([name]) => name)).toEqual(['drag start', 'drag', 'drag end']);

    events = [];
    recognizer.press(1, 100, 100);
    recognizer.press(2, 200, 100);
    recognizer.cancel();
    expect(events.map(([name]) => name)).toEqual(['pinch start', 'pinch end']);
  });

  test('ignores a pointer that was not pressed here', () => {
    recognizer.move(1, 200, 100);
    recognizer.release(1);
    recognizer.cancel();
    expect(events).toEqual([]);
  });
});

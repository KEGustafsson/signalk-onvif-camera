/**
 * Replaces the clock behind getServerTime(). Unlike jest.spyOn(), this also works
 * on Node.js 18, where performance.now() is read-only.
 * @param now returns the time in milliseconds, given the real one
 * @returns a function that brings the real clock back
 */
export function mockClock(now: (real: number) => number): () => void {
  const original = Object.getOwnPropertyDescriptor(performance, 'now');
  const readClock = performance.now.bind(performance);
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => now(readClock()) });
  return () => {
    if (original) {
      Object.defineProperty(performance, 'now', original);
    } else {
      Reflect.deleteProperty(performance, 'now');
    }
  };
}

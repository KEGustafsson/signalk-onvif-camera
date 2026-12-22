const ORIGIN = performance.timeOrigin;

/**
 * The current time in milliseconds, for telling how long something takes or how
 * old it is. Unlike Date.now(), it never jumps: small computers without a clock
 * of their own start with a wrong time and correct it once they are online.
 */
export function getServerTime(): number {
  return Math.round(ORIGIN + performance.now());
}

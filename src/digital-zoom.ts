/**
 * Magnifies a part of the picture, for cameras that cannot move by themselves.
 * Offsets are fractions of the size of the unmagnified view.
 */

export interface View {
  scale: number;
  x: number;
  y: number;
}

export const FULL_VIEW: View = { scale: 1, x: 0, y: 0 };
export const MAX_SCALE = 8;

function limit(value: number, bound: number): number {
  return Math.min(bound, Math.max(-bound, value)) || 0;
}

function constrain({ scale, x, y }: View): View {
  const bound = (scale - 1) / 2;
  return { scale, x: limit(x, bound), y: limit(y, bound) };
}

/** Changes the magnification, keeping the point (fractions from the center) in place. */
export function zoomAt(view: View, factor: number, pointX: number, pointY: number): View {
  const scale = Math.min(MAX_SCALE, Math.max(1, view.scale * factor));
  const ratio = scale / view.scale;
  return constrain({
    scale,
    x: pointX - (pointX - view.x) * ratio,
    y: pointY - (pointY - view.y) * ratio
  });
}

export function pan(view: View, x: number, y: number): View {
  return constrain({ scale: view.scale, x: view.x + x, y: view.y + y });
}

export function toTransform({ scale, x, y }: View): string {
  return scale === 1 ? 'none' : `translate(${(x * 100).toFixed(3)}%, ${(y * 100).toFixed(3)}%) scale(${scale.toFixed(4)})`;
}

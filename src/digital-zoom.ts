/**
 * Magnifies a part of the picture, for cameras that cannot move by themselves.
 * Offsets are fractions of the size of the unmagnified view.
 */

/** The part of the view that the picture takes up, which may have another shape. */
export interface Extent {
  width: number;
  height: number;
}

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

const FULL_EXTENT: Extent = { width: 1, height: 1 };

/** The extent of a picture that is as large as possible without being cut off. */
export function getContainedExtent(picture: Extent, view: Extent): Extent {
  const ratio = (picture.width / picture.height) / (view.width / view.height);
  // Not a number, or infinite, as long as either of them has no size.
  return ratio > 0 && Number.isFinite(ratio) ? { width: Math.min(1, ratio), height: Math.min(1, 1 / ratio) } : FULL_EXTENT;
}

/** Keeps the picture in the middle where it is smaller than the view, and its edges out of the view elsewhere. */
function constrain({ scale, x, y }: View, { width, height }: Extent): View {
  const getBound = (size: number): number => Math.max(0, (scale * size - 1) / 2);
  return { scale, x: limit(x, getBound(width)), y: limit(y, getBound(height)) };
}

/** Changes the magnification, keeping the point (fractions from the center) in place. */
export function zoomAt(view: View, factor: number, pointX: number, pointY: number, extent = FULL_EXTENT): View {
  const scale = Math.min(MAX_SCALE, Math.max(1, view.scale * factor));
  const ratio = scale / view.scale;
  return constrain({
    scale,
    x: pointX - (pointX - view.x) * ratio,
    y: pointY - (pointY - view.y) * ratio
  }, extent);
}

export function pan(view: View, x: number, y: number, extent = FULL_EXTENT): View {
  return constrain({ scale: view.scale, x: view.x + x, y: view.y + y }, extent);
}

export function toTransform({ scale, x, y }: View): string {
  return scale === 1 ? 'none' : `translate(${(x * 100).toFixed(3)}%, ${(y * 100).toFixed(3)}%) scale(${scale.toFixed(4)})`;
}

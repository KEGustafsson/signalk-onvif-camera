/**
 * Recognizes taps, drags and pinches from pointer events. Works the same for
 * mouse, touch and pen.
 */

export interface GestureHandlers {
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
  onDragStart(x: number, y: number): void;
  /** @param x total horizontal distance since the start, @param stepX since the last event */
  onDrag(x: number, y: number, stepX: number, stepY: number): void;
  onDragEnd(): void;
  onPinchStart(): void;
  /** @param scale total change since the start, @param step since the last event */
  onPinch(scale: number, step: number, centerX: number, centerY: number): void;
  onPinchEnd(): void;
}

interface Point {
  x: number;
  y: number;
}

const DRAG_THRESHOLD = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DISTANCE = 32;

function getDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export class GestureRecognizer {
  private readonly pointers = new Map<number, Point>();
  private start: Point = { x: 0, y: 0 };
  private last: Point = { x: 0, y: 0 };
  private pinchStart = 1;
  private pinchLast = 1;
  // After a pinch, the remaining finger does nothing until it is lifted.
  private phase: 'none' | 'pressed' | 'dragging' | 'pinching' | 'done' = 'none';
  private lastTap: (Point & { at: number }) | null = null;

  constructor(private readonly handlers: GestureHandlers) {}

  public press(id: number, x: number, y: number): void {
    this.pointers.set(id, { x, y });
    if (this.pointers.size === 1) {
      this.phase = 'pressed';
      this.start = { x, y };
      this.last = this.start;
    } else if (this.pointers.size === 2) {
      this.endDrag();
      this.phase = 'pinching';
      this.pinchStart = this.getSpan();
      this.pinchLast = this.pinchStart;
      this.handlers.onPinchStart();
    }
  }

  public move(id: number, x: number, y: number): void {
    if (!this.pointers.has(id)) {
      return;
    }
    this.pointers.set(id, { x, y });
    if (this.phase === 'pinching') {
      const span = this.getSpan();
      const [a, b] = Array.from(this.pointers.values());
      this.handlers.onPinch(span / this.pinchStart, span / this.pinchLast, (a.x + b.x) / 2, (a.y + b.y) / 2);
      this.pinchLast = span;
      return;
    }
    if (this.phase === 'pressed' && getDistance(this.start, { x, y }) >= DRAG_THRESHOLD) {
      this.phase = 'dragging';
      this.handlers.onDragStart(this.start.x, this.start.y);
    }
    if (this.phase === 'dragging') {
      this.handlers.onDrag(x - this.start.x, y - this.start.y, x - this.last.x, y - this.last.y);
      this.last = { x, y };
    }
  }

  public release(id: number, now = Date.now()): void {
    if (!this.pointers.delete(id)) {
      return;
    }
    if (this.phase === 'pinching') {
      this.phase = 'done';
      this.handlers.onPinchEnd();
    } else if (this.phase === 'pressed') {
      this.tap(now);
    }
    this.endDrag();
    if (this.pointers.size === 0) {
      this.phase = 'none';
    }
  }

  /** Ends everything without a tap, e.g. when the system takes over the pointer. */
  public cancel(): void {
    if (this.phase === 'pinching') {
      this.handlers.onPinchEnd();
    }
    this.endDrag();
    this.pointers.clear();
    this.phase = 'none';
  }

  private tap(now: number): void {
    const { x, y } = this.start;
    if (this.lastTap && now - this.lastTap.at < DOUBLE_TAP_MS && getDistance(this.lastTap, this.start) < DOUBLE_TAP_DISTANCE) {
      this.lastTap = null;
      this.handlers.onDoubleTap(x, y);
    } else {
      this.lastTap = { x, y, at: now };
      this.handlers.onTap(x, y);
    }
  }

  private endDrag(): void {
    if (this.phase === 'dragging') {
      this.phase = 'done';
      this.handlers.onDragEnd();
    }
  }

  private getSpan(): number {
    const [a, b] = Array.from(this.pointers.values());
    return Math.max(1, getDistance(a, b));
  }
}

/** @returns a function that ends the current gesture */
export function attachGestures(element: HTMLElement, handlers: GestureHandlers): () => void {
  const recognizer = new GestureRecognizer(handlers);
  element.addEventListener('pointerdown', (event) => {
    // Buttons on top of the element work by themselves.
    if (event.button !== 0 || (event.target instanceof Element && event.target.closest('a, button'))) {
      return;
    }
    // Keeps events coming when the pointer leaves the element, so that letting
    // go always ends the gesture.
    element.setPointerCapture(event.pointerId);
    recognizer.press(event.pointerId, event.clientX, event.clientY);
  });
  element.addEventListener('pointermove', (event) => recognizer.move(event.pointerId, event.clientX, event.clientY));
  element.addEventListener('pointerup', (event) => recognizer.release(event.pointerId));
  const cancel = (): void => recognizer.cancel();
  element.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);
  return cancel;
}

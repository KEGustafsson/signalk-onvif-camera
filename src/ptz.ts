export interface PtzVelocity {
  x: number;
  y: number;
  z: number;
}

export interface PadRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The direction and speed for a point on the round PTZ pad. */
export function getPadVelocity(clientX: number, clientY: number, rect: PadRect): PtzVelocity {
  const radius = Math.max(rect.width, rect.height) / 2;
  if (radius <= 0) {
    return { x: 0, y: 0, z: 0 };
  }
  const x = (clientX - rect.left) / radius - 1;
  const y = 1 - (clientY - rect.top) / radius;
  // Points outside the circle mean full speed in their direction.
  const scale = Math.max(Math.hypot(x, y), 1);
  return { x: x / scale, y: y / scale, z: 0 };
}

const JOYSTICK_DEAD_ZONE = 10;
/** The distance in pixels at which the joystick reaches full speed. */
export const JOYSTICK_RADIUS = 110;
const PINCH_DEAD_ZONE = 0.1;

/** The velocity for dragging the picture by a distance in pixels. */
export function getJoystickVelocity(distanceX: number, distanceY: number): PtzVelocity {
  const distance = Math.hypot(distanceX, distanceY);
  const deflection = Math.min(1, Math.max(0, (distance - JOYSTICK_DEAD_ZONE) / (JOYSTICK_RADIUS - JOYSTICK_DEAD_ZONE)));
  if (deflection === 0) {
    return { x: 0, y: 0, z: 0 };
  }
  // Slow around the center, for precise aiming.
  const speed = deflection ** 1.6;
  return { x: (distanceX / distance) * speed, y: (-distanceY / distance) * speed, z: 0 };
}

/** The zoom velocity for spreading or closing two fingers by a factor. */
export function getPinchVelocity(scale: number): PtzVelocity {
  const stretch = Math.log2(scale);
  const speed = Math.max(0, Math.min(1, (Math.abs(stretch) - PINCH_DEAD_ZONE) * 1.4));
  return { x: 0, y: 0, z: Math.sign(stretch) * speed || 0 };
}

const KEY_VELOCITIES = new Map<string, PtzVelocity>(Object.entries({
  'ArrowUp': { x: 0, y: 1, z: 0 },
  'ArrowDown': { x: 0, y: -1, z: 0 },
  'ArrowLeft': { x: -1, y: 0, z: 0 },
  'ArrowRight': { x: 1, y: 0, z: 0 },
  '+': { x: 0, y: 0, z: 1 },
  '=': { x: 0, y: 0, z: 1 },
  '-': { x: 0, y: 0, z: -1 }
}));

export function isPtzKey(key: string): boolean {
  return KEY_VELOCITIES.has(key);
}

/** The combined velocity of all keys held down, or null when they cancel out. */
export function getKeyVelocity(keys: Iterable<string>, speed: number): PtzVelocity | null {
  const total = { x: 0, y: 0, z: 0 };
  for (const key of keys) {
    const velocity = KEY_VELOCITIES.get(key);
    total.x += velocity?.x ?? 0;
    total.y += velocity?.y ?? 0;
    total.z += velocity?.z ?? 0;
  }
  const limit = (value: number): number => Math.max(-1, Math.min(1, value)) * speed;
  const velocity = { x: limit(total.x), y: limit(total.y), z: limit(total.z) };
  return velocity.x || velocity.y || velocity.z ? velocity : null;
}

function isSameVelocity(a: PtzVelocity, b: PtzVelocity): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

export interface PtzDriverOptions {
  move(velocity: PtzVelocity, timeoutSeconds: number): Promise<unknown>;
  stop(): Promise<unknown>;
  onError(error: Error): void;
}

// How long the camera keeps moving when nothing more is heard from this page, for
// example because the network has failed. Renewed while the control is held.
const MOVE_TIMEOUT_S = 10;
const RENEWAL_INTERVAL_MS = 6000;
const STOP_RETRY_DELAY_MS = 1000;

/**
 * Turns what the user wants the camera to do right now into commands.
 *
 * While one move command is on its way, only the latest wish is remembered, so
 * steering stays responsive with slow cameras. Stopping never waits, and is
 * repeated until it has succeeded or the movement has ended by itself.
 */
export class PtzDriver {
  private wanted: PtzVelocity | null = null;
  private isSending = false;
  private isMoving = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Until when a movement could go on that has not been stopped yet, although it should have been. */
  private stopDueUntil: number | null = null;

  constructor(private readonly options: PtzDriverOptions) {}

  public setVelocity(velocity: PtzVelocity): void {
    if (this.wanted && isSameVelocity(this.wanted, velocity)) {
      return;
    }
    this.wanted = velocity;
    this.isMoving = true;
    void this.sendMoves();
  }

  public stop(): void {
    if (!this.isMoving) {
      return;
    }
    this.wanted = null;
    this.isMoving = false;
    clearTimeout(this.timer);
    this.stopDueUntil = performance.now() + MOVE_TIMEOUT_S * 1000;
    void this.sendStop(this.stopDueUntil);
  }

  private async sendStop(until: number): Promise<void> {
    try {
      await this.options.stop();
      this.settleStop(until);
    } catch (error) {
      this.options.onError(error as Error);
      if (!this.isMoving && performance.now() + STOP_RETRY_DELAY_MS < until) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.sendStop(until), STOP_RETRY_DELAY_MS);
      }
    }
  }

  /** Records that a due stop is no longer needed, unless another one has become due since. */
  private settleStop(until: number | null): void {
    if (this.stopDueUntil === until) {
      this.stopDueUntil = null;
    }
  }

  private async sendMoves(): Promise<void> {
    if (this.isSending) {
      return;
    }
    this.isSending = true;
    clearTimeout(this.timer);
    let velocity: PtzVelocity | null = null;
    let sentAt = 0;
    try {
      while (this.wanted && this.wanted !== velocity) {
        velocity = this.wanted;
        sentAt = performance.now();
        const { stopDueUntil } = this;
        await this.options.move(velocity, MOVE_TIMEOUT_S);
        this.settleStop(stopDueUntil);
      }
      if (this.wanted) {
        // The camera may have started long before its answer has arrived.
        this.timer = setTimeout(() => void this.sendMoves(), Math.max(0, sentAt + RENEWAL_INTERVAL_MS - performance.now()));
      }
    } catch (error) {
      // An earlier move may still be in effect, or this one after all, so
      // releasing the control must send a stop nevertheless.
      this.wanted = null;
      this.options.onError(error as Error);
      if (this.stopDueUntil !== null) {
        // It has not replaced the previous movement, which was not stopped either.
        this.isMoving = false;
        void this.sendStop(this.stopDueUntil);
      }
    } finally {
      this.isSending = false;
    }
  }
}

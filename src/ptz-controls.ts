/**
 * Connects buttons and keys that move the camera while they are held down.
 */

import { getKeyVelocity, getPadVelocity, isPtzKey } from './ptz';
import type { PtzDriver, PtzVelocity } from './ptz';

export interface PtzControlsOptions {
  driver: Pick<PtzDriver, 'setVelocity' | 'stop'>;
  pad: HTMLElement;
  zoomIn: HTMLElement;
  zoomOut: HTMLElement;
  isEnabled(): boolean;
}

// How far the pointer must be dragged on the pad to change course.
const MIN_VELOCITY_CHANGE = 0.05;
const SLOW_KEY_SPEED = 0.3;

// How long a zoom button works when assistive technology activates it, which
// cannot hold it down.
const PULSE_MS = 400;

/** Whether a key is meant for a form or dialog, so that it must not do anything else. */
export function isTyping(event: Event): boolean {
  return (event.target instanceof Element && event.target.closest('input, select, textarea') !== null)
    || document.querySelector('dialog[open]') !== null;
}

/** @returns a function that lets go of everything that is held down */
export function setUpPtzControls({ driver, pad, zoomIn, zoomOut, isEnabled }: PtzControlsOptions): () => void {
  const releases: Array<() => void> = [];
  // By physical key: the character of a key changes when Shift is released first.
  const heldKeys = new Map<string, string>();
  let isSlow = false;

  /** Drives the camera while a pointer is held down on an element. */
  const bindPointer = (element: HTMLElement, getVelocity: (event: PointerEvent) => PtzVelocity): void => {
    let current: PtzVelocity | null = null;
    let pointerId: number | null = null;
    element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || current || !isEnabled()) {
        return;
      }
      event.preventDefault();
      // Keeps events coming when the pointer leaves the element, so that letting
      // go always stops the camera.
      element.setPointerCapture(event.pointerId);
      ({ pointerId } = event);
      element.classList.add('held');
      current = getVelocity(event);
      driver.setVelocity(current);
    });
    element.addEventListener('pointermove', (event) => {
      // Other fingers may touch the element, too.
      if (!current || event.pointerId !== pointerId) {
        return;
      }
      const next = getVelocity(event);
      if (Math.hypot(next.x - current.x, next.y - current.y) >= MIN_VELOCITY_CHANGE) {
        current = next;
        driver.setVelocity(next);
      }
    });
    const release = (): void => {
      if (current) {
        current = null;
        pointerId = null;
        element.classList.remove('held');
        driver.stop();
      }
    };
    // Fires after pointerup and pointercancel, and if the element disappears.
    element.addEventListener('lostpointercapture', (event) => {
      if (event.pointerId === pointerId) {
        release();
      }
    });
    releases.push(release);
    element.addEventListener('contextmenu', (event) => event.preventDefault());
  };

  /** Drives the camera while a button is held down with the keyboard. */
  const bindButtonKeys = (button: HTMLElement, velocity: PtzVelocity): void => {
    let isHeld = false;
    const release = (): void => {
      if (isHeld) {
        isHeld = false;
        button.classList.remove('held');
        driver.stop();
      }
    };
    const press = (): void => {
      if (!isHeld && isEnabled()) {
        isHeld = true;
        button.classList.add('held');
        driver.setVelocity(velocity);
      }
    };
    const isActivation = (event: KeyboardEvent): boolean => event.key === 'Enter' || event.key === ' ';
    button.addEventListener('keydown', (event) => {
      if (isActivation(event)) {
        event.preventDefault();
        press();
      }
    });
    button.addEventListener('keyup', (event) => {
      if (isActivation(event)) {
        event.preventDefault();
        release();
      }
    });
    button.addEventListener('click', (event) => {
      // Clicks with a pointer count from one, and those with keys are prevented.
      if (event.detail === 0) {
        press();
        setTimeout(release, PULSE_MS);
      }
    });
    button.addEventListener('blur', release);
    releases.push(release);
  };

  bindPointer(pad, (event) => getPadVelocity(event.clientX, event.clientY, pad.getBoundingClientRect()));
  const zoomButtons: Array<[HTMLElement, PtzVelocity]> = [[zoomIn, { x: 0, y: 0, z: 1 }], [zoomOut, { x: 0, y: 0, z: -1 }]];
  zoomButtons.forEach(([button, velocity]) => {
    bindPointer(button, () => velocity);
    bindButtonKeys(button, velocity);
  });

  const applyKeys = (): void => {
    const velocity = getKeyVelocity(heldKeys.values(), isSlow ? SLOW_KEY_SPEED : 1);
    if (velocity) {
      driver.setVelocity(velocity);
    } else {
      driver.stop();
    }
  };
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Shift' && heldKeys.size > 0) {
      isSlow = true;
      applyKeys();
    }
    if (!isPtzKey(event.key) || event.ctrlKey || event.altKey || event.metaKey || isTyping(event) || !isEnabled()) {
      return;
    }
    event.preventDefault();
    if (!event.repeat && !heldKeys.has(event.code)) {
      heldKeys.set(event.code, event.key);
      // On many keyboards, "+" itself needs Shift.
      isSlow = event.shiftKey && event.key.startsWith('Arrow');
      applyKeys();
    }
  });
  document.addEventListener('keyup', (event) => {
    if (event.key === 'Shift' && isSlow && heldKeys.size > 0) {
      isSlow = false;
      applyKeys();
    }
    if (heldKeys.delete(event.code)) {
      applyKeys();
    }
  });
  releases.push(() => {
    if (heldKeys.size > 0) {
      heldKeys.clear();
      driver.stop();
    }
  });

  const releaseAll = (): void => releases.forEach((release) => release());
  // Nothing tells when a control is released while another window has the focus.
  window.addEventListener('blur', releaseAll);
  return releaseAll;
}

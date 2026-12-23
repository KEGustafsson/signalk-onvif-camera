/**
 * The live view of one camera. The picture itself is the control: dragging it
 * steers the camera and pinching or scrolling zooms. Cameras that cannot move, and
 * users who may not move them, get digital zoom with the same gestures.
 */

import { LOGIN_URL } from './auth';
import { create, createIcon, find } from './dom';
import { FULL_VIEW, getContainedExtent, pan, toTransform, zoomAt } from './digital-zoom';
import type { Extent, View } from './digital-zoom';
import { getFreshness } from './freshness';
import { attachGestures } from './gestures';
import { ImageFeed } from './image-feed';
import { splitPresets } from './presets';
import { getJoystickVelocity, getPinchVelocity, JOYSTICK_RADIUS, PtzDriver } from './ptz';
import { setUpPtzControls } from './ptz-controls';
import type { AppState, Camera, Preset } from './types';

export interface LiveOptions {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  getConnectionStatus(): 'open' | 'lost' | 'login-required';
  /** Shows only the picture, without any way to control the camera. */
  isEmbedded: boolean;
  onUnlock(camera: Camera): void;
  onNotice(message: string): void;
  onManagePresets(camera: Camera): void;
}

const DOUBLE_TAP_ZOOM = 3;
const WHEEL_ZOOM_SPEED = 0.0015;
/** How long one step of a mouse wheel zooms a PTZ camera. */
const WHEEL_PULSE_MS = 250;
const CHROME_HIDE_DELAY_MS = 4000;
const HINT_DURATION_MS = 7000;
const HINT_STORAGE_KEY = 'signalk-onvif-camera.ptz-hint';

export class LiveView {
  private readonly root = find('#live', HTMLElement);
  private readonly stage = find('#stage', HTMLElement);
  private readonly image = find('#picture', HTMLImageElement);
  private readonly badge = find('#live-badge', HTMLElement);
  private readonly problem = find('#problem', HTMLElement);
  private readonly joystick = find('#joystick', HTMLElement);
  private readonly hint = find('#hint', HTMLElement);
  private readonly presetBar = find('#presets', HTMLElement);
  private readonly offline = find('#offline', HTMLElement);
  private readonly announcement = find('#announcement', HTMLElement);
  private readonly feed: ImageFeed;
  /** One for each camera, so that a repeated stop never reaches another camera. */
  private driver: PtzDriver | null = null;
  private readonly endGesture: () => void = () => undefined;
  private readonly releaseControls: () => void;
  private camera: Camera | null = null;
  private state: AppState | null = null;
  private profile: string | null = null;
  private source = '';
  private view: View = FULL_VIEW;
  private lastProblem = '';
  private presetsFor: string | null = null;
  private chromeTimer: ReturnType<typeof setTimeout> | undefined;
  private wheelTimer: ReturnType<typeof setTimeout> | undefined;
  private wakeLock: { release(): Promise<void> } | null = null;
  private readonly drivers = new Map<string, PtzDriver>();
  private presetUpdates = 0;

  constructor(private readonly options: LiveOptions) {
    this.feed = new ImageFeed({
      image: this.image,
      fetchSnapshot: () => options.request('fetchSnapshot', {
        address: this.camera?.address,
        profile: this.profile ?? undefined,
        withTime: true
      }) as Promise<{ image: string; capturedAt: number }>,
      onImage: () => {
        this.lastProblem = '';
        this.updateStatus();
      },
      onProblem: (message) => {
        this.lastProblem = message;
        this.updateStatus();
      }
    });
    this.releaseControls = setUpPtzControls({
      driver: { setVelocity: (velocity) => this.driver?.setVelocity(velocity), stop: () => this.driver?.stop() },
      pad: find('#pad', HTMLElement),
      zoomIn: find('#zoom-in', HTMLElement),
      zoomOut: find('#zoom-out', HTMLElement),
      isEnabled: () => this.canMove
    });
    find('#home', HTMLButtonElement).addEventListener('click', () => this.goHome());
    // Embedded pictures leave dragging and scrolling to the page around them.
    if (!options.isEmbedded) {
      this.endGesture = this.setUpGestures();
    }
    setInterval(() => this.updateStatus(), 500);
    ['pointermove', 'pointerdown', 'focusin'].forEach((type) => this.root.addEventListener(type, () => this.showChrome()));
    // Hidden controls cannot have the focus, so keys may be pressed anywhere.
    document.addEventListener('keydown', () => {
      if (this.camera) {
        this.showChrome();
      }
    });
    document.addEventListener('visibilitychange', () => void this.keepScreenOn());
  }

  public get address(): string | null {
    return this.camera?.address ?? null;
  }

  public get selectedProfile(): string | null {
    return this.profile;
  }

  /** The picture on display, for saving it. */
  public get picture(): { image: Blob | string; takenAt: Date } | null {
    const { imageAt, picture } = this.feed;
    return picture && imageAt !== null ? { image: picture, takenAt: new Date(imageAt) } : null;
  }

  public focus(): void {
    this.root.focus({ preventScroll: true });
  }

  public open(camera: Camera, state: AppState): void {
    const isOther = camera.address !== this.camera?.address;
    if (isOther) {
      this.close();
      this.camera = camera;
      this.driver = this.getDriver(camera);
      this.root.hidden = false;
      this.setView(FULL_VIEW);
    }
    this.update(camera, state);
    if (isOther) {
      this.showChrome();
      void this.keepScreenOn();
    }
  }

  public update(camera: Camera, state: AppState): void {
    this.camera = camera;
    this.state = state;
    find('#live-name', HTMLElement).textContent = camera.name;
    this.root.classList.toggle('can-move', this.canMove);
    this.root.classList.toggle('single', state.cameras.length < 2);
    this.updateFeed();
    this.updateStatus();
    if (this.canMove && this.presetsFor !== camera.address) {
      this.presetsFor = camera.address;
      void this.loadPresets(camera.address);
      this.showHint();
    }
  }

  public close(): void {
    this.endGesture();
    this.releaseControls();
    this.driver?.stop();
    this.driver = null;
    this.feed.clear();
    this.camera = null;
    this.source = '';
    this.profile = null;
    this.lastProblem = '';
    this.presetsFor = null;
    this.presetBar.replaceChildren();
    this.hint.hidden = true;
    this.root.hidden = true;
    clearTimeout(this.chromeTimer);
    void this.keepScreenOn();
  }

  /** Shows a certain video profile, for this viewer only. */
  public selectProfile(token: string | null): void {
    this.profile = token;
    this.updateFeed();
  }

  public showPresets(address: string, presets: Preset[]): void {
    const { camera } = this;
    if (camera?.address !== address) {
      return;
    }
    this.presetUpdates += 1;
    const { featured } = splitPresets(presets);
    const label = presets.length > 0 ? 'Saved positions' : 'Save position';
    const manage = create('button', {
      type: 'button',
      class: 'chip subtle',
      title: label,
      'aria-label': label,
      click: () => this.options.onManagePresets(camera)
    }, createIcon('pin'), featured.length > 0 ? '' : label);
    this.presetBar.replaceChildren(
      manage,
      ...featured.map(({ token, name }) => create('button', {
        type: 'button',
        class: 'chip',
        click: () => this.goToPreset(address, token, name)
      }, name))
    );
  }

  public goToPreset(address: string, token: string, name: string): void {
    this.options.request('gotoPreset', { address, token }).catch((error: Error) => this.options.onNotice(`Could not go to “${name}”: ${error.message}`));
  }

  public goHome(): void {
    if (this.canMove && this.camera) {
      this.options.request('ptzHome', { address: this.camera.address }).catch((error: Error) => this.options.onNotice(`Could not go to the home position: ${error.message}`));
    }
  }

  private get canMove(): boolean {
    return Boolean(this.camera?.hasPtz && this.state?.canControl && !this.options.isEmbedded);
  }

  // Each camera keeps its driver, which may still be trying to stop it when the
  // camera is opened again.
  private getDriver({ address }: Camera): PtzDriver {
    const { request, onNotice } = this.options;
    const driver = this.drivers.get(address) ?? new PtzDriver({
      move: (speed, timeout) => request('ptzMove', { address, speed, timeout }),
      stop: () => request('ptzStop', { address }),
      onError: (error) => onNotice(`The camera did not move: ${error.message}`)
    });
    this.drivers.set(address, driver);
    return driver;
  }

  private async loadPresets(address: string): Promise<void> {
    const { presetUpdates } = this;
    try {
      const presets = await this.options.request('getPresets', { address }) as Preset[];
      // They may have been changed in the meantime.
      if (presetUpdates === this.presetUpdates) {
        this.showPresets(address, presets);
      }
    } catch (_error) {
      // Not every PTZ camera can save positions.
    }
  }

  private updateFeed(): void {
    const { camera, state } = this;
    if (!camera || !state) {
      return;
    }
    if (camera.status === 'unauthorized') {
      this.feed.stop();
      this.source = '';
      return;
    }
    const profile = this.profile ? `&profile=${encodeURIComponent(this.profile)}` : '';
    const mjpegUrl = camera.mjpegUrl + profile;
    const interval = state.snapshotInterval;
    if (this.source !== `${interval} ${mjpegUrl}`) {
      this.source = `${interval} ${mjpegUrl}`;
      this.feed.show({ snapshotUrl: camera.snapshotUrl + profile, mjpegUrl, interval });
    }
  }

  private updateStatus(): void {
    const { camera } = this;
    if (!camera) {
      return;
    }
    const { freshness, label } = getFreshness(this.feed.imageAt, this.state?.snapshotInterval ?? 0);
    const connection = this.options.getConnectionStatus();
    this.root.dataset.freshness = freshness;
    this.badge.hidden = freshness === 'waiting';
    if (this.badge.textContent !== label) {
      this.badge.textContent = label;
    }
    // Only the change is announced, not every second that a picture is late.
    const announcement = freshness === 'delayed' ? 'The picture is delayed.' : '';
    if (this.announcement.textContent !== announcement) {
      this.announcement.textContent = announcement;
    }
    // The picture may well be live while the camera cannot be moved.
    this.offline.hidden = connection !== 'lost' || (freshness !== 'live' && freshness !== 'delayed');

    if (connection === 'login-required') {
      this.showProblem('Your login has expired.', '', () => create('a', { class: 'button primary', href: LOGIN_URL }, 'Log in to Signal K'));
    } else if (camera.status === 'unauthorized') {
      this.showProblem('This camera needs a password.', '', this.state?.canConfigure && !this.options.isEmbedded
        ? () => create('button', { type: 'button', class: 'button primary', click: () => this.options.onUnlock(camera) }, 'Enter password')
        : undefined);
    } else if (freshness === 'live' || freshness === 'delayed') {
      this.showProblem('');
    } else if (connection === 'lost') {
      this.showProblem('Connection to the server lost. Reconnecting…');
    } else if (camera.status === 'connected' && this.lastProblem) {
      this.showProblem('The camera sends no picture. Trying again…', this.lastProblem);
    } else if (freshness === 'lost') {
      this.showProblem('The camera has stopped responding. Trying again…');
    } else {
      this.showProblem(this.lastProblem ? 'The camera is not reachable. Trying again…' : 'Connecting…');
    }
  }

  private showProblem(text: string, details = '', createButton?: () => HTMLElement): void {
    const key = `${text}\n${details}\n${Boolean(createButton)}`;
    if (this.problem.dataset.key === key) {
      return;
    }
    this.problem.dataset.key = key;
    this.problem.hidden = !text;
    this.problem.replaceChildren(
      create('p', {}, text),
      ...(details ? [create('small', {}, details)] : []),
      ...(createButton ? [createButton()] : [])
    );
  }

  // ── Gestures ──────────────────────────────────────────────────────────────

  private setUpGestures(): () => void {
    let isJoystick = false;
    const endGesture = attachGestures(this.stage, {
      onTap: () => this.root.classList.toggle('chrome-hidden', !this.root.classList.contains('chrome-hidden') && !this.isChromeRecent),
      onDoubleTap: (x, y) => {
        if (!this.canMove) {
          this.setView(this.view.scale > 1 ? FULL_VIEW : zoomAt(this.view, DOUBLE_TAP_ZOOM, ...this.toFraction(x, y)));
        }
      },
      onDragStart: (x, y) => {
        isJoystick = this.canMove;
        if (isJoystick) {
          this.hint.hidden = true;
          this.joystick.hidden = false;
          const { left, top } = this.stage.getBoundingClientRect();
          this.joystick.style.setProperty('--x', `${x - left}px`);
          this.joystick.style.setProperty('--y', `${y - top}px`);
        }
      },
      onDrag: (x, y, stepX, stepY) => {
        if (isJoystick) {
          const reach = Math.min(1, JOYSTICK_RADIUS / Math.max(1, Math.hypot(x, y)));
          this.joystick.style.setProperty('--dx', `${x * reach}px`);
          this.joystick.style.setProperty('--dy', `${y * reach}px`);
          this.driver?.setVelocity(getJoystickVelocity(x, y));
        } else {
          this.setView(pan(this.view, stepX / this.stage.clientWidth, stepY / this.stage.clientHeight, this.getExtent()));
        }
      },
      onDragEnd: () => {
        this.joystick.hidden = true;
        if (isJoystick) {
          this.driver?.stop();
        }
      },
      onPinchStart: () => {
        this.hint.hidden = true;
      },
      onPinch: (scale, step, x, y) => {
        if (this.canMove) {
          this.driver?.setVelocity(getPinchVelocity(scale));
        } else {
          this.setView(zoomAt(this.view, step, ...this.toFraction(x, y), this.getExtent()));
        }
      },
      onPinchEnd: () => this.driver?.stop()
    });

    this.stage.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (!this.canMove) {
        this.setView(zoomAt(this.view, Math.exp(-event.deltaY * WHEEL_ZOOM_SPEED), ...this.toFraction(event.clientX, event.clientY), this.getExtent()));
        return;
      }
      const { driver } = this;
      driver?.setVelocity({ x: 0, y: 0, z: event.deltaY < 0 ? 0.6 : -0.6 });
      clearTimeout(this.wheelTimer);
      this.wheelTimer = setTimeout(() => driver?.stop(), WHEEL_PULSE_MS);
    }, { passive: false });
    return endGesture;
  }

  private toFraction(x: number, y: number): [number, number] {
    const { left, top, width, height } = this.stage.getBoundingClientRect();
    return [(x - left) / width - 0.5, (y - top) / height - 0.5];
  }

  /** The part of the stage that the picture takes up. */
  private getExtent(): Extent {
    const { image, stage } = this;
    return getContainedExtent({ width: image.naturalWidth, height: image.naturalHeight }, { width: stage.clientWidth, height: stage.clientHeight });
  }

  private setView(view: View): void {
    this.view = view;
    this.image.style.transform = toTransform(view);
    this.root.classList.toggle('magnified', view.scale > 1);
    find('#magnification', HTMLElement).textContent = `${view.scale.toFixed(1)}×`;
  }

  // ── Controls that get out of the way ──────────────────────────────────────

  private isChromeRecent = false;

  private showChrome(): void {
    if (this.root.classList.contains('chrome-hidden')) {
      this.root.classList.remove('chrome-hidden');
      // A tap that brings the controls back must not hide them again.
      this.isChromeRecent = true;
      setTimeout(() => {
        this.isChromeRecent = false;
      }, 400);
    }
    clearTimeout(this.chromeTimer);
    this.chromeTimer = setTimeout(() => {
      const isInUse = this.root.querySelector('.chrome:hover, .chrome :focus-visible, .held') !== null || document.querySelector('dialog[open]') !== null;
      if (isInUse || this.feed.imageAt === null) {
        this.showChrome();
      } else {
        this.root.classList.add('chrome-hidden');
      }
    }, CHROME_HIDE_DELAY_MS);
  }

  private showHint(): void {
    try {
      if (localStorage.getItem(HINT_STORAGE_KEY)) {
        return;
      }
      localStorage.setItem(HINT_STORAGE_KEY, '1');
    } catch (_error) {
      // Storage may be disabled; then the hint is shown every time.
    }
    this.hint.textContent = matchMedia('(hover: none)').matches
      ? 'Drag the picture to steer, pinch to zoom'
      : 'Drag the picture to steer, scroll to zoom';
    this.hint.hidden = false;
    setTimeout(() => {
      this.hint.hidden = true;
    }, HINT_DURATION_MS);
  }

  // Watching a camera means not touching the screen for a long time.
  private async keepScreenOn(): Promise<void> {
    const isNeeded = (): boolean => this.camera !== null && !document.hidden;
    try {
      const lock = isNeeded() && 'wakeLock' in navigator ? await navigator.wakeLock.request('screen') : null;
      const former = this.wakeLock;
      // The camera may have been closed while the browser was thinking about it.
      this.wakeLock = isNeeded() ? lock : null;
      await Promise.all([former, this.wakeLock ? null : lock].map((unused) => unused?.release()));
    } catch (_error) {
      // Only available over HTTPS, and not with a low battery.
    }
  }
}

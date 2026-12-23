import { fetchLoginRequired } from './auth';
import { getColorMode, toggleColorMode } from './color-mode';
import type { ColorModeSetting } from './color-mode';
import { Connection } from './connection';
import { CameraDialog, closeDialogs, DetailsDialog, PositionsDialog, setUpDialogs } from './dialogs';
import { find, setIcon, setLabel } from './dom';
import { httpAccess } from './image-feed';
import { LiveView } from './live';
import { isTyping } from './ptz-controls';
import { serverClock } from './server-clock';
import type { AppState, Camera } from './types';
import { Wall } from './wall';

const API_PATH = '/plugins/signalk-onvif-camera';
const COLOR_MODE_STORAGE_KEY = 'signalk-onvif-camera.color-mode';
const NOTICE_DURATION_MS = 6000;
const SAVED_PICTURE_LIFETIME_MS = 60000;
const CLOCK_SAMPLES = 3;
const CLOCK_INTERVAL_MS = 30000;
const SEARCH_INTERVAL_MS = 60000;

const isEmbedded = new URLSearchParams(location.search).has('embed');

let state: AppState | null = null;
let isSearching = false;
let isLoginRequired = false;

const connection = new Connection({
  createSocket: () => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${API_PATH}/ws`),
  onOpen: () => void handleOpen(),
  onClose: (wasOpen) => void handleClose(wasOpen),
  onEvent: (id, result) => {
    if (id === 'state') {
      setState(result as AppState);
    }
  }
});

const request = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => connection.request(method, params);

// ── Views ───────────────────────────────────────────────────────────────────

const wallView = find('#wall', HTMLElement);
const wall = new Wall({
  container: find('#tiles', HTMLElement),
  fetchSnapshot: (address, profile) => (
    request('fetchSnapshot', { address, profile: profile ?? undefined, withTime: true }) as Promise<{ image: string; capturedAt: number }>
  ),
  onOpen: (camera) => openCamera(camera.address),
  onUnlock: (camera) => unlockCamera(camera)
});
const live = new LiveView({
  request,
  getConnectionStatus: () => (connection.isOpen ? 'open' : isLoginRequired ? 'login-required' : 'lost'),
  isEmbedded,
  onUnlock: (camera) => cameraDialog.open(camera),
  onNotice: showNotice,
  onManagePresets: (camera) => positionsDialog.open(camera)
});
const cameraDialog = new CameraDialog(request, () => showNotice('The camera was saved.'));
const detailsDialog = new DetailsDialog({
  onSelectProfile: (token) => live.selectProfile(token),
  onEdit: (camera) => cameraDialog.open(findCamera(camera.address) ?? camera)
});
const positionsDialog = new PositionsDialog({
  request,
  onChange: (address, presets) => live.showPresets(address, presets),
  onGoTo: (address, { token, name }) => live.goToPreset(address, token, name)
});
setUpDialogs();

function unlockCamera(camera: Camera): void {
  if (state?.canConfigure) {
    cameraDialog.open(camera);
  } else {
    showNotice(`${camera.name} needs a password. Ask an administrator to enter it.`);
  }
}

// ── Navigation: the address of the page says what it shows ──────────────────

function getAddressParameter(): string | null {
  return new URLSearchParams(location.search).get('camera');
}

function getUrl(address: string | null): URL {
  const url = new URL(location.href);
  if (address) {
    url.searchParams.set('camera', address);
  } else {
    url.searchParams.delete('camera');
  }
  return url;
}

function openCamera(address: string): void {
  history.pushState({ isFromWall: getAddressParameter() === null }, '', getUrl(address));
  animate(render);
}

function openWall(): void {
  // Going back keeps the browser's own back button meaningful.
  if ((history.state as { isFromWall?: boolean } | null)?.isFromWall) {
    history.back();
    return;
  }
  history.pushState(null, '', getUrl(null));
  animate(render);
}

function switchCamera(offset: number): void {
  const cameras = state?.cameras ?? [];
  const index = cameras.findIndex(({ address }) => address === live.address);
  const next = cameras[(index + offset + cameras.length) % cameras.length];
  if (index >= 0 && next && next.address !== live.address) {
    history.replaceState(history.state, '', getUrl(next.address));
    // Without animation, which would swallow the next tap.
    render();
  }
}

/** Morphs one view into the other where the browser supports it. */
function animate(change: () => void): void {
  const { startViewTransition } = document as Document & { startViewTransition?: (callback: () => void) => void };
  if (startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    startViewTransition.call(document, change);
  } else {
    change();
  }
}

window.addEventListener('popstate', () => animate(render));

// ── State ───────────────────────────────────────────────────────────────────

function setState(next: AppState): void {
  const isFirst = state === null;
  state = next;
  // With a single camera, the wall would only be in the way.
  if (isFirst && !getAddressParameter() && next.cameras.length === 1 && next.cameras[0].status !== 'unauthorized') {
    history.replaceState(null, '', getUrl(next.cameras[0].address));
  }
  updateColorMode();
  render();
}

function findCamera(address: string): Camera | undefined {
  const isSame = (camera: Camera): boolean => camera.address.toLowerCase() === address.toLowerCase();
  return state?.cameras.find(isSame);
}

function render(): void {
  const address = getAddressParameter();
  const camera = address ? findCamera(address) : undefined;
  const previousAddress = live.address;
  if (camera && state) {
    live.open(camera, state);
  } else {
    live.close();
  }
  wallView.hidden = Boolean(camera);
  if (state) {
    wall.render(state);
  }
  wall.show(!camera);
  if (live.address !== previousAddress) {
    if (previousAddress) {
      closeDialogs();
    }
    // Keyboard users and screen readers continue where the view has changed.
    if (camera) {
      live.focus();
    } else if (previousAddress) {
      wall.focus(previousAddress);
    }
  }
  document.title = camera ? `${camera.name} · Cameras` : 'Cameras';
  renderWallStatus(camera ? null : address);
}

const emptyState = find('#empty', HTMLElement);
const searchButton = find('#search', HTMLButtonElement);

function renderWallStatus(missingAddress: string | null): void {
  const count = state?.cameras.length ?? 0;
  const canConfigure = state?.canConfigure ?? false;
  document.documentElement.classList.toggle('searching', isSearching);
  document.documentElement.classList.toggle('offline', !connection.isOpen);
  searchButton.disabled = isSearching || !connection.isOpen;
  document.querySelectorAll<HTMLElement>('[data-action="add"]').forEach((button) => {
    button.hidden = !canConfigure;
  });

  let title = '';
  let text = '';
  if (isLoginRequired) {
    title = 'Log in to see your cameras';
    text = 'Your Signal K server requires a login. This page continues by itself once you are logged in.';
  } else if (!state) {
    title = 'Connecting to Signal K…';
  } else if (count === 0 && isSearching) {
    title = 'Looking for cameras…';
    text = 'This takes a few seconds.';
  } else if (count === 0) {
    title = 'No cameras found';
    text = 'Check that the camera is switched on, connected to the same network as the Signal K server, and that ONVIF is enabled in its settings.'
      + (canConfigure ? ' You can also add it by its address.' : '');
  }
  emptyState.hidden = !title;
  emptyState.classList.toggle('busy', !isLoginRequired && (!state || isSearching));
  find('h2', HTMLElement, emptyState).textContent = title;
  find('p', HTMLElement, emptyState).textContent = text;
  find('#login', HTMLElement).hidden = !isLoginRequired;
  find('#empty-actions', HTMLElement).hidden = isLoginRequired || !state || isSearching;

  const problem = !state || isLoginRequired
    ? ''
    : !connection.isOpen
      ? 'Connection to the server lost. Reconnecting…'
      : missingAddress && !isSearching ? `There is no camera at ${missingAddress}.` : '';
  const banner = find('#banner', HTMLElement);
  banner.textContent = problem;
  banner.hidden = !problem;
}

// ── Connection ──────────────────────────────────────────────────────────────

async function handleOpen(): Promise<void> {
  isLoginRequired = false;
  // This may be another server, or another user by now.
  httpAccess.isForbidden = false;
  serverClock.reset();
  void readServerClock(CLOCK_SAMPLES);
  try {
    const isFirst = state === null;
    setState(await request('getState') as AppState);
    if (isFirst || isCameraMissing()) {
      await search();
    }
  } catch (_error) {
    // The connection was lost again, and will be restored.
  }
}

async function handleClose(wasOpen: boolean): Promise<void> {
  render();
  // Browsers do not reveal why a connection was refused, so ask the server. The
  // page keeps trying, so logging in from another tab is enough to continue.
  const { openCount } = connection;
  if (!wasOpen && await fetchLoginRequired() && connection.openCount === openCount) {
    isLoginRequired = true;
    render();
  }
}

async function readServerClock(samples = 1): Promise<void> {
  try {
    for (let i = 0; i < samples; i++) {
      const sentAt = Date.now();
      const serverTime = Number(await request('getTime'));
      serverClock.addSample(sentAt, Date.now(), serverTime);
    }
  } catch (_error) {
    // The connection was lost. Until it is back, pictures count from their arrival.
  }
}

/** Whether there is reason to believe that searching again would find something. */
function isCameraMissing(): boolean {
  const address = getAddressParameter();
  return state !== null && (state.cameras.length === 0 || (address !== null && !findCamera(address)));
}

setInterval(() => {
  if (connection.isOpen) {
    void readServerClock();
  }
}, CLOCK_INTERVAL_MS);

// After a power cut, cameras often take longer to start than the server.
setInterval(() => {
  if (connection.isOpen && !document.hidden && !isSearching && isCameraMissing()) {
    void search();
  }
}, SEARCH_INTERVAL_MS);

async function search(): Promise<void> {
  isSearching = true;
  render();
  try {
    await request('startDiscovery');
  } catch (error) {
    if (connection.isOpen) {
      showNotice(`The search failed: ${(error as Error).message}`);
    }
  }
  isSearching = false;
  render();
}

// ── Notices ─────────────────────────────────────────────────────────────────

let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function showNotice(message: string): void {
  const notice = find('#notice', HTMLElement);
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice.hidden = true;
  }, NOTICE_DURATION_MS);
}

// ── Day and night ───────────────────────────────────────────────────────────

function readColorModeSetting(): ColorModeSetting {
  try {
    const value = localStorage.getItem(COLOR_MODE_STORAGE_KEY);
    return value === 'day' || value === 'night' ? value : 'auto';
  } catch (_error) {
    return 'auto';
  }
}

let colorModeSetting = readColorModeSetting();

function updateColorMode(): void {
  const mode = getColorMode(colorModeSetting, state?.environmentMode ?? null);
  document.documentElement.dataset.mode = mode;
  document.querySelectorAll<HTMLElement>('[data-action="color-mode"]').forEach((button) => {
    setIcon(button, mode === 'night' ? 'sun' : 'moon');
    setLabel(button, mode === 'night' ? 'Day colors' : 'Night colors');
  });
}

// ── Actions ─────────────────────────────────────────────────────────────────

function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    document.documentElement.requestFullscreen().catch(() => undefined);
  }
}

function savePicture(): void {
  const { picture } = live;
  const camera = live.address && findCamera(live.address);
  if (!picture || !camera) {
    return;
  }
  const { image, takenAt } = picture;
  const link = document.createElement('a');
  link.href = typeof image === 'string' ? image : URL.createObjectURL(image);
  link.download = `${camera.name} ${takenAt.toISOString().slice(0, 19).replace(/:/g, '-')}.jpg`;
  link.click();
  // The browser may take a while before it reads the picture.
  setTimeout(() => URL.revokeObjectURL(link.href), SAVED_PICTURE_LIFETIME_MS);
}

const actions: Record<string, () => void> = {
  'add': () => cameraDialog.open(null),
  'back': openWall,
  'color-mode': () => {
    colorModeSetting = toggleColorMode(colorModeSetting, state?.environmentMode ?? null);
    try {
      localStorage.setItem(COLOR_MODE_STORAGE_KEY, colorModeSetting);
    } catch (_error) {
      // Storage may be disabled; then the choice lasts until the page is closed.
    }
    updateColorMode();
  },
  'details': () => {
    const camera = live.address && findCamera(live.address);
    if (camera) {
      detailsDialog.open(camera, live.selectedProfile, state?.canConfigure ?? false);
    }
  },
  'fullscreen': toggleFullscreen,
  'next': () => switchCamera(1),
  'previous': () => switchCamera(-1),
  'save-picture': savePicture,
  'search': () => void search()
};

document.querySelectorAll<HTMLElement>('[data-action]').forEach((button) => {
  button.addEventListener('click', () => actions[button.dataset.action ?? '']?.());
});

document.addEventListener('fullscreenchange', () => {
  const isFullscreen = document.fullscreenElement !== null;
  document.querySelectorAll<HTMLElement>('[data-action="fullscreen"]').forEach((button) => {
    setIcon(button, isFullscreen ? 'shrink' : 'expand');
    setLabel(button, isFullscreen ? 'Leave full screen' : 'Full screen');
  });
});
if (!document.fullscreenEnabled) {
  document.querySelectorAll<HTMLElement>('[data-action="fullscreen"]').forEach((button) => button.remove());
}

document.addEventListener('keydown', (event) => {
  if (isEmbedded || isTyping(event) || event.ctrlKey || event.altKey || event.metaKey) {
    return;
  }
  const isLive = live.address !== null;
  const digit = /^[1-9]$/.test(event.key) ? Number(event.key) : 0;
  const key = event.key.toLowerCase();
  if (digit > 0 && state?.cameras[digit - 1]) {
    const { address } = state.cameras[digit - 1];
    if (address !== live.address) {
      openCamera(address);
    }
  } else if (key === 'f') {
    actions.fullscreen();
  } else if (key === 'n') {
    actions['color-mode']();
  } else if (isLive && key === 'h') {
    live.goHome();
  } else if (isLive && key === 'escape' && !document.fullscreenElement) {
    openWall();
  } else if (isLive && (key === 'pagedown' || key === 'pageup')) {
    switchCamera(key === 'pagedown' ? 1 : -1);
  } else {
    return;
  }
  event.preventDefault();
});

// Phones suspend pages in the background and lose the network all the time. Do
// not wait for the next scheduled attempt when they come back.
const reconnectNow = (): void => {
  if (!document.hidden) {
    connection.connect();
  }
};
window.addEventListener('online', reconnectNow);
document.addEventListener('visibilitychange', reconnectNow);

document.documentElement.classList.toggle('embedded', isEmbedded);
if (isEmbedded) {
  // Without controls, the picture itself leads back to the overview it came from.
  find('#live', HTMLElement).addEventListener('click', () => {
    if ((history.state as { isFromWall?: boolean } | null)?.isFromWall) {
      openWall();
    }
  });
}
updateColorMode();
render();
connection.connect();

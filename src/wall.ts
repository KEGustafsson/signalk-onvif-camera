/**
 * The camera wall: live pictures of all cameras at a glance.
 */

import { create, createIcon } from './dom';
import { getFreshness } from './freshness';
import { ImageFeed } from './image-feed';
import { getTileLayout } from './layout';
import type { AppState, Camera } from './types';

export interface WallOptions {
  container: HTMLElement;
  fetchSnapshot(address: string, profile: string | null): Promise<{ image: string; capturedAt: number }>;
  onOpen(camera: Camera): void;
  /** Called for a camera that needs a password. */
  onUnlock(camera: Camera): void;
}

interface Tile {
  element: HTMLElement;
  badge: HTMLElement;
  name: HTMLElement;
  message: HTMLElement;
  feed: ImageFeed;
  camera: Camera;
  /** What the feed was started with, to notice when that changes. */
  source: string;
}

const MIN_PREVIEW_INTERVAL_MS = 1000;

export class Wall {
  private readonly tiles = new Map<string, Tile>();
  private state: AppState | null = null;
  private isShown = false;

  constructor(private readonly options: WallOptions) {
    setInterval(() => this.updateBadges(), 1000);
    new ResizeObserver(() => this.updateLayout()).observe(options.container);
  }

  public show(isShown: boolean): void {
    this.isShown = isShown;
    this.updateFeeds();
    // The pictures may have been waiting here for some time.
    this.updateBadges();
    this.updateLayout();
  }

  public focus(address: string): void {
    this.tiles.get(address)?.element.focus({ preventScroll: true });
  }

  private get interval(): number {
    return Math.max(MIN_PREVIEW_INTERVAL_MS, this.state?.snapshotInterval ?? 0);
  }

  public render(state: AppState): void {
    this.state = state;
    const addresses = new Set(state.cameras.map(({ address }) => address));
    this.tiles.forEach((tile, address) => {
      if (!addresses.has(address)) {
        tile.feed.clear();
        tile.element.remove();
        this.tiles.delete(address);
      }
    });
    state.cameras.forEach((camera, index) => {
      const tile = this.tiles.get(camera.address) ?? this.createTile(camera);
      tile.camera = camera;
      tile.name.textContent = camera.name;
      tile.element.dataset.status = camera.status;
      tile.element.classList.toggle('has-ptz', camera.hasPtz);
      // Moving an element that is in place already would take the focus from it.
      if (this.options.container.children[index] !== tile.element) {
        this.options.container.insertBefore(tile.element, this.options.container.children[index] ?? null);
      }
    });
    this.updateFeeds();
    this.updateBadges();
    this.updateLayout();
  }

  private createTile(camera: Camera): Tile {
    const image = create('img', { alt: '' });
    const badge = create('span', { class: 'badge' });
    const name = create('span', { class: 'tile-name' });
    const message = create('span', { class: 'tile-message' });
    const element = create('button', { type: 'button', class: 'tile' },
      image,
      message,
      create('span', { class: 'tile-bar' }, name, createIcon('move'), badge)
    );
    const tile: Tile = {
      element,
      badge,
      name,
      message,
      camera,
      source: '',
      feed: new ImageFeed({
        image,
        fetchSnapshot: () => this.options.fetchSnapshot(tile.camera.address, tile.camera.previewProfile),
        onImage: () => this.updateBadge(tile)
      })
    };
    element.addEventListener('click', () => {
      if (tile.camera.status === 'unauthorized') {
        this.options.onUnlock(tile.camera);
      } else {
        this.options.onOpen(tile.camera);
      }
    });
    this.tiles.set(camera.address, tile);
    return tile;
  }

  private updateFeeds(): void {
    this.tiles.forEach((tile) => {
      const { snapshotUrl, previewProfile, status } = tile.camera;
      // More attempts with a wrong password could lock the account.
      if (!this.isShown || status === 'unauthorized') {
        tile.feed.stop();
        tile.source = '';
        return;
      }
      const url = previewProfile ? `${snapshotUrl}&profile=${encodeURIComponent(previewProfile)}` : snapshotUrl;
      const { interval } = this;
      if (tile.source !== `${interval} ${url}`) {
        tile.source = `${interval} ${url}`;
        tile.feed.show({ snapshotUrl: url, mjpegUrl: null, interval });
      }
    });
  }

  private updateBadges(): void {
    if (this.isShown) {
      this.tiles.forEach((tile) => this.updateBadge(tile));
    }
  }

  private updateBadge({ badge, camera, element, feed, message }: Tile): void {
    const { freshness, label } = getFreshness(feed.imageAt, this.interval);
    const { status } = camera;
    element.dataset.freshness = freshness;
    badge.hidden = freshness === 'waiting';
    if (badge.textContent !== label) {
      badge.textContent = label;
    }
    let text = '';
    if (status === 'unauthorized') {
      text = this.state?.canConfigure ? 'Enter password' : 'Needs a password. Ask an administrator to enter it.';
    } else if (freshness === 'waiting') {
      text = status === 'unreachable' ? 'Not reachable, retrying' : 'Connecting…';
    }
    if (message.textContent !== text) {
      message.replaceChildren(...(text && status === 'unauthorized' ? [createIcon('lock')] : []), text);
    }
  }

  private updateLayout(): void {
    const { container } = this.options;
    if (!this.isShown || container.clientWidth === 0) {
      return;
    }
    const { paddingLeft, paddingRight, paddingTop, paddingBottom } = getComputedStyle(container);
    const { columns, tileWidth } = getTileLayout(
      this.tiles.size,
      container.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight),
      container.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom)
    );
    container.style.gridTemplateColumns = `repeat(${columns}, ${tileWidth}px)`;
  }
}

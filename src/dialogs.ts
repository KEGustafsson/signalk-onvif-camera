/**
 * The dialogs for setting up cameras, their details and their saved positions.
 */

import { getCameraChanges, isAccessChanged } from './camera-changes';
import { create, createIcon, find } from './dom';
import { splitPresets } from './presets';
import type { Camera, CameraProfile, Preset } from './types';

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Lets every dialog be closed by a click beside it. */
export function setUpDialogs(): void {
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        dialog.close();
      }
    });
    dialog.querySelectorAll('[data-close]').forEach((button) => button.addEventListener('click', () => dialog.close()));
  });
}

/** Closes all dialogs, because the camera they are about is no longer shown. */
export function closeDialogs(): void {
  document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((dialog) => dialog.close());
}

/** Adds a camera, changes its settings or enters its missing password. */
export class CameraDialog {
  private readonly dialog = find('#camera-dialog', HTMLDialogElement);
  private readonly form = find('form', HTMLFormElement, this.dialog);
  private readonly title = find('h2', HTMLElement, this.dialog);
  private readonly intro = find('.intro', HTMLElement, this.dialog);
  private readonly error = find('.error', HTMLElement, this.dialog);
  private readonly submit = find('button[type="submit"]', HTMLButtonElement, this.dialog);
  private readonly saveAnyway = find('button[name="force"]', HTMLButtonElement, this.dialog);
  private readonly remove = find('button[name="remove"]', HTMLButtonElement, this.dialog);
  private camera: Camera | null = null;
  /** Changes whenever the dialog is opened, to recognize answers that come too late. */
  private session = 0;

  constructor(private readonly request: Request, private readonly onSaved: (address: string) => void) {
    this.form.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.save(false);
    });
    this.saveAnyway.addEventListener('click', () => void this.save(true));
    this.remove.addEventListener('click', () => void this.removeCamera());
    find('button[name="reveal"]', HTMLButtonElement, this.dialog).addEventListener('click', () => {
      const field = this.getField('pass');
      field.type = field.type === 'password' ? 'text' : 'password';
    });
  }

  public open(camera: Camera | null): void {
    this.session += 1;
    this.camera = camera;
    const settings = camera?.settings;
    const isLocked = camera?.status === 'unauthorized';
    this.form.reset();
    this.getField('pass').type = 'password';
    this.title.textContent = !camera ? 'Add a camera' : isLocked ? `Password for ${camera.name}` : `Settings for ${camera.name}`;
    this.intro.textContent = isLocked
      ? 'The camera does not accept the user name or password. Enter those of its ONVIF user.'
      : 'Without a user name, the default user name and password of the plugin are used.';
    this.getField('address').value = camera?.address ?? '';
    this.getField('address').readOnly = camera !== null;
    this.getField('name').value = settings?.name ?? '';
    this.getField('name').placeholder = camera && !settings?.name ? camera.name : 'For example Bow or Engine room';
    this.getField('user').value = settings?.userName ?? '';
    this.getField('pass').placeholder = settings?.hasPassword ? 'Unchanged' : '';
    this.remove.hidden = !camera?.isConfigured;
    this.setBusy(false);
    this.showError('');
    this.dialog.showModal();
    this.getField(!camera ? 'address' : !isLocked ? 'name' : settings?.userName ? 'pass' : 'user').focus();
  }

  private getField(name: string): HTMLInputElement {
    return find(`input[name="${name}"]`, HTMLInputElement, this.form);
  }

  private showError(message: string): void {
    this.error.textContent = message;
    this.error.hidden = !message;
    this.saveAnyway.hidden = !message;
  }

  private setBusy(isBusy: boolean): void {
    this.submit.disabled = isBusy;
    this.saveAnyway.disabled = isBusy;
    this.remove.disabled = isBusy;
    this.submit.textContent = isBusy ? 'Connecting…' : 'Save';
  }

  private async save(force: boolean): Promise<void> {
    const entry = getCameraChanges(this.camera, {
      address: this.getField('address').value,
      name: this.getField('name').value,
      user: this.getField('user').value,
      pass: this.getField('pass').value
    });
    await this.run(async (isCurrent) => {
      if (!force && isAccessChanged(this.camera, entry)) {
        await this.request('testCamera', entry);
      }
      // Nothing has been changed yet if the dialog was closed in the meantime.
      if (isCurrent()) {
        const { address } = await this.request('saveCamera', entry) as { address: string };
        if (isCurrent()) {
          this.dialog.close();
        }
        this.onSaved(address);
      }
    });
  }

  private async removeCamera(): Promise<void> {
    const { camera } = this;
    if (camera && confirm(`Remove ${camera.name} from the Camera List?`)) {
      await this.run(async (isCurrent) => {
        await this.request('removeCamera', { address: camera.address });
        if (isCurrent()) {
          this.dialog.close();
        }
      });
    }
  }

  /** Runs a request, and shows its outcome only while the dialog is still about it. */
  private async run(action: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const { session } = this;
    const isCurrent = (): boolean => this.session === session && this.dialog.open;
    this.setBusy(true);
    this.showError('');
    try {
      await action(isCurrent);
    } catch (error) {
      if (isCurrent()) {
        this.showError((error as Error).message);
      }
    }
    if (isCurrent()) {
      this.setBusy(false);
    }
  }
}

function describeProfile({ name, width, height }: CameraProfile): string {
  return width && height ? `${name} (${width} × ${height})` : name;
}

async function copy(input: HTMLInputElement): Promise<void> {
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
  } catch (_error) {
    // Browsers offer the clipboard API only over HTTPS, which boats rarely use.
    document.execCommand('copy');
  }
}

export interface DetailsOptions {
  onSelectProfile(token: string | null): void;
  onEdit(camera: Camera): void;
}

export class DetailsDialog {
  private readonly dialog = find('#details-dialog', HTMLDialogElement);
  private readonly quality = find('select[name="quality"]', HTMLSelectElement, this.dialog);
  private readonly edit = find('button[name="edit"]', HTMLButtonElement, this.dialog);
  private camera: Camera | null = null;

  constructor(options: DetailsOptions) {
    this.quality.addEventListener('change', () => options.onSelectProfile(this.quality.value || null));
    this.edit.addEventListener('click', () => {
      this.dialog.close();
      if (this.camera) {
        options.onEdit(this.camera);
      }
    });
    this.dialog.querySelectorAll('.copy').forEach((button) => button.addEventListener('click', () => {
      void copy(find('input', HTMLInputElement, button.parentElement as HTMLElement));
      button.classList.add('done');
      setTimeout(() => button.classList.remove('done'), 1500);
    }));
  }

  public open(camera: Camera, selectedProfile: string | null, canConfigure: boolean): void {
    this.camera = camera;
    find('h2', HTMLElement, this.dialog).textContent = camera.name;
    find('.intro', HTMLElement, this.dialog).textContent = [camera.model, camera.address].filter(Boolean).join(' · ');
    this.edit.hidden = !canConfigure;
    this.quality.replaceChildren(
      new Option('Standard', ''),
      ...camera.profiles.map((profile) => new Option(describeProfile(profile), profile.token, false, profile.token === selectedProfile))
    );
    find('.quality', HTMLElement, this.dialog).hidden = camera.profiles.length < 2;
    const embedUrl = new URL(location.href);
    embedUrl.search = new URLSearchParams({ camera: camera.address, embed: '1' }).toString();
    const urls: Record<string, string> = {
      rtsp: camera.streams.rtsp,
      mjpeg: new URL(camera.mjpegUrl, location.href).href,
      snapshot: new URL(camera.snapshotUrl, location.href).href,
      embed: embedUrl.href
    };
    this.dialog.querySelectorAll<HTMLInputElement>('input[data-url]').forEach((input) => {
      input.value = urls[input.dataset.url ?? ''] || 'Not available';
    });
    this.dialog.showModal();
  }
}

export interface PositionsOptions {
  request: Request;
  onChange(address: string, presets: Preset[]): void;
  onGoTo(address: string, preset: Preset): void;
}

/** Lists the saved positions of a PTZ camera, and adds and removes them. */
export class PositionsDialog {
  private readonly dialog = find('#positions-dialog', HTMLDialogElement);
  private readonly list = find('ul', HTMLElement, this.dialog);
  private readonly status = find('.error', HTMLElement, this.dialog);
  private readonly name = find('input[name="preset"]', HTMLInputElement, this.dialog);
  private readonly submit = find('button[type="submit"]', HTMLButtonElement, this.dialog);
  private address = '';
  private lastRequest: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PositionsOptions) {
    find('form', HTMLFormElement, this.dialog).addEventListener('submit', (event) => {
      event.preventDefault();
      if (!this.submit.disabled) {
        void this.add();
      }
    });
  }

  public open(camera: Camera): void {
    if (this.address !== camera.address) {
      // Another camera need not wait for the previous one.
      this.lastRequest = Promise.resolve();
    }
    this.address = camera.address;
    this.list.replaceChildren();
    this.name.value = '';
    this.submit.disabled = false;
    this.showError('');
    this.dialog.showModal();
    void this.change('getPresets', {});
  }

  private showError(message: string): void {
    this.status.textContent = message;
    this.status.hidden = !message;
  }

  private async add(): Promise<void> {
    const { address } = this;
    this.submit.disabled = true;
    const isSaved = await this.change('savePreset', { name: this.name.value });
    if (this.address === address) {
      this.submit.disabled = false;
      if (isSaved) {
        this.name.value = '';
      }
    }
  }

  private async delete(preset: Preset, index: number): Promise<void> {
    if (confirm(`Delete the position “${preset.name}” from the camera?`) && await this.change('removePreset', { token: preset.token })) {
      // The focus was on the button that has just been removed.
      const buttons = this.list.querySelectorAll<HTMLElement>('.icon-button');
      (buttons[Math.min(index, buttons.length - 1)] ?? find('[data-close]', HTMLElement, this.dialog)).focus();
    }
  }

  /**
   * Sends requests one after another, so that the last list to arrive is current.
   * @returns whether the camera has done it, and the dialog is still about that camera
   */
  private change(method: string, params: Record<string, unknown>): Promise<boolean> {
    const { address } = this;
    const result = this.lastRequest.then(() => this.send(address, method, params));
    this.lastRequest = result;
    return result;
  }

  private async send(address: string, method: string, params: Record<string, unknown>): Promise<boolean> {
    const { request, onChange } = this.options;
    const isCurrent = (): boolean => this.address === address && this.dialog.open;
    let isDone = false;
    try {
      const list = await request(method, { address, ...params }) as Preset[] | null;
      isDone = true;
      // Without a list, the camera has made the change nevertheless.
      const presets = list ?? await request('getPresets', { address }) as Preset[];
      onChange(address, presets);
      if (isCurrent()) {
        this.showError('');
        this.render(address, presets);
      }
    } catch (error) {
      if (isCurrent()) {
        const { message } = error as Error;
        this.showError(isDone ? `Done, but the list of positions could not be updated: ${message}` : message);
      }
    }
    return isDone && isCurrent();
  }

  private render(address: string, presets: Preset[]): void {
    const { featured, others } = splitPresets(presets);
    this.list.replaceChildren(...[...featured, ...others].map((preset, index) => create('li', {},
      create('button', {
        type: 'button',
        class: 'position',
        click: () => {
          this.dialog.close();
          this.options.onGoTo(address, preset);
        }
      }, preset.name),
      create('button', {
        type: 'button',
        class: 'icon-button',
        title: 'Delete',
        'aria-label': `Delete ${preset.name}`,
        click: () => void this.delete(preset, index)
      }, createIcon('trash'))
    )));
  }
}

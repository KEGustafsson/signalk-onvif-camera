/**
 * An in-process ONVIF camera for integration tests.
 *
 * It speaks just enough SOAP over real HTTP for the plugin to connect to it,
 * pull snapshots from it and drive its PTZ, and it enforces credentials the way
 * real cameras do, so tests exercise the actual network stack instead of mocks.
 */

import { createHash, randomBytes } from 'crypto';
import { createServer } from 'http';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import type { AddressInfo } from 'net';

/** The smallest byte sequence that is recognisable as a JPEG. */
export const JPEG_FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

export interface FakeCameraOptions {
  user?: string;
  pass?: string;
  /** How SOAP requests must be authenticated. */
  soapAuth?: 'none' | 'wsse' | 'digest';
  /** How snapshot requests must be authenticated. */
  snapshotAuth?: 'none' | 'basic' | 'digest';
  ptz?: boolean;
  /** The origin in the URLs that the camera reports, when it does not know its own. */
  reportedOrigin?: string;
  onSnapshot?(request: IncomingMessage, response: ServerResponse): void;
}

export interface FakeCameraRequest {
  kind: 'soap' | 'snapshot';
  action: string;
  body: string;
  authorization: string | undefined;
  status: number;
}

const PRE_AUTH_ACTIONS = new Set(['GetSystemDateAndTime', 'GetCapabilities']);

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}

const XML_ENTITIES = [['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ["'", '&apos;']];

function escapeXml(text: string): string {
  return XML_ENTITIES.reduce((result, [character, entity]) => result.replaceAll(character, entity), text);
}

function unescapeXml(text: string): string {
  return XML_ENTITIES.reduceRight((result, [character, entity]) => result.replaceAll(entity, character), text);
}

export class FakeCamera {
  public readonly requests: FakeCameraRequest[] = [];
  /** Names of the saved positions, by token. */
  public readonly presets = new Map<string, string>([['1', 'Dock']]);
  /** Milliseconds a SOAP operation takes before the camera carries it out. */
  public readonly latency: Record<string, number> = {};
  /** SOAP operations that have been requested but not carried out yet. */
  public readonly pendingActions = new Set<string>();
  private readonly gates = new Map<string, Promise<void>>();
  /** SOAP operations that the camera carries out without ever answering. */
  public readonly lostActions = new Set<string>();
  /** SOAP operations that the camera currently refuses to carry out. */
  public readonly rejectedActions = new Set<string>();
  /** Remains valid after the camera has stopped, for requests still in progress. */
  public port = 0;
  private readonly options: Required<Omit<FakeCameraOptions, 'onSnapshot' | 'reportedOrigin'>> & Pick<FakeCameraOptions, 'onSnapshot' | 'reportedOrigin'>;
  private readonly server: Server;
  private readonly nonces = new Map<string, number>();

  constructor(options: FakeCameraOptions = {}) {
    this.options = {
      user: 'onvif',
      pass: 'secret',
      soapAuth: 'wsse',
      snapshotAuth: 'digest',
      ptz: true,
      ...options
    };
    this.server = createServer((request, response) => this.handle(request, response));
  }

  public async start(port = 0): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  public async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  public get xaddr(): string {
    return `http://127.0.0.1:${this.port}/onvif/device_service`;
  }

  /**
   * Makes a SOAP operation wait before the camera carries it out.
   * @returns a function that lets it go on
   */
  public hold(action: string): () => void {
    let release: () => void = () => undefined;
    this.gates.set(action, new Promise((resolve) => {
      release = resolve;
    }));
    return () => {
      this.gates.delete(action);
      release();
    };
  }

  /** Names of the SOAP operations that were accepted, in order. */
  public get actions(): string[] {
    return this.requests
      .filter((request) => request.kind === 'soap' && request.status === 200)
      .map((request) => request.action);
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (request.url?.startsWith('/snapshot')) {
        this.handleSnapshot(request, response);
      } else {
        const action = body.match(/<s:Body><(?:\w+:)?(\w+)/)?.[1] ?? 'Unknown';
        this.pendingActions.add(action);
        void Promise.resolve(this.gates.get(action)).then(() => setTimeout(() => {
          this.pendingActions.delete(action);
          this.handleSoap(request, response, action, body);
        }, this.latency[action] ?? 0));
      }
    });
  }

  private record(request: IncomingMessage, kind: FakeCameraRequest['kind'], action: string, body: string, status: number): void {
    this.requests.push({ kind, action, body, authorization: request.headers.authorization, status });
  }

  private handleSnapshot(request: IncomingMessage, response: ServerResponse): void {
    if (!this.isHttpAuthorized(request, this.options.snapshotAuth)) {
      this.record(request, 'snapshot', 'GetSnapshot', '', 401);
      this.challenge(response, this.options.snapshotAuth);
      return;
    }
    this.record(request, 'snapshot', 'GetSnapshot', '', 200);
    if (this.options.onSnapshot) {
      this.options.onSnapshot(request, response);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': JPEG_FRAME.length });
    response.end(JPEG_FRAME);
  }

  private handleSoap(request: IncomingMessage, response: ServerResponse, action: string, body: string): void {
    const { soapAuth } = this.options;

    if (!PRE_AUTH_ACTIONS.has(action)) {
      if (soapAuth === 'digest' && !this.isHttpAuthorized(request, 'digest')) {
        this.record(request, 'soap', action, body, 401);
        this.challenge(response, 'digest');
        return;
      }
      if (soapAuth === 'wsse' && !this.isWsseAuthorized(body)) {
        this.record(request, 'soap', action, body, 400);
        this.sendSoap(response, 400, '<s:Fault><s:Reason><s:Text xml:lang="en">Sender not authorized</s:Text></s:Reason></s:Fault>');
        return;
      }
    }

    if (this.rejectedActions.has(action)) {
      this.record(request, 'soap', action, body, 400);
      this.sendSoap(response, 400, '<s:Fault><s:Reason><s:Text xml:lang="en">Action failed</s:Text></s:Reason></s:Fault>');
      return;
    }

    this.record(request, 'soap', action, body, 200);
    if (this.lostActions.has(action)) {
      request.socket.destroy();
      return;
    }
    this.sendSoap(response, 200, this.soapResponse(action, body));
  }

  private sendSoap(response: ServerResponse, status: number, body: string): void {
    const xml = '<?xml version="1.0" encoding="UTF-8"?>'
      + '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>' + body + '</s:Body></s:Envelope>';
    response.writeHead(status, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
    response.end(xml);
  }

  private soapResponse(action: string, body: string): string {
    const base = this.options.reportedOrigin ?? `http://127.0.0.1:${this.port}`;
    switch (action) {
      case 'GetSystemDateAndTime': {
        const now = new Date();
        return '<GetSystemDateAndTimeResponse><SystemDateAndTime><DateTimeType>NTP</DateTimeType><DaylightSavings>false</DaylightSavings>'
          + `<UTCDateTime><Time><Hour>${now.getUTCHours()}</Hour><Minute>${now.getUTCMinutes()}</Minute><Second>${now.getUTCSeconds()}</Second></Time>`
          + `<Date><Year>${now.getUTCFullYear()}</Year><Month>${now.getUTCMonth() + 1}</Month><Day>${now.getUTCDate()}</Day></Date></UTCDateTime>`
          + '</SystemDateAndTime></GetSystemDateAndTimeResponse>';
      }
      case 'GetCapabilities':
        return '<GetCapabilitiesResponse><Capabilities>'
          + `<Device><XAddr>${base}/onvif/device_service</XAddr></Device>`
          + `<Media><XAddr>${base}/onvif/media</XAddr></Media>`
          + (this.options.ptz ? `<PTZ><XAddr>${base}/onvif/ptz</XAddr></PTZ>` : '')
          + '</Capabilities></GetCapabilitiesResponse>';
      case 'GetDeviceInformation':
        return '<GetDeviceInformationResponse><Manufacturer>Fake</Manufacturer><Model>Camera</Model></GetDeviceInformationResponse>';
      case 'GetProfiles':
        return '<GetProfilesResponse>'
          + '<Profiles token="main"><Name>Main</Name><VideoEncoderConfiguration token="v"><Encoding>H264</Encoding>'
          + '<Resolution><Width>1920</Width><Height>1080</Height></Resolution><RateControl><FrameRateLimit>25</FrameRateLimit></RateControl>'
          + '</VideoEncoderConfiguration></Profiles>'
          + '<Profiles token="sub"><Name>Sub</Name></Profiles>'
          + '</GetProfilesResponse>';
      case 'GetStreamUri':
        return '<GetStreamUriResponse><MediaUri><Uri>rtsp://127.0.0.1:554/main</Uri></MediaUri></GetStreamUriResponse>';
      case 'GetSnapshotUri':
        return `<GetSnapshotUriResponse><MediaUri><Uri>${base}/snapshot.jpg</Uri></MediaUri></GetSnapshotUriResponse>`;
      case 'GetPresets':
        return '<GetPresetsResponse>' + Array.from(this.presets, ([token, name]) => (
          `<Preset token="${escapeXml(token)}"><Name>${escapeXml(name)}</Name></Preset>`
        )).join('') + '</GetPresetsResponse>';
      case 'SetPreset': {
        const token = String(Math.max(0, ...Array.from(this.presets.keys(), Number)) + 1);
        this.presets.set(token, unescapeXml(body.match(/<tptz:PresetName>(.*?)</)?.[1] ?? ''));
        return `<SetPresetResponse><PresetToken>${token}</PresetToken></SetPresetResponse>`;
      }
      case 'RemovePreset':
        this.presets.delete(unescapeXml(body.match(/<tptz:PresetToken>(.*?)</)?.[1] ?? ''));
        return '<RemovePresetResponse/>';
      default:
        return `<${action}Response/>`;
    }
  }

  private challenge(response: ServerResponse, scheme: 'none' | 'basic' | 'digest'): void {
    if (scheme === 'digest') {
      const nonce = randomBytes(8).toString('hex');
      this.nonces.set(nonce, 0);
      response.writeHead(401, { 'WWW-Authenticate': `Digest realm="fake", qop="auth", nonce="${nonce}", algorithm=MD5` });
    } else {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fake"' });
    }
    response.end();
  }

  private isHttpAuthorized(request: IncomingMessage, scheme: 'none' | 'basic' | 'digest'): boolean {
    const { user, pass } = this.options;
    const header = request.headers.authorization ?? '';
    if (scheme === 'none') {
      return true;
    }
    if (scheme === 'basic') {
      return header === 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
    }
    if (!header.startsWith('Digest ')) {
      return false;
    }
    const field = (name: string): string => header.match(new RegExp(`\\b${name}="?([^",]*)`))?.[1] ?? '';
    const quotedUser = Buffer.from(user.replace(/(["\\])/g, '\\$1'), 'utf8').toString('latin1');
    if (!header.includes(`username="${quotedUser}"`)) {
      return false;
    }
    const lastCount = this.nonces.get(field('nonce'));
    const count = parseInt(field('nc'), 16);
    if (lastCount === undefined || !(count > lastCount)) {
      return false;
    }
    const ha1 = md5(`${user}:fake:${pass}`);
    const ha2 = md5(`${request.method}:${request.url}`);
    const expected = md5([ha1, field('nonce'), field('nc'), field('cnonce'), field('qop'), ha2].join(':'));
    if (field('response') !== expected) {
      return false;
    }
    this.nonces.set(field('nonce'), count);
    return true;
  }

  private isWsseAuthorized(body: string): boolean {
    const field = (name: string): string => body.match(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`))?.[1] ?? '';
    const digest = createHash('sha1')
      .update(Buffer.concat([Buffer.from(field('Nonce'), 'base64'), Buffer.from(field('Created')), Buffer.from(this.options.pass)]))
      .digest('base64');
    return unescapeXml(field('Username')) === this.options.user && field('Password') === digest;
  }
}

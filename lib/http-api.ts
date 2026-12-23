/**
 * The plugin's HTTP API: images, MJPEG streams and stream information.
 *
 * Signal K authenticates requests before they reach these handlers.
 */

import type { CameraService } from './camera-service';
import type { Camera } from './device-registry';
import type { MjpegStream } from './mjpeg-stream';
import type { HttpRequestLike, HttpResponseLike, UnknownRecord } from './types';

const { ClientError, getProfileSelection, getSnapshot } = require('./camera-service') as typeof import('./camera-service');
const { EmptyFrameError } = require('./frame-broker') as typeof import('./frame-broker');
const { CAPTURE_TIME_HEADER, startMjpegStream } = require('./mjpeg-stream') as typeof import('./mjpeg-stream');
const { validateDeviceAddress } = require('./utils/validation') as { validateDeviceAddress(address: unknown): string };

type RouteHandler = (req: HttpRequestLike, res: HttpResponseLike) => void;

export interface RouteRegistrarLike {
  get(path: string, handler: RouteHandler): unknown;
}

const config = require('./config/defaults') as { websocket: { pingInterval: number } };

const MAX_MJPEG_STREAMS = 10;

function sendText(res: HttpResponseLike, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(message);
}

function sendJson(res: HttpResponseLike, status: number, body: UnknownRecord): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function getErrorStatus(error: unknown): number {
  if (error instanceof ClientError) {
    return error.statusCode;
  }
  return error instanceof EmptyFrameError ? 502 : 500;
}

export class HttpApi {
  private readonly streams = new Set<MjpegStream>();

  /**
   * @param getService returns null while the plugin is stopped
   * @param isStillAuthenticated whether the sender of an earlier request still has
   *   access, which Signal K checks only when the request arrives
   */
  constructor(
    private readonly getService: () => CameraService | null,
    private readonly isStillAuthenticated: (request: HttpRequestLike) => boolean
  ) {}

  public registerRoutes(router: RouteRegistrarLike): void {
    router.get('/mjpeg', (req, res) => void this.handle(req, res, sendText, (service, camera) => this.streamMjpeg(service, camera, req, res)));
    router.get('/snapshot', (req, res) => void this.handle(req, res, sendText, (service, camera) => this.sendSnapshot(service, camera, req, res)));
    const sendJsonError = (response: HttpResponseLike, status: number, error: string): void => sendJson(response, status, { error });
    router.get('/api/streams', (req, res) => void this.handle(req, res, sendJsonError, (service, camera) => this.sendStreams(service, camera, res)));
    router.get('/api/profiles', (req, res) => void this.handle(req, res, sendJsonError, (service, camera) => this.sendProfiles(service, camera, res)));
  }

  public stopStreams(): void {
    this.streams.forEach((stream) => stream.abort());
  }

  private async handle(
    req: HttpRequestLike,
    res: HttpResponseLike,
    sendError: (res: HttpResponseLike, status: number, message: string) => void,
    respond: (service: CameraService, camera: Camera) => void | Promise<void>
  ): Promise<void> {
    try {
      const { address } = req.query;
      if (typeof address !== 'string' || !address) {
        throw new ClientError('Missing address parameter', 400);
      }
      try {
        validateDeviceAddress(address);
      } catch (error) {
        throw new ClientError((error as Error).message, 400);
      }
      const service = this.getService();
      if (!service) {
        throw new ClientError('The plugin is not running', 503);
      }
      const camera = service.registry.find(address);
      if (!camera) {
        throw new ClientError('Device not found', 404);
      }
      await respond(service, camera);
    } catch (error) {
      sendError(res, getErrorStatus(error), (error as Error).message);
    }
  }

  private async sendSnapshot(service: CameraService, camera: Camera, req: HttpRequestLike, res: HttpResponseLike): Promise<void> {
    let frame;
    try {
      frame = await getSnapshot(service, camera, getProfileSelection(req.query));
    } catch (error) {
      if (error instanceof ClientError || error instanceof EmptyFrameError) {
        throw error;
      }
      throw new ClientError('Failed to fetch snapshot: ' + (error as Error).message, 500);
    }
    res.writeHead(200, {
      'Content-Type': String(frame.headers['content-type'] ?? 'image/jpeg'),
      'Content-Length': frame.body.length,
      'Cache-Control': 'no-cache',
      [CAPTURE_TIME_HEADER]: frame.capturedAt,
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(frame.body);
  }

  private async streamMjpeg(service: CameraService, camera: Camera, req: HttpRequestLike, res: HttpResponseLike): Promise<void> {
    const profile = getProfileSelection(req.query);
    // Report problems with a proper status before committing to a stream.
    await service.registry.ensureConnected(camera);
    if (profile !== undefined && !camera.device.getProfile(profile)) {
      throw new ClientError(`Profile not found: ${profile}`, 404);
    }
    if (this.getService() !== service) {
      throw new ClientError('The plugin is not running', 503);
    }
    if (res.destroyed) {
      // The viewer left while the camera was being connected.
      return;
    }
    if (this.streams.size >= MAX_MJPEG_STREAMS) {
      throw new ClientError('Too many active streams', 503);
    }
    const stream = startMjpegStream(res, {
      interval: service.snapshotInterval,
      getFrame: () => {
        // A camera that was switched off for long has been forgotten and found anew.
        const current = service.registry.find(camera.address);
        if (!current) {
          throw new ClientError('Device not found', 404);
        }
        if (!service.registry.isSame(camera, current)) {
          // Another camera has the address now, which the viewer has not asked for.
          return null;
        }
        return getSnapshot(service, current, profile);
      },
      onEnd: () => {
        clearInterval(accessTimer);
        this.streams.delete(stream);
      }
    });
    const accessTimer = setInterval(() => {
      if (!this.isStillAuthenticated(req)) {
        stream.abort();
      }
    }, config.websocket.pingInterval);
    accessTimer.unref();
    this.streams.add(stream);
  }

  private async sendStreams({ registry }: CameraService, camera: Camera, res: HttpResponseLike): Promise<void> {
    await registry.ensureConnected(camera);
    sendJson(res, 200, {
      streams: camera.device.getProfileList().map((profile) => ({
        name: profile.name,
        token: profile.token,
        rtsp: profile.stream.rtsp,
        http: profile.stream.http,
        udp: profile.stream.udp,
        snapshot: profile.snapshot,
        video: profile.video,
        audio: profile.audio
      }))
    });
  }

  private async sendProfiles({ registry }: CameraService, camera: Camera, res: HttpResponseLike): Promise<void> {
    await registry.ensureConnected(camera);
    sendJson(res, 200, {
      profiles: camera.device.getProfileList().map(({ token, name, video: { encoder } }) => ({
        token,
        name,
        resolution: encoder ? encoder.resolution : null,
        framerate: encoder ? encoder.framerate : null,
        encoding: encoder ? encoder.encoding : null
      })),
      current: camera.device.getCurrentProfile()?.token ?? null
    });
  }
}

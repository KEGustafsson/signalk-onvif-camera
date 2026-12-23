/** The state of the plugin as the server describes it; see lib/camera-state.ts. */

export type CameraStatus = 'idle' | 'connecting' | 'connected' | 'unauthorized' | 'unreachable';

export interface CameraProfile {
  token: string;
  name: string;
  width: number | null;
  height: number | null;
  encoding: string | null;
}

export interface Camera {
  address: string;
  name: string;
  status: CameraStatus;
  message: string | null;
  isConfigured: boolean;
  /** What the plugin configuration says about the camera, for administrators only. */
  settings: { name: string | null; userName: string | null; hasPassword: boolean } | null;
  hasPtz: boolean;
  model: string | null;
  profiles: CameraProfile[];
  previewProfile: string | null;
  snapshotUrl: string;
  mjpegUrl: string;
  streams: { rtsp: string; http: string };
}

export interface AppState {
  cameras: Camera[];
  snapshotInterval: number;
  environmentMode: string | null;
  canControl: boolean;
  canConfigure: boolean;
}

export interface Preset {
  token: string;
  name: string;
}

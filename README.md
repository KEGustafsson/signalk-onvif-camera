# signalk-onvif-camera

ONVIF Camera interface for Signal K. For IP cameras that support ONVIF control, fixed and PTZ.

## Installation

Install via the Signal K Appstore, or manually:

```bash
npm install signalk-onvif-camera
```

## Plugin Configuration

![config](doc/config.jpg)

- Enter ONVIF profile username and password
- Cameras on the server's networks are found automatically. Add a camera to the
  Camera List to give it a name or its own username and password, or when it
  cannot be found automatically, for example over a VPN or from a container
- A camera address can be an IP address, a host name or the URL of the ONVIF
  service, with a port if needed: `192.168.1.50`, `camera.local:8080` or
  `http://192.168.1.50:8000/onvif/device_service`. Without a port, the plugin
  finds it by searching. With a port, exactly that one is used, and the entry's
  username and password are not used for anything else at the same address

## ONVIF Camera Setup

Example of HikVision IP camera ONVIF configuration:

![onvif](doc/onvif.jpg)

- Add an ONVIF user to your IP camera if applicable

## Webapp

![webapp](doc/webapp.jpg)

Access the webapp from the Signal K Webapps menu by selecting "Signalk-onvif-camera".

## Camera Service

![service](doc/service.jpg)

- ONVIF cameras are discovered on the local networks of the server
- Select a device from the dropdown menu
- Press "Connect" to connect to the camera

## Camera Controls

![inuse](doc/inuse.jpg)

- PTZ controls: pan, tilt, and home button
- Zoom in/out
- Adjustable control speed
- Disconnect
- Hide/show controls

- If the browser loses its connection while someone is panning, tilting or zooming,
  the plugin stops the camera within a few seconds. A camera on its way to the
  home position continues to it

## Security

The plugin follows the security settings of the Signal K server. When security
is enabled:

| User level           | View cameras | Control PTZ, change profile |
| -------------------- | ------------ | --------------------------- |
| Not logged in        | No           | No                          |
| Read only            | Yes (\*)     | No                          |
| Read/write and admin | Yes (\*)     | Yes                         |

"Allow readonly access" in the server's security settings gives visitors who are
not logged in the same access as read-only users. PTZ commands are authorized
like PUT requests, so access control lists for `sensors.camera.ptz.*` apply.
In the webapp, permission to move cameras includes permission to stop them.

(\*) Signal K servers older than 2.31 restrict plugin HTTP routes, and thereby
camera images, to admin users.

## Image URLs

Other webapps and dashboards can show camera images from these URLs. `address`
is the camera's address as shown in the webapp, and `profile` optionally selects
a media profile by its token. The plugin connects to the camera when needed.

| URL                                                       | Content                          |
| --------------------------------------------------------- | -------------------------------- |
| `/plugins/signalk-onvif-camera/snapshot?address=<ip>`     | The current image                |
| `/plugins/signalk-onvif-camera/mjpeg?address=<ip>`        | An MJPEG video stream            |
| `/plugins/signalk-onvif-camera/api/streams?address=<ip>`  | RTSP and HTTP stream addresses   |
| `/plugins/signalk-onvif-camera/api/profiles?address=<ip>` | The media profiles of the camera |

With "Publish camera data to Signal K paths" enabled, the image URLs of each
connected camera are also available at `sensors.camera.<nickname>`.

## PTZ PUT API

For external plugins or apps, PTZ can also be controlled through Signal K's
standard [PUT / request](https://signalk.org/specification/1.7.0/doc/put.html)
mechanism, without speaking the plugin's WebSocket protocol. The plugin
registers PUT handlers on three paths (context `vessels.self`):

| Path                      | Value                                          | Action                          |
| ------------------------- | ---------------------------------------------- | ------------------------------- |
| `sensors.camera.ptz.move` | `{ "address": "<ip>", "speed": { "x": <-1..1>, "y": <-1..1>, "z": <-1..1> }, "timeout": <1..300> }` | Continuous pan/tilt/zoom move   |
| `sensors.camera.ptz.stop` | `{ "address": "<ip>" }` (or just `"<ip>"`)     | Stop pan/tilt/zoom              |
| `sensors.camera.ptz.home` | `{ "address": "<ip>", "speed": <0..1> }` (or just `"<ip>"`) | Go to the camera's home position |

The `address` is the camera's IP address or host name, as shown in the webapp. `speed` (for `move`) and `timeout`
are optional; `x`/`y`/`z` default to `0` and `timeout` defaults to `1` second.
For `home`, `speed` is optional; without it the camera uses its own default.
Fractional timeouts are rounded up to whole seconds. If the target camera has
been discovered but not yet connected, the plugin connects to it on demand
using the configured (per-camera or default) credentials before issuing the
command.

### HTTP example

```bash
# Pan right at half speed for 2 seconds
curl -X PUT http://localhost:3000/signalk/v1/api/vessels/self/sensors/camera/ptz/move \
  -H 'Content-Type: application/json' \
  -d '{"value": {"address": "192.168.1.50", "speed": {"x": 0.5, "y": 0, "z": 0}, "timeout": 2}}'

# Stop movement
curl -X PUT http://localhost:3000/signalk/v1/api/vessels/self/sensors/camera/ptz/stop \
  -H 'Content-Type: application/json' \
  -d '{"value": {"address": "192.168.1.50"}}'

# Return to home position
curl -X PUT http://localhost:3000/signalk/v1/api/vessels/self/sensors/camera/ptz/home \
  -H 'Content-Type: application/json' \
  -d '{"value": {"address": "192.168.1.50"}}'
```

### From another Signal K plugin

```js
// putSelfPath(path, value, updateCb) returns a Promise resolving to the result
app.putSelfPath('sensors.camera.ptz.move', {
  address: '192.168.1.50',
  speed: { x: 0.5, y: 0, z: 0 },
  timeout: 2
}, () => {}).then(result => app.debug('PTZ move result', result));
```

Handlers respond asynchronously with the standard Signal K PUT result. The
`statusCode` is `200` on success, `400` for invalid input, `404` when the
camera is neither in the Camera List nor discovered, `405` when the camera has no PTZ support, `409`
when the camera has no media profile selected or a later command has replaced
this one before it was sent, `502` when connecting to or commanding the camera
fails, and `503` while the plugin is not running.

### Runnable example

[`examples/ptz-control.js`](examples/ptz-control.js) is a dependency-free
Node.js script (requires Node.js 18+) that demonstrates the full API — move,
stop and home — including how to handle the asynchronous PUT result. Configure
it with environment variables and run it against your server:

```bash
SIGNALK_URL=http://localhost:3000 \
CAMERA_ADDRESS=192.168.1.50 \
SIGNALK_TOKEN=<optional-token> \
node examples/ptz-control.js
```

The script also exports its `ptzMove` / `ptzStop` / `ptzHome` helpers so you can
`require()` them from your own code.

## Development

```bash
npm install
npm run build       # Build frontend (cleans public/ first)
npm run dev         # Vite dev server
npm test            # Run tests with coverage
npm run lint        # Lint with ESLint
```

## Version control

See [CHANGELOG.md](CHANGELOG.md).

## Credits

https://github.com/futomi/node-onvif

## License

MIT

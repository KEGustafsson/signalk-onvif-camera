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
  cannot be found automatically, for example over a VPN or from a container.
  All this can be done in the [webapp](#webapp), too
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

### All cameras at a glance

![All cameras at a glance](doc/wall.jpg)

The webapp opens with live pictures of all cameras. Select one to see it large.
With a single camera, that is what opens right away.

Every picture tells how current it is: "Live", its age when it is more than a few
seconds old, or "No picture" when the camera has stopped responding. The age
counts from when the picture was taken, so a slow connection shows, too. A frozen
picture can therefore never pass for a live one.

Administrators can add cameras, enter missing passwords, and rename or remove
cameras without leaving the webapp. These changes are stored in the plugin
configuration.

### Steering a camera

![Steering a camera by dragging the picture](doc/live.jpg)

|                      | Touch                            | Mouse                          | Keyboard                         |
| -------------------- | -------------------------------- | ------------------------------ | -------------------------------- |
| Pan and tilt         | Drag the picture, or use the pad | Drag the picture               | Arrow keys, slowly with Shift    |
| Zoom                 | Pinch, or hold + or −            | Scroll                         | `+` and `-`                      |
| Home position        | House button                     | House button                   | `H`                              |
| Another camera       | Arrows beside the name           | Arrows beside the name         | `1` to `9`, Page up, Page down   |
| All cameras          | Tiles button                     | Tiles button                   | `Esc`                            |
| Full screen          | Full screen button               | Full screen button             | `F`                              |
| Night colors         | Moon button                      | Moon button                    | `N`                              |

- The further you drag from where you started, the faster the camera moves. It
  stops when you let go, and within seconds when the browser that moves it closes
  or loses its connection
- Save where the camera points under a name, such as "Dock lines", and return
  there with one tap. The positions are stored in the camera
- Cameras that cannot move are magnified by the same gestures instead, and so are
  all cameras for users who may not move them

### On a phone and at night

![On a phone, by day and at night](doc/phone.jpg)

- Night colors turn everything dim and red, including the pictures, to preserve
  night vision. They follow the Signal K path `environment.mode`, which plugins
  such as signalk-derived-data provide, until you choose otherwise
- On an upright phone, the controls are below the picture

### In dashboards

Bookmark the page while a camera is shown to open that camera directly, or show
it in another webapp or dashboard:

- `/signalk-onvif-camera/?camera=<address>` with controls
- `/signalk-onvif-camera/?camera=<address>&embed=1` with the picture only

"Details and settings" has these and other links to copy.

## Security

The plugin follows the security settings of the Signal K server. When security
is enabled:

| User level    | View cameras | Control PTZ, change profile | Set up cameras |
| ------------- | ------------ | --------------------------- | -------------- |
| Not logged in | No           | No                          | No             |
| Read only     | Yes (\*)     | No                          | No             |
| Read/write    | Yes (\*)     | Yes                         | No             |
| Admin         | Yes          | Yes                         | Yes            |

"Allow readonly access" in the server's security settings gives visitors who are
not logged in the same access as read-only users. PTZ commands are authorized
like PUT requests, so access control lists for `sensors.camera.ptz.*` apply.
In the webapp, permission to move cameras includes permission to stop them, and
saving or deleting positions needs permission for `sensors.camera`.

(\*) Signal K servers older than 2.31 restrict plugin HTTP routes to admin users.
There, the webapp works for everyone, but the [image URLs](#image-urls) do not.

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

The `X-Captured-At` header of each image, also within the video stream, tells when
it was requested from the camera, in milliseconds since 1970.

With "Publish camera data to Signal K paths" enabled, the image URLs of each
connected camera are also available at `sensors.camera.<nickname>`.

## PTZ PUT API

For external plugins or apps, PTZ can also be controlled through Signal K's
standard [PUT / request](https://signalk.org/specification/1.7.0/doc/put.html)
mechanism, without speaking the plugin's WebSocket protocol. The plugin
registers PUT handlers on four paths (context `vessels.self`):

| Path                      | Value                                          | Action                          |
| ------------------------- | ---------------------------------------------- | ------------------------------- |
| `sensors.camera.ptz.move` | `{ "address": "<ip>", "speed": { "x": <-1..1>, "y": <-1..1>, "z": <-1..1> }, "timeout": <1..300> }` | Continuous pan/tilt/zoom move   |
| `sensors.camera.ptz.stop` | `{ "address": "<ip>" }` (or just `"<ip>"`)     | Stop pan/tilt/zoom              |
| `sensors.camera.ptz.preset` | `{ "address": "<ip>", "preset": "<name or token>" }` | Go to a position saved in the camera |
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
camera is neither in the Camera List nor discovered or has no such preset, `405` when the camera has no PTZ support, `409`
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
npm run build       # Build the plugin (dist/) and the webapp (public/)
npm run dev         # Serve the webapp with live reload
npm test            # Run tests with coverage
npm run lint        # Lint with ESLint
npm run typecheck   # Check types
```

Development requires Node.js 20.19 or later. `npm run dev` expects a Signal K
server with the plugin at `http://localhost:3000`; set `SIGNALK_URL` to use
another one.

The tests run the plugin with real HTTP and WebSocket connections against
simulated cameras; see [`test/helpers`](test/helpers).

## Version control

See [CHANGELOG.md](CHANGELOG.md).

## Credits

https://github.com/futomi/node-onvif

## License

MIT

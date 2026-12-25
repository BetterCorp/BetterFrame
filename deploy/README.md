# BetterFrame deployment

## Deployment shapes

BetterFrame ships as **two artifacts**, deployable in any combination:

| Variant      | What it runs                              | Where it runs                |
|--------------|-------------------------------------------|------------------------------|
| **bf-server**| Docker compose (server + proxy + PostgreSQL)| Coolify / VM / on-prem box   |
| **bf-client**| Rust kiosk binary + Sway + A/B OS        | Pi 5 or x86 wall PC          |
| **Windows**  | Native agent/app + RTSP camera rendering | Windows wall PC              |
| *bf-aio*     | Both, single Pi                            | **Demo / single-site only**  |

The `bf-aio` mode (server + kiosk colocated on one Pi) is the simplest install
but couples failure domains — when the Pi dies, you lose both the displays it
drives AND the management plane for any other kiosks. Use for demos or a
single-display site. For anything else, run `bf-server` separately and have
`bf-client` Pis point at it.

### bf-server (Docker compose, Coolify-friendly)

Pull the repo on the host. Configure via env (overrides `sec-config.yaml`):

```
BF_PG_PASSWORD=<random database password>
BF_BP_ENABLED=true
BF_BP_CONTROL_PLANE_URL=<BP control plane URL>
BF_SELF_URL=http://server:18080
BF_FIRMWARE_SIGNING_KEY=        # optional server-owned key for ioBOX firmware
BF_CLIENT_FIRMWARE_PUBLIC_KEY=  # vendor public PEM used to verify client releases
BF_MQTT_URL=                     # optional MQTT telemetry export
```

In Coolify: create a Docker compose stack pointing at the repo's
`docker-compose.coolify.yml` (repo root), inject the env vars, set a domain on the
`angie` service. Use `deploy/scripts/backup-stack.sh` for coordinated encrypted PostgreSQL,
server-key, and Node-RED backups. See [backup recovery](../docs/backup-recovery.md);
legacy browser SQLite archives cannot restore this stack.

Node-RED is optional. See [BP automation and legacy compatibility hosting](../docs/betterportal-automation.md)
for the webhook/SSE contract and `compose.nodered.yaml`. Existing FlowFuse dashboard
layouts still require compatibility hosting until their URLs are migrated.

### bf-client (kiosk Pi)

```bash
sudo apt install -y git
git clone https://github.com/BetterCorp/BetterFrame.git ~/betterframe
sudo BF_CLIENT_FIRMWARE_PUBLIC_KEY_FILE=/path/to/client-firmware-signing.pub.pem \
  ~/betterframe/deploy/scripts/setup-pi-kiosk.sh client
```

The installer validates and persists the vendor public key for later rebuilds;
the environment override is only required on first install or key rotation.

Pairs with whichever `bf-server` is set in `/etc/default/betterframe-kiosk`
(`BETTERFRAME_SERVER=http://<server-host>`).

Client release builds require the vendor private PEM in the GitHub Actions
secret `BF_CLIENT_FIRMWARE_SIGNING_KEY`. Generate the pair with
`scripts/gen-firmware-signing-key.sh`; configure only its public PEM on the
server as `BF_CLIENT_FIRMWARE_PUBLIC_KEY`.
Re-import existing client releases with vendor signatures before deploying the
new trust root; server-signed client artifacts are intentionally rejected.

## Recommended: Docker services + native kiosk

Run server, Angie/nginx, and Node-RED in Docker Compose. Only Angie publishes a
host port. The BetterFrame backend ports and Node-RED are internal to the Docker
network, which forces `/nrdp/`, `/in/kiosk/`, and admin traffic through the
proxy auth rules.

```bash
cd /opt/betterframe
docker compose up -d --build      # from repo root
```

Published:

- `80` -> Angie/nginx public edge

Internal only:

- `18080` -> admin service
- `18081` -> kiosk API service
- `18082` -> kiosk WebSocket service
- `1880` -> Node-RED

Access first-run setup at:

```text
http://<pi-ip>/setup
```

Node-RED editor is reachable only through:

```text
http://<pi-ip>/nrdp/
```

The proxy has four route surfaces. Node-RED editor/dashboard requests are
routed to the tenant authenticated by the session or kiosk key:

- BetterFrame web/API: `/`, `/setup`, `/admin/*`, `/auth/*`, `/static/*`,
  `/api/admin/*`, `/api/kiosk/*`, `/api/iobox/*`, `/api/pair/*`, `/ws/kiosk`
- Kiosk-only Node-RED ingress: `/in/kiosk/<node-red-path>`
- Kiosk-only Node-RED dashboards: `/dash/*`
- Public Node-RED HTTP-in URLs: `/in/public/<tenant-slug>/<node-red-path>`

For example, the default tenant's Node-RED `http in` node at `/test1` is public
at `http://<host>/in/public/default/test1`. Kiosk-authenticated traffic to the
same path uses `http://<host>/in/kiosk/test1` and derives the tenant from the
kiosk key.

Do not publish `18080`, `18081`, `18082`, or `1880` on the host.

If migrating from an older native install, stop the old host daemons first:

```bash
sudo systemctl disable --now betterframe-server betterframe-nodered angie nginx 2>/dev/null || true
```

## Kiosk

The kiosk still runs natively on the Pi because it needs Wayland/HDMI, GTK,
GStreamer, display power control, and local hardware access.

### Operator Console

The Operator Console uses the [native SimpleVMS plugin](../integrations/simplevms/README.md)
for live preview and recording export. Configure the kiosk's SimpleVMS connection,
then enable **Operator Console**, enter its stable hostname/IP, and install the
linked trust certificate on operator stations. Open
`https://<kiosk-host>:18443/operator/` and enter the single-use enrollment code.

Imported cameras are available on the owning and linked kiosks independently of
layout assignment. Recording configuration remains in SimpleVMS. BetterFrame
receives camera/group changes and sends no recording settings to the recorder.

For installation on an existing Linux desktop or standalone dedicated kiosk,
use the root installer:

```sh
sudo ./setup.sh
```

It installs prerequisites, configures the appropriate startup service and
writable app-update paths, and preserves pairing state. See
[Linux installation and repair](../docs/linux-install.md) for desktop/dedicated
options and [the main README](../README.md#point-the-app-at-your-server) for
server selection. Point kiosks at the proxy URL, not direct backend ports.

## Native server mode

Native server mode is for development only. Run it manually when debugging; do
not install host daemons for BetterFrame server, Angie, or Node-RED in
production. The Docker stack owns those services.

### Android display dashboard sessions

Android dashboard initialization uses the assigned page's `/_setup` and
Socket.IO routes. The API signs a tenant-bound page scope for the manager;
the proxy overwrites caller-supplied scope headers. The manager validates the
signature and the tenant before forwarding the scope to the tenant runtime.
No manager credential is exposed to the browser or tenant process.

The runtime filters dashboard configuration, widget data, broadcasts (including
binary data), and widget actions to the assigned pages. New configuration on
redeploy recalculates allowed widget IDs. Unknown custom socket events,
third-party widgets with custom client modules, UI-wide templates and UI control
messages are not enabled for Android display sessions. Admin sessions keep the
normal complete dashboard. Never work around rendering errors by granting an
Android display the admin or raw kiosk session cookie.

Transport leases expire after 60 seconds. Closing the engine transport causes
the standard Socket.IO client to reconnect through authentication, so layout
reassignment, disabled devices and rotated credentials revoke an existing socket
within 60 seconds. A server/proxy/Node-RED deployment is required together; no
manual flow migration or device re-pairing is needed.

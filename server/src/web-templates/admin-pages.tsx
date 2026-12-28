import { escapeText } from "./escape-text.js";
import { WebPermissionsEditor } from "./web-permissions-editor.js";
import { SimpleVmsKioskCard } from "./simple-vms-pages.js";
import type { SimpleVmsSummary } from "../shared/simple-vms.js";
import { webPermissionsForm } from "../shared/web-permissions.js";
import { WebActionsEditor } from "./web-actions-editor.js";
import type { WebActions } from "../shared/web-actions.js";
import { smartUrlFormDraft } from "../shared/smart-url.js";
import { effectiveFirmwareChannel, kioskDebugEnabled, kioskDebugRequirement } from "../shared/kiosk-channels.js";
/**
 * Admin page templates: overview, cameras, kiosks, account, etc.
 */
import { js } from "jsx-htmx";
import { isAndroidViewer, supportsAndroidStandby } from "../shared/android-viewer.js";
import { formatTimeFallback, Layout, LocalTime, localTimeData } from "./layout.js";
import type {
  AuditEntry,
  Camera,
  CameraDevice,
  CameraEventSubscription,
  Display,
  Entity,
  FirmwareRelease,
  FirmwareRollout,
  IoBox,
  IoBoxFirmwareRelease,
  IoBoxInputMapping,
  IoBoxModel,
  IoBoxSerial,
  Kiosk,
  KioskGpioBinding,
  Label,
  Layout as LayoutType,
  LayoutCell,
  OsUpdateRelease,
  OsUpdateRollout,
  PairingCode,
  EventLog,
  Tenant,
} from "../shared/types.js";
import type { UpdateSchedule } from "../shared/update-schedule.js";
import { firmwareTargetLabel, normalizeFirmwareTarget } from "../shared/firmware-targets.js";

// ---- ioBOX ------------------------------------------------------------------

interface IoBoxPageProps {
  user: string;
  boxes: IoBox[];
  models: IoBoxModel[];
  serials: IoBoxSerial[];
  displays: Display[];
  firmwareReleases: IoBoxFirmwareRelease[];
  error?: string;
}

export function IoBoxesPage(props: IoBoxPageProps) {
  const modelById = new Map(props.models.map((m) => [m.id, m]));
  return (
    <Layout title="ioBOX" user={props.user} activeNav="iobox" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <div class="section-header">
        <h2 class="section-title">ioBOX Devices</h2>
        <div style="display:flex; gap:0.5rem">
          <a href="/admin/iobox/models" class="btn btn-ghost">Models</a>
          <a href="/admin/iobox/serials" class="btn btn-ghost">Serials</a>
        </div>
      </div>
      <div class="table-wrap" style="margin-bottom:1.5rem">
        <table>
          <thead><tr><th>Name</th><th>Serial</th><th>Model</th><th>Display</th><th>Route</th><th>Firmware</th><th>Last Seen</th></tr></thead>
          <tbody>
            {props.boxes.length === 0 ? (
              <tr><td colspan="7" style="text-align:center; color:#999; padding:2rem">No ioBOX devices paired</td></tr>
            ) : props.boxes.map((box) => {
              const display = props.displays.find((d) => d.id === box.assigned_display_id);
              return (
                <tr>
                  <td><a href={`/admin/iobox/${box.id}`}><strong>{box.name}</strong></a></td>
                  <td><code>{box.serial}</code></td>
                  <td>{modelById.get(box.model_id)?.name ?? box.model_id}</td>
                  <td>{display ? <a href={`/admin/displays/${display.id}`}>{display.name}</a> : <span style="color:#999">unassigned</span>}</td>
                  <td><span class="badge badge-gray">{box.route_mode}</span></td>
                  <td>{box.firmware_version ?? "—"}</td>
                  <td>{box.last_seen_at ? <LocalTime value={box.last_seen_at} /> : "never"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div class="section-header"><h2 class="section-title">Registered Unpaired Serials</h2></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Serial</th><th>Model</th><th>Last Seen</th><th>Status</th></tr></thead>
          <tbody>
            {props.serials.filter((s) => !s.paired_iobox_id).length === 0 ? (
              <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No registered unpaired serials</td></tr>
            ) : props.serials.filter((s) => !s.paired_iobox_id).map((s) => (
              <tr>
                <td><code>{s.serial}</code></td>
                <td>{modelById.get(s.model_id)?.name ?? s.model_id}</td>
                <td>{s.last_seen_at ? <LocalTime value={s.last_seen_at} /> : "never"}</td>
                <td>{s.last_seen_at ? <span class="badge badge-green">active unpaired</span> : <span class="badge badge-gray">inactive unpaired</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="section-header" style="margin-top:1.5rem"><h2 class="section-title">Firmware Releases</h2></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Version</th><th>Channel</th><th>Model</th><th>Size</th><th>Uploaded</th><th>Status</th></tr></thead>
          <tbody>
            {props.firmwareReleases.length === 0 ? (
              <tr><td colspan="6" style="text-align:center; color:#999; padding:2rem">No ioBOX firmware releases imported</td></tr>
            ) : props.firmwareReleases.map((r) => (
              <tr>
                <td><code>{r.version}</code></td>
                <td>{r.channel}</td>
                <td>{r.model_id ? (modelById.get(r.model_id)?.name ?? r.model_id) : "all models"}</td>
                <td>{String(r.size_bytes)} bytes</td>
                <td><LocalTime value={r.uploaded_at} /></td>
                <td>{r.yanked_at ? <span class="badge badge-gray">yanked</span> : <span class="badge badge-green">active</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

export function IoBoxModelsPage(props: { user: string; models: IoBoxModel[]; error?: string }) {
  const defaultPorts = "usb_otg|USB OTG|usb_hid|input";
  return (
    <Layout title="ioBOX Models" user={props.user} activeNav="iobox-models" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <div class="section-header">
        <h2 class="section-title">Model Definitions</h2>
        <a href="/admin/iobox" class="btn btn-ghost">Back</a>
      </div>
      <div class="two-col">
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>Name</th><th>Variant</th><th>Ports</th></tr></thead>
            <tbody>
              {props.models.length === 0 ? (
                <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No models defined</td></tr>
              ) : props.models.map((m) => (
                <tr>
                  <td><code>{m.id}</code></td>
                  <td><a href={`/admin/iobox/models/${m.id}`}><strong>{m.name}</strong></a></td>
                  <td><span class="badge badge-blue">{m.hardware_variant}</span></td>
                  <td>{String(m.ports_json.length)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <form method="post" action="/admin/iobox/models" class="card">
          <h3 style="margin-top:0">Create Model</h3>
          <div class="form-group"><label>ID</label><input name="id" class="form-input" placeholder="ioBOX-WIFI" required /></div>
          <div class="form-group"><label>Name</label><input name="name" class="form-input" placeholder="ioBOX Wi-Fi" required /></div>
          <div class="form-group"><label>Description</label><input name="description" class="form-input" /></div>
          <div class="form-group"><label>Hardware Variant</label><select name="hardware_variant" class="form-input"><option value="ethernet">Ethernet</option><option value="wifi">Wi-Fi only</option></select></div>
          <div class="form-group">
            <label>Capabilities</label>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.35rem; font-size:0.9rem">
              {["keyboard", "mouse", "usb_hid", "rs485", "joystick", "gpio_inputs", "gpio_outputs", "presence", "leds", "relays"].map((cap) => (
                <label><input type="checkbox" name={`cap_${cap}`} value="1" checked={["keyboard", "mouse", "usb_hid"].includes(cap)} /> {cap}</label>
              ))}
              <label><input type="checkbox" name="cap_wifi_provisioning" value="1" checked /> wifi_provisioning</label>
            </div>
          </div>
          <div class="form-group"><label>Ports</label><textarea name="ports_text" class="form-input" rows="5">{defaultPorts}</textarea></div>
          <div class="form-group"><label>Extra Capabilities JSON</label><textarea name="extra_capabilities_json" class="form-input" rows="3">{`{}`}</textarea></div>
          <div class="form-group"><label>Extra Ports JSON</label><textarea name="extra_ports_json" class="form-input" rows="4">{`[]`}</textarea></div>
          <button class="btn btn-primary" type="submit">Create</button>
        </form>
      </div>
    </Layout>
  );
}

export function IoBoxModelEditPage(props: { user: string; model: IoBoxModel; error?: string }) {
  const m = props.model;
  const caps = m.capabilities_json ?? {};
  const portsText = (m.ports_json ?? []).map((p: any) => `${p.id ?? ""}|${p.label ?? ""}|${p.kind ?? ""}|${p.direction ?? "input"}`).join("\n");
  return (
    <Layout title={`ioBOX Model: ${m.name}`} user={props.user} activeNav="iobox-models" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <form method="post" action={`/admin/iobox/models/${m.id}`} class="card" style="max-width:900px">
        <div class="form-group"><label>ID</label><input class="form-input" value={m.id} disabled /></div>
        <div class="form-group"><label>Name</label><input name="name" class="form-input" value={m.name} required /></div>
        <div class="form-group"><label>Description</label><input name="description" class="form-input" value={m.description ?? ""} /></div>
        <div class="form-group"><label>Hardware Variant</label><select name="hardware_variant" class="form-input"><option value="ethernet" selected={m.hardware_variant === "ethernet"}>Ethernet</option><option value="wifi" selected={m.hardware_variant === "wifi"}>Wi-Fi only</option></select></div>
        <div class="form-group"><label>Firmware Track</label><input name="firmware_track" class="form-input" value={m.firmware_track} /></div>
        <div class="form-group">
          <label>Capabilities</label>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:0.35rem; font-size:0.9rem">
            {["keyboard", "mouse", "usb_hid", "rs485", "joystick", "gpio_inputs", "gpio_outputs", "presence", "leds", "relays", "wifi_provisioning"].map((cap) => (
              <label><input type="checkbox" name={`cap_${cap}`} value="1" checked={caps[cap] === true} /> {cap}</label>
            ))}
          </div>
        </div>
        <div class="form-group"><label>Ports</label><textarea name="ports_text" class="form-input" rows="8">{portsText}</textarea></div>
        <div class="form-group"><label>Extra Capabilities JSON</label><textarea name="extra_capabilities_json" class="form-input" rows="4">{`{}`}</textarea></div>
        <div class="form-group"><label>Extra Ports JSON</label><textarea name="extra_ports_json" class="form-input" rows="6">{`[]`}</textarea></div>
        <button class="btn btn-primary" type="submit">Save</button>
        <a href="/admin/iobox/models" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
      </form>
    </Layout>
  );
}

export function IoBoxSerialsPage(props: { user: string; serials: IoBoxSerial[]; models: IoBoxModel[]; error?: string }) {
  const modelById = new Map(props.models.map((m) => [m.id, m]));
  return (
    <Layout title="ioBOX Serials" user={props.user} activeNav="iobox-serials" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <div class="two-col">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Serial</th><th>Model</th><th>Pairing</th><th>Last Seen</th></tr></thead>
            <tbody>{props.serials.length === 0 ? <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No serials registered</td></tr> : props.serials.map((s) => <tr><td><code>{s.serial}</code></td><td>{modelById.get(s.model_id)?.name ?? s.model_id}</td><td>{s.paired_iobox_id ? <span class="badge badge-green">paired</span> : <span class="badge badge-gray">unpaired</span>}</td><td>{s.last_seen_at ? <LocalTime value={s.last_seen_at} /> : "never"}</td></tr>)}</tbody>
          </table>
        </div>
        <form method="post" action="/admin/iobox/serials" class="card">
          <h3 style="margin-top:0">Register Serial</h3>
          <div class="form-group"><label>Serial</label><input name="serial" class="form-input" required /></div>
          <div class="form-group"><label>Device provisioning secret (USB serial console)</label><input name="provisioning_secret" type="password" class="form-input" minlength="64" maxlength="64" required autocomplete="off" /></div>
          <div class="form-group"><label>Model</label><select name="model_id" class="form-input" required>{props.models.map((m) => <option value={m.id}>{m.name}</option>)}</select></div>
          <div class="form-group"><label>Notes</label><input name="notes" class="form-input" /></div>
          <button class="btn btn-primary" type="submit">Register</button>
          <a href="/admin/iobox" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
        </form>
      </div>
    </Layout>
  );
}

export function IoBoxDetailPage(props: { user: string; box: IoBox; model: IoBoxModel | null; displays: Display[]; mappings: IoBoxInputMapping[]; firmwareReleases: IoBoxFirmwareRelease[]; error?: string }) {
  const box = props.box;
  const releases = props.firmwareReleases.filter((r) => !r.yanked_at && (r.model_id == null || r.model_id === box.model_id));
  return (
    <Layout title={`ioBOX: ${box.name}`} user={props.user} activeNav="iobox" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <div class="two-col">
        <form method="post" action={`/admin/iobox/${box.id}`} class="card">
          <h3 style="margin-top:0">Device</h3>
          <div class="form-group"><label>Name</label><input name="name" class="form-input" value={box.name} required /></div>
          <div class="form-group"><label>Serial</label><input class="form-input" value={box.serial} disabled /></div>
          <div class="form-group"><label>Model</label><input class="form-input" value={props.model?.name ?? box.model_id} disabled /></div>
          <div class="form-group"><label>Assigned Display</label><select name="assigned_display_id" class="form-input"><option value="">Unassigned</option>{props.displays.map((d) => <option value={d.id} selected={box.assigned_display_id === d.id}>{d.name}</option>)}</select></div>
          <div class="form-group"><label><input type="checkbox" name="enabled" value="1" checked={box.enabled} /> Enabled</label></div>
          <button class="btn btn-primary" type="submit">Save</button>
          <a href="/admin/iobox" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
        </form>
        <div class="card">
          <h3 style="margin-top:0">Status</h3>
          <p>Route: <span class="badge badge-gray">{box.route_mode}</span></p>
          <p>Firmware: {box.firmware_version ?? "—"}</p>
          {box.firmware_last_attempt_version ? <p>Last OTA: {box.firmware_last_attempt_version}{box.firmware_last_error ? <span style="color:#a00"> — {box.firmware_last_error}</span> : null}</p> : null}
          <p>Config: {String(box.config_applied_version)} / {String(box.config_version)}</p>
          <p>Last seen: {box.last_seen_at ? <LocalTime value={box.last_seen_at} /> : "never"}</p>
          <p>IP: {box.local_last_ip ?? "—"}</p>
        </div>
      </div>
      <div class="card" style="margin-top:1.5rem; max-width:760px">
        <h3 style="margin-top:0">Firmware OTA</h3>
        <form method="post" action={`/admin/iobox/${box.id}/firmware`} style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem; align-items:end">
          <div class="form-group">
            <label>Channel</label>
            <select name="channel" class="form-input">
              {(["stable", "beta", "dev"] as const).map((c) => <option value={c} selected={box.firmware_channel === c}>{c}</option>)}
            </select>
          </div>
          <div class="form-group">
            <label>Pin to version</label>
            <select name="target_version" class="form-input">
              <option value="">-- follow channel --</option>
              {releases.map((r) => (
                <option value={r.version} selected={box.firmware_target_version === r.version}>
                  {r.version} ({r.channel}, {r.model_id ?? "all models"})
                </option>
              ))}
            </select>
          </div>
          <div style="grid-column:1/-1">
            <button class="btn btn-primary" type="submit">Save OTA Policy</button>
          </div>
        </form>
      </div>
      <div class="section-header" style="margin-top:1.5rem"><h2 class="section-title">Input Mappings</h2></div>
      <div class="two-col">
        <div class="table-wrap"><table><thead><tr><th>Source</th><th>Action</th><th>Target</th><th></th></tr></thead><tbody>{props.mappings.length === 0 ? <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No mappings</td></tr> : props.mappings.map((m) => <tr><td><code>{m.source_kind}</code> {JSON.stringify(m.match_json)}</td><td><code>{m.action}</code></td><td>{m.target_kind}</td><td><form method="post" action={`/admin/iobox/${box.id}/mappings/${m.id}/delete`} style="display:inline"><button class="btn btn-sm btn-ghost" type="submit">Delete</button></form></td></tr>)}</tbody></table></div>
        <form method="post" action={`/admin/iobox/${box.id}/mappings`} class="card">
          <h3 style="margin-top:0">Add Mapping</h3>
          <div class="form-group"><label>Source Kind</label><input name="source_kind" class="form-input" placeholder="keyboard" required /></div>
          <div class="form-group"><label>Match JSON</label><textarea name="match_json" class="form-input" rows="4">{`{"code":"Digit1","action":"down"}`}</textarea></div>
          <div class="form-group"><label>Target Kind</label><input name="target_kind" class="form-input" placeholder="camera" required /></div>
          <div class="form-group"><label>Action</label><input name="action" class="form-input" placeholder="ptz.goto_preset" required /></div>
          <div class="form-group"><label>Params JSON</label><textarea name="params_json" class="form-input" rows="4">{`{"camera_id":"","presetToken":"1"}`}</textarea></div>
          <button class="btn btn-primary" type="submit">Add</button>
        </form>
      </div>
    </Layout>
  );
}

// ---- Overview ---------------------------------------------------------------

interface OverviewProps {
  user: string;
  cameraCount: number;
  kioskCount: number;
  onlineKioskCount: number;
  layoutCount: number;
  events: EventLog[];
  cameraNames: Map<string, string>;
  kioskNames: Map<string, string>;
  ioBoxNames: Map<string, string>;
}

export function OverviewPage(props: OverviewProps) {
  return (
    <Layout title="Overview" user={props.user} activeNav="overview">
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">Cameras</div>
          <div class="stat-value">{String(props.cameraCount)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Kiosks</div>
          <div class="stat-value">{String(props.kioskCount)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Kiosks Online</div>
          <div class="stat-value">{String(props.onlineKioskCount)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Displays</div>
          <div class="stat-value">{String(props.layoutCount)}</div>
        </div>
      </div>

      <div class="section-header">
        <h2 class="section-title">Quick Links</h2>
      </div>
      <div class="stats-grid" style="margin-bottom:1.5rem">
        <a href="/admin/cameras/new" class="card" style="text-decoration:none; color:inherit">
          <strong>Add Camera</strong>
          <div style="color:#666; font-size:0.85rem">RTSP or ONVIF</div>
        </a>
        <a href="/admin/kiosks" class="card" style="text-decoration:none; color:inherit">
          <strong>Pair Kiosk</strong>
          <div style="color:#666; font-size:0.85rem">Enter pairing code</div>
        </a>
        <a href="/nrdp/" class="card" style="text-decoration:none; color:inherit">
          <strong>Rule Engine</strong>
          <div style="color:#666; font-size:0.85rem">Node-RED dashboard</div>
        </a>
      </div>

      <div class="section-header">
        <h2 class="section-title">Recent Events</h2>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Topic</th>
              <th>Source</th>
              <th>Payload</th>
            </tr>
          </thead>
          <tbody>
            {props.events.length === 0 ? (
              <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No events yet</td></tr>
            ) : (
              props.events.map((ev) => {
                const cameraName = ev.source_camera_id ? props.cameraNames.get(ev.source_camera_id) : null;
                const kioskName = ev.source_kiosk_id ? props.kioskNames.get(ev.source_kiosk_id) : null;
                const ioBoxName = ev.source_iobox_id ? props.ioBoxNames.get(ev.source_iobox_id) : null;
                const dialogId = `event-${ev.id}`;
                return (
                  <tr>
                    <td style="white-space:nowrap; font-size:0.8rem"><LocalTime value={ev.received_at} format="event" /></td>
                    <td>{ev.topic}</td>
                    <td>
                      {cameraName && ev.source_camera_id ? <a href={`/admin/cameras/${ev.source_camera_id}`}>{cameraName}</a>
                        : ioBoxName && ev.source_iobox_id ? <a href={`/admin/iobox/${ev.source_iobox_id}`}>{ioBoxName}</a>
                        : kioskName && ev.source_kiosk_id ? <a href={`/admin/kiosks/${ev.source_kiosk_id}`}>{kioskName}</a>
                        : <span class="badge badge-gray">{ev.source_type}</span>}
                    </td>
                    <td style="font-size:0.8rem; max-width:300px">
                      <button class="btn btn-sm btn-ghost" type="button" onclick={`document.getElementById('${dialogId}').showModal()`} style="max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">
                        {JSON.stringify(ev.payload)}
                      </button>
                      <dialog id={dialogId} aria-labelledby={`${dialogId}-title`} style="width:min(760px, calc(100vw - 2rem)); max-height:calc(100vh - 2rem); border:0; border-radius:12px; padding:1.25rem; box-shadow:0 20px 60px rgba(0,0,0,.35)">
                        <div style="display:flex; justify-content:space-between; gap:1rem; align-items:start">
                          <h2 id={`${dialogId}-title`} style="margin:0">Event details</h2>
                          <form method="dialog"><button class="btn btn-sm btn-ghost" aria-label="Close event details">Close</button></form>
                        </div>
                        <dl style="display:grid; grid-template-columns:max-content 1fr; gap:.5rem 1rem; margin:1rem 0">
                          <dt>Event ID</dt><dd style="margin:0"><code>{ev.id}</code></dd>
                          <dt>Received</dt><dd style="margin:0"><LocalTime value={ev.received_at} format="event" /></dd>
                          <dt>Ingress path</dt><dd style="margin:0"><code>{ev.ingress_path ?? "Not recorded"}</code></dd>
                          <dt>Source type</dt><dd style="margin:0">{ev.source_type}</dd>
                          <dt>Topic</dt><dd style="margin:0"><code>{ev.topic}</code></dd>
                          <dt>Property op</dt><dd style="margin:0">{ev.property_op ?? "—"}</dd>
                          <dt>Camera</dt><dd style="margin:0">{ev.source_camera_id ? <a href={`/admin/cameras/${ev.source_camera_id}`}>{cameraName ?? ev.source_camera_id}</a> : "—"}</dd>
                          <dt>Kiosk</dt><dd style="margin:0">{ev.source_kiosk_id ? <a href={`/admin/kiosks/${ev.source_kiosk_id}`}>{kioskName ?? ev.source_kiosk_id}</a> : "—"}</dd>
                          <dt>ioBOX</dt><dd style="margin:0">{ev.source_iobox_id ? <a href={`/admin/iobox/${ev.source_iobox_id}`}>{ioBoxName ?? ev.source_iobox_id}</a> : "—"}</dd>
                          <dt>Node-RED</dt><dd style="margin:0">{ev.forwarded_to_nodered ? "Forwarded" : "Not forwarded"}</dd>
                        </dl>
                        <h3>Payload</h3>
                        <pre style="white-space:pre-wrap; overflow-wrap:anywhere; max-height:45vh; overflow:auto; background:#111827; color:#e5e7eb; padding:1rem; border-radius:8px">{JSON.stringify(ev.payload, null, 2)}</pre>
                      </dialog>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Cameras ----------------------------------------------------------------

interface CamerasProps {
  user: string;
  cameras: Camera[];
  devices: CameraDevice[];
  streamCounts: Map<string, number>;
  activeKiosks: Map<string, number>;
}

export function CamerasPage(props: CamerasProps) {
  const deviceById = new Map(props.devices.map((device) => [device.id, device]));
  return (
    <Layout title="Cameras" user={props.user} activeNav="cameras">
      <div class="section-header">
        <h2 class="section-title">Devices</h2>
        <a href="/admin/cameras/discover" class="btn btn-primary">Add ONVIF Device</a>
      </div>
      <div class="table-wrap" style="margin-bottom:1.5rem">
        <table>
          <thead><tr><th>Name</th><th>Endpoint</th><th>Cameras</th></tr></thead>
          <tbody>
            {props.devices.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">No ONVIF devices configured</td></tr>
            ) : props.devices.map((device) => (
              <tr>
                <td><a href={`/admin/camera-devices/${device.id}`}><strong>{device.name}</strong></a></td>
                <td><code>{device.host}:{String(device.port)}</code></td>
                <td>{String(props.cameras.filter((camera) => camera.device_id === device.id).length)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="section-header">
        <h2 class="section-title">All Cameras</h2>
        <a href="/admin/cameras/new" class="btn btn-ghost">Add Standalone RTSP Camera</a>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Device</th>
              <th>Streams</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {props.cameras.length === 0 ? (
              <tr><td colspan="5" style="text-align:center; color:#999; padding:2rem">No cameras configured</td></tr>
            ) : (
              props.cameras.map((cam) => {
                const streams = props.streamCounts.get(cam.id) ?? 0;
                const active = props.activeKiosks.get(cam.id) ?? 0;
                const health = !cam.enabled ? "gray"
                  : streams === 0 ? "red"
                  : active > 0 ? "green"
                  : "yellow";
                const healthLabel = !cam.enabled ? "Disabled"
                  : streams === 0 ? "No streams"
                  : active > 0 ? `Live (${active} kiosk${active > 1 ? "s" : ""})`
                  : "Idle";
                return (
                  <tr>
                    <td>
                      <span style={`display:inline-block;width:8px;height:8px;border-radius:50%;background:${health === "green" ? "#2a2" : health === "yellow" ? "#ca0" : health === "red" ? "#c22" : "#888"};margin-right:8px;vertical-align:middle`} />
                      <a href={`/admin/cameras/${cam.id}`}><strong>{cam.name}</strong></a>
                    </td>
                    <td><span class="badge badge-blue">{cam.type.toUpperCase()}</span></td>
                    <td>{cam.device_id && deviceById.get(cam.device_id)
                      ? <a href={`/admin/camera-devices/${cam.device_id}`}>{deviceById.get(cam.device_id)!.name}</a>
                      : <span style="color:#999">Standalone</span>}</td>
                    <td>{String(streams)}</td>
                    <td><span class={`badge badge-${health}`}>{healthLabel}</span></td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

interface CameraDeviceEditProps {
  user: string;
  device: CameraDevice;
  cameras: Camera[];
  kiosks: Kiosk[];
  labels: Array<{ label_id: string; name: string }>;
  allLabels: Label[];
  success?: string;
  error?: string;
}

export function CameraDeviceEditPage(props: CameraDeviceEditProps) {
  const defaults = props.device.layout_defaults_json ?? {};
  const input = defaults["input_options_json"] && typeof defaults["input_options_json"] === "object"
    ? defaults["input_options_json"] as Record<string, unknown>
    : {};
  return (
    <Layout
      title={`Device: ${props.device.name}`}
      user={props.user}
      activeNav="cameras"
      flash={props.error ? { type: "error", message: props.error } : props.success ? { type: "success", message: props.success } : undefined}
    >
      <div class="two-col">
        <div class="card">
          <h2 style="margin:0 0 1rem;font-size:1.1rem">Connection and layout defaults</h2>
          <form method="post" action={`/admin/camera-devices/${props.device.id}`}>
            <div class="form-group"><label for="name">Name</label><input id="name" name="name" class="form-input" value={props.device.name} required maxlength="128" /></div>
            <div style="display:grid;grid-template-columns:2fr 1fr;gap:0.75rem">
              <div class="form-group"><label for="host">Host</label><input id="host" name="host" class="form-input" value={props.device.host} required /></div>
              <div class="form-group"><label for="port">Port</label><input id="port" name="port" type="number" class="form-input" value={String(props.device.port)} required /></div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem">
              <div class="form-group"><label for="username">Username</label><input id="username" name="username" class="form-input" value={props.device.username ?? ""} /></div>
              <div class="form-group"><label for="password">Password (blank keeps current)</label><input id="password" name="password" type="password" class="form-input" /></div>
            </div>
            <div class="form-group">
              <label for="discovery_runner">Connect through</label>
              <select id="discovery_runner" name="discovery_runner" class="form-input">
                <option value="server" selected={props.device.discovery_runner === "server"}>Server</option>
                {props.kiosks.map((kiosk) => <option value={`kiosk:${kiosk.id}`} selected={props.device.discovery_runner === `kiosk:${kiosk.id}`}>Kiosk: {kiosk.name}</option>)}
              </select>
            </div>
            <h3 style="margin:1rem 0 0.75rem;font-size:0.95rem">Defaults when added to a layout</h3>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.75rem">
              <div class="form-group"><label for="stream_selector">Stream</label><select id="stream_selector" name="stream_selector" class="form-input"><option value="auto" selected={defaults["stream_selector"] !== "main" && defaults["stream_selector"] !== "sub"}>Auto</option><option value="main" selected={defaults["stream_selector"] === "main"}>Main</option><option value="sub" selected={defaults["stream_selector"] === "sub"}>Sub</option></select></div>
              <div class="form-group"><label for="fit">Fit</label><select id="fit" name="fit" class="form-input"><option value="cover" selected={defaults["fit"] !== "contain" && defaults["fit"] !== "fill"}>Cover</option><option value="contain" selected={defaults["fit"] === "contain"}>Contain</option><option value="fill" selected={defaults["fit"] === "fill"}>Fill</option></select></div>
            </div>
            <div class="form-group"><label for="keyboard_mode">ioBOX keyboard</label><select id="keyboard_mode" name="keyboard_mode" class="form-input"><option value="disabled" selected={input["keyboard_mode"] === "disabled" || !input["keyboard_mode"]}>Disabled</option><option value="all" selected={input["keyboard_mode"] === "all"}>All keys</option><option value="alphanumeric" selected={input["keyboard_mode"] === "alphanumeric"}>Alphanumeric</option><option value="custom" selected={input["keyboard_mode"] === "custom"}>Custom</option></select></div>
            <div class="form-group"><label for="keyboard_allowlist">Allowed keys</label><input id="keyboard_allowlist" name="keyboard_allowlist" class="form-input" value={Array.isArray(input["keyboard_allowlist"]) ? input["keyboard_allowlist"].join(", ") : ""} /></div>
            <label style="display:block;margin-bottom:0.5rem"><input type="checkbox" name="mouse_enabled" value="1" checked={input["mouse_enabled"] === true} /> Mouse</label>
            <label style="display:block;margin-bottom:1rem"><input type="checkbox" name="ptz_enabled" value="1" checked={input["ptz_enabled"] === true} /> PTZ</label>
            <button type="submit" class="btn btn-primary">Save Device</button>
            <a href="/admin/cameras" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
          </form>
        </div>
        <div>
          <div class="card" style="margin-bottom:1rem">
            <h2 style="margin:0 0 0.75rem;font-size:1.1rem">Channels</h2>
            <p style="color:#666;font-size:0.85rem;margin-bottom:1rem">Re-sync adds new channels, refreshes streams, and disables channels no longer reported.</p>
            <form method="post" action={`/admin/camera-devices/${props.device.id}/sync`}>
              <button type="submit" class="btn btn-primary">Re-sync Device</button>
            </form>
            <div style="margin-top:1rem;display:grid;gap:0.4rem">
              {props.cameras.map((camera) => <a href={`/admin/cameras/${camera.id}`}>{camera.name}{camera.enabled ? "" : " (disabled)"}</a>)}
            </div>
          </div>
          <div class="card" style="margin-bottom:1rem">
            <h2 style="margin:0 0 0.75rem;font-size:1.1rem">Labels</h2>
            <p style="color:#666;font-size:0.85rem;margin-bottom:1rem">Inherited by every camera on this device.</p>
            <div id={`device-labels-${String(props.device.id)}`}>
              {renderCameraDeviceLabels(props.device.id, props.labels, props.allLabels)}
            </div>
          </div>
          <form method="post" action={`/admin/camera-devices/${props.device.id}/delete`}>
            <button type="submit" class="btn btn-danger" {...{"onclick": `return confirm('Delete this device and all ${String(props.cameras.length)} cameras?')`}}>Delete Device and Cameras</button>
          </form>
        </div>
      </div>
    </Layout>
  );
}

// ---- Camera New -------------------------------------------------------------

interface CameraNewProps {
  user: string;
  error?: string;
  values?: Record<string, string>;
}

export function CameraNewPage(props: CameraNewProps) {
  const v = props.values ?? {};
  return (
    <Layout
      title="Add Camera"
      user={props.user}
      activeNav="cameras"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div style="max-width:600px">
        <div style="margin-bottom:1rem">
          <a href="/admin/cameras/discover" class="btn btn-ghost">Discover via ONVIF &rarr;</a>
        </div>
        <form method="post" action="/admin/cameras/new">
          <input type="hidden" name="type" value="rtsp" />
          <div class="form-group">
            <label for="name">Camera Name</label>
            <input
              id="name"
              name="name"
              type="text"
              class="form-input"
              required
              maxlength="128"
              value={v["name"] ?? ""}
            />
          </div>

          <div class="form-group">
            <label for="rtsp_host">Host</label>
            <input id="rtsp_host" name="rtsp_host" type="text" class="form-input" placeholder="192.168.1.100" value={v["rtsp_host"] ?? ""} />
          </div>
          <div style="display:grid; grid-template-columns:1fr 2fr; gap:0.75rem">
            <div class="form-group">
              <label for="rtsp_port">Port</label>
              <input id="rtsp_port" name="rtsp_port" type="number" class="form-input" value={v["rtsp_port"] ?? "554"} />
            </div>
            <div class="form-group">
              <label for="rtsp_path">Path</label>
              <input id="rtsp_path" name="rtsp_path" type="text" class="form-input" placeholder="/Streaming/Channels/101" value={v["rtsp_path"] ?? ""} />
            </div>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
            <div class="form-group">
              <label for="rtsp_username">Username</label>
              <input id="rtsp_username" name="rtsp_username" type="text" class="form-input" value={v["rtsp_username"] ?? ""} />
            </div>
            <div class="form-group">
              <label for="rtsp_password">Password</label>
              <input id="rtsp_password" name="rtsp_password" type="password" class="form-input" value={v["rtsp_password"] ?? ""} />
            </div>
          </div>

          <button type="submit" class="btn btn-primary">Add Camera</button>
          <a href="/admin/cameras" class="btn btn-ghost" style="margin-left:0.5rem">Cancel</a>
        </form>
      </div>
    </Layout>
  );
}

// ---- Camera ONVIF Discovery ------------------------------------------------

interface CameraDiscoverProps {
  user: string;
  kiosks: Kiosk[];
  error?: string;
  values?: Record<string, string>;
}

export function CameraDiscoverPage(props: CameraDiscoverProps) {
  const v = props.values ?? {};
  return (
    <Layout
      title="Discover ONVIF Cameras"
      user={props.user}
      activeNav="cameras"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div style="max-width:600px">
        <p style="color:#666; margin-bottom:1rem">
          Connect to an ONVIF camera or NVR by host and credentials. Profiles
          from the same video source are imported as streams on one camera.
        </p>
        <form method="post" action="/admin/cameras/discover" class="card">
          <div class="form-group">
            <label for="host">Host</label>
            <input id="host" name="host" type="text" class="form-input" placeholder="192.168.1.100" required value={v["host"] ?? ""} />
          </div>
          <div class="form-group">
            <label for="port">Port</label>
            <input id="port" name="port" type="number" class="form-input" value={v["port"] ?? "80"} />
          </div>
          <div class="form-group">
            <label for="discovery_runner">Run discovery from</label>
            <select id="discovery_runner" name="discovery_runner" class="form-input">
              <option value="server" selected={(v["discovery_runner"] ?? "server") === "server"}>Server</option>
              {props.kiosks.map((k) => (
                <option
                  value={`kiosk:${String(k.id)}`}
                  selected={v["discovery_runner"] === `kiosk:${String(k.id)}`}
                >
                  {k.name}{k.local_last_ip ? ` (${k.local_last_ip})` : ""}
                </option>
              )).join("")}
            </select>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
            <div class="form-group">
              <label for="username">Username</label>
              <input id="username" name="username" type="text" class="form-input" value={v["username"] ?? ""} />
            </div>
            <div class="form-group">
              <label for="password">Password</label>
              <input id="password" name="password" type="password" class="form-input" value={v["password"] ?? ""} />
            </div>
          </div>
          <button type="submit" class="btn btn-primary">Discover</button>
          <a href="/admin/cameras/new" class="btn btn-ghost" style="margin-left:0.5rem">Cancel</a>
        </form>
      </div>
    </Layout>
  );
}

interface DiscoveredProfileRow {
  profile_name: string;
  profile_token: string;
  source_token: string | null;
  encoding: string | null;
  width: number | null;
  height: number | null;
  framerate: number | null;
  stream_uri: string;
  snapshot_uri: string | null;
  role: "main" | "sub" | "other";
}

interface DiscoveredCameraRow {
  name: string;
  source_token: string | null;
  profiles: DiscoveredProfileRow[];
}

interface CameraDiscoverResultsProps {
  user: string;
  host: string;
  port?: number;
  username: string;
  password: string;
  runner: string;
  cameras: DiscoveredCameraRow[];
  error?: string;
  success?: string;
  debug?: {
    mediaUrl: string;
    deviceName: string | null;
    profileCount: number;
    rawProfilesXml: string;
    rawCapabilitiesXml: string | null;
  };
}

function discoverResultsScript(rootId: string): string {
  return (
    `(function(){` +
    `var root=document.getElementById('${rootId}');if(!root)return;` +
    `var checks=function(){return Array.prototype.slice.call(root.querySelectorAll('input[name="selected"]'));};` +
    `root.querySelector('[data-action="check-all"]')?.addEventListener('click',function(){checks().forEach(function(c){c.checked=true;});});` +
    `root.querySelector('[data-action="uncheck-all"]')?.addEventListener('click',function(){checks().forEach(function(c){c.checked=false;});});` +
    `root.querySelector('[data-view="list"]')?.addEventListener('click',function(){root.dataset.view='list';});` +
    `root.querySelector('[data-view="cards"]')?.addEventListener('click',function(){root.dataset.view='cards';});` +
    `})()`
  );
}

const DISCOVER_RESULTS_CSS = `
#discover-results-root[data-view="cards"] .discover-results { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 1rem; }
#discover-results-root[data-view="list"] .discover-camera-card { margin-bottom: 1rem; }
#discover-results-root[data-view="list"] .discover-snaps { display: none; }
.discover-camera-card { margin-bottom: 1rem; }
.discover-snaps { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.75rem; margin-bottom: 0.75rem; }
.discover-snap { position: relative; min-height: 150px; background: #111827; border-radius: 4px; overflow: hidden; display: flex; align-items: center; justify-content: center; }
.discover-snap img { width: 100%; aspect-ratio: 16/9; object-fit: cover; display: block; }
.discover-snap-label { position: absolute; left: 6px; top: 6px; background: rgba(17, 24, 39, 0.8); color: #fff; border-radius: 3px; padding: 2px 5px; font-size: 0.7rem; text-transform: uppercase; z-index: 1; }
.discover-snap-empty { color: #d1d5db; font-size: 0.8rem; }
`;

function CameraDiscoverResultsPageLegacy(props: {
  user: string;
  host: string;
  profiles: DiscoveredProfileRow[];
  error?: string;
  success?: string;
}) {
  return (
    <Layout
      title="ONVIF Cameras"
      user={props.user}
      activeNav="cameras"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <p style="color:#666; margin-bottom:1rem">
        Video sources reported by <strong>{props.host}</strong>. Each source imports
        as one camera with its profiles saved as streams.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Profile</th>
              <th>Encoding</th>
              <th>Resolution</th>
              <th>FPS</th>
              <th>Stream URI</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {props.profiles.length === 0 ? (
              <tr><td colspan="6" style="text-align:center; color:#999; padding:2rem">No profiles returned</td></tr>
            ) : (
              props.profiles.map((p) => (
                <tr>
                  <td><strong>{p.profile_name}</strong></td>
                  <td>{p.encoding ? <span class="badge badge-blue">{p.encoding}</span> : "—"}</td>
                  <td>{p.width && p.height ? `${String(p.width)}x${String(p.height)}` : "—"}</td>
                  <td>{p.framerate != null ? String(p.framerate) : "—"}</td>
                  <td style="font-size:0.75rem; word-break:break-all; max-width:300px">{p.stream_uri}</td>
                  <td>
                    <form method="post" action="/admin/cameras/discover/add" style="display:inline">
                      <input type="hidden" name="name" value={`${props.host}: ${p.profile_name}`} />
                      <input type="hidden" name="rtsp_url" value={p.stream_uri} />
                      <input type="hidden" name="encoding" value={p.encoding ?? ""} />
                      <input type="hidden" name="width" value={String(p.width ?? "")} />
                      <input type="hidden" name="height" value={String(p.height ?? "")} />
                      <input type="hidden" name="framerate" value={String(p.framerate ?? "")} />
                      <input type="hidden" name="profile_token" value={p.profile_token} />
                      <button type="submit" class="btn btn-sm btn-primary">Add</button>
                    </form>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div style="margin-top:1rem">
        <a href="/admin/cameras/discover" class="btn btn-ghost">Discover Another</a>
        <a href="/admin/cameras" class="btn btn-ghost" style="margin-left:0.5rem">Back to Cameras</a>
      </div>
    </Layout>
  );
}

export function CameraDiscoverResultsPage(props: CameraDiscoverResultsProps) {
  return (
    <Layout
      title="ONVIF Cameras"
      user={props.user}
      activeNav="cameras"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <style>{DISCOVER_RESULTS_CSS}</style>
      <div id="discover-results-root" data-view="list">
        <p style="color:#666; margin-bottom:1rem">
          Video sources reported by <strong>{props.host}</strong>. Each source imports
          as one camera with its profiles saved as streams.
        </p>
        {props.cameras.length === 0 ? (
          <div class="card" style="text-align:center; color:#999; padding:2rem">No profiles returned</div>
        ) : (
          <form method="post" action="/admin/cameras/discover/add">
            <input type="hidden" name="host" value={props.host} />
            <input type="hidden" name="port" value={String(props.port ?? 80)} />
            <input type="hidden" name="username" value={props.username} />
            <input type="hidden" name="password" value={props.password} />
            <input type="hidden" name="discovery_runner" value={props.runner} />
            <input type="hidden" name="device_name" value={props.debug?.deviceName ?? props.host} />
            <div style="display:flex; gap:0.5rem; align-items:center; margin-bottom:1rem; flex-wrap:wrap">
              <button type="button" class="btn btn-ghost" data-action="check-all">Check all</button>
              <button type="button" class="btn btn-ghost" data-action="uncheck-all">Uncheck all</button>
              <button type="button" class="btn btn-ghost" data-view="list">List</button>
              <button type="button" class="btn btn-ghost" data-view="cards">Cards</button>
              <button type="submit" class="btn btn-primary">Add selected</button>
            </div>
            <div class="discover-results">
              {props.cameras.map((cam, idx) => {
                const main = cam.profiles.find((p) => p.role === "main") ?? cam.profiles[0] ?? null;
                const sub = cam.profiles.find((p) => p.role === "sub") ?? null;
                return (
                  <div class="card discover-camera-card">
                    <input type="hidden" name={`camera_${String(idx)}_name`} value={cam.name} />
                    <input type="hidden" name={`camera_${String(idx)}_source_token`} value={cam.source_token ?? ""} />
                    <input type="hidden" name={`camera_${String(idx)}_streams_json`} value={JSON.stringify(cam.profiles)} />
                    <div class="section-header" style="margin-bottom:0.75rem">
                      <label style="display:flex; gap:0.5rem; align-items:center">
                        <input type="checkbox" name="selected" value={String(idx)} checked />
                        <span>
                          <strong>{cam.name}</strong>
                          {cam.source_token ? <span style="color:#666; font-size:0.8rem"> Source: {cam.source_token}</span> : ""}
                        </span>
                      </label>
                    </div>
                    <div class="discover-snaps">
                      {[main, sub].filter(Boolean).map((p) => (
                        <div class="discover-snap">
                          <div class="discover-snap-label">{p!.role}</div>
                          {p!.snapshot_uri
                            ? <img src={p!.snapshot_uri} loading="lazy" />
                            : <div class="discover-snap-empty">No snapshot</div>}
                        </div>
                      ))}
                    </div>
                    <div class="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Role</th>
                            <th>Profile</th>
                            <th>Encoding</th>
                            <th>Resolution</th>
                            <th>FPS</th>
                            <th>Stream URI</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cam.profiles.map((p) => (
                            <tr>
                              <td><span class="badge badge-gray">{p.role}</span></td>
                              <td><strong>{p.profile_name}</strong></td>
                              <td>{p.encoding ? <span class="badge badge-blue">{p.encoding}</span> : "-"}</td>
                              <td>{p.width && p.height ? `${String(p.width)}x${String(p.height)}` : "-"}</td>
                              <td>{p.framerate != null ? String(p.framerate) : "-"}</td>
                              <td style="font-size:0.75rem; word-break:break-all; max-width:300px">{p.stream_uri}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              }).join("")}
            </div>
          </form>
        )}
      </div>
      <script>{js(discoverResultsScript("discover-results-root"))}</script>
      <div style="margin-top:1rem">
        <a href="/admin/cameras/discover" class="btn btn-ghost">Discover Another</a>
        <a href="/admin/cameras" class="btn btn-ghost" style="margin-left:0.5rem">Back to Cameras</a>
      </div>

      {props.debug ? (
        <details style="margin-top:1.5rem">
          <summary style="cursor:pointer; font-size:0.85rem; color:#666">ONVIF Debug Response</summary>
          <div style="margin-top:0.5rem; padding:1rem; background:#f8f8f8; border-radius:4px; overflow-x:auto">
            <div style="font-size:0.8rem; margin-bottom:0.5rem; color:#999">
              {"Media URL: "}{props.debug.mediaUrl}
              {" · Device: "}{String(props.debug.deviceName ?? "unknown")}
              {" · Profiles: "}{String(props.debug.profileCount)}
            </div>
            <pre style="font-size:0.75rem; white-space:pre-wrap; word-break:break-all; max-height:30rem; overflow-y:auto; margin:0">{props.debug.rawProfilesXml}</pre>
          </div>
        </details>
      ) : ""}
    </Layout>
  );
}

// ---- Entities ---------------------------------------------------------------

interface EntitiesPageProps {
  user: string;
  entities: Entity[];
  unavailableDashboardIds?: string[] | null;
}

function entityTypeLabel(type: string): string {
  return type === "ablesign" ? "digital signage" : type;
}

function entityDisplayName(e: Entity): string {
  return e.type === "ablesign" ? e.name.replace(/^AbleSign\b/, "Digital Signage") : e.name;
}

function entityDisplayDescription(e: Entity): string {
  return e.type === "ablesign" ? (e.description ?? "").replace(/^AbleSign\b/, "Digital signage") : (e.description ?? "");
}

function entityBadge(type: string) {
  const cls =
    type === "camera" ? "badge-blue" :
    type === "web" ? "badge-green" :
    type === "dashboard" ? "badge-blue" :
    "badge-gray";
  return <span class={`badge ${cls}`}>{entityTypeLabel(type)}</span>;
}

function entityDetail(e: Entity): string {
  if (e.type === "iptv") return e.description || "Live stream";
  if (e.type === "camera") return e.camera_id ? `cam #${String(e.camera_id)}` : "—";
  if (e.type === "web") return e.web_url ?? "—";
  if (e.type === "html") return e.html_content ? `${e.html_content.slice(0, 80)}…` : "—";
  if (e.type === "dashboard") return e.dashboard_id ? `/dash/${e.dashboard_id}` : "—";
  return "—";
}

export function EntitiesPage(props: EntitiesPageProps) {
  const dashboards = props.entities.filter((e) => e.type === "dashboard");
  const others = props.entities.filter((e) => e.type !== "dashboard");
  return (
    <Layout title="Entities" user={props.user} activeNav="entities">
      <div class="section-header">
        <h2 class="section-title">All Entities</h2>
        <div style="display:flex; flex-wrap:wrap; gap:0.5rem">
          <form method="post" action="/admin/entities/sync-dashboards" style="display:inline">
            <button type="submit" class="btn btn-ghost">Sync Dashboards</button>
          </form>
          <a href="/admin/iptv" class="btn">IPTV channels</a>
          <a href="/admin/entities/new" class="btn btn-primary">New Entity</a>
        </div>
      </div>
      <p style="color:#666; margin-bottom:1.25rem">
        Entities are reusable content blocks (a camera reference, an HTML
        snippet, an IPTV channel, a web page, or a Node-RED dashboard tab). Bind one entity to
        any number of layout cells — edit the entity once and every cell
        updates.
      </p>
      <div class="table-wrap" style="margin-bottom:1.5rem">
        <table style="table-layout:fixed">
          <thead>
            <tr>
              <th style="width:32%">Name</th>
              <th style="width:9rem">Type</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {others.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">No entities yet</td></tr>
            ) : (
              others.map((e) => (
                <tr>
                  <td style="overflow-wrap:anywhere"><a href={`/admin/entities/${e.id}`}><strong>{escapeText(entityDisplayName(e))}</strong></a></td>
                  <td>{entityBadge(e.type)}</td>
                  <td style="color:#666; font-size:0.85rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap">{escapeText(entityDetail(e))}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div class="section-header">
        <h2 class="section-title">Dashboards (Node-RED)</h2>
      </div>
      <p style="color:#666; margin-bottom:1rem; font-size:0.85rem">
        Auto-synced from Node-RED. Press <b>Sync Dashboards</b> after adding or
        renaming tabs in Node-RED. Editing a dashboard happens in the Node-RED
        editor.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Tab ID</th>
              <th>URL</th>
            </tr>
          </thead>
          <tbody>
            {dashboards.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">No dashboards synced yet — press Sync.</td></tr>
            ) : (
              dashboards.map((e) => (
                <tr>
                  <td style="overflow-wrap:anywhere"><a href={`/admin/entities/${e.id}`}><strong>{escapeText(entityDisplayName(e))}</strong></a></td>
                  <td style="font-family:monospace; font-size:0.8rem; color:#666">{e.dashboard_id ?? "—"}</td>
                  <td style="color:#666; font-size:0.85rem">
                    {e.dashboard_id ? `/dash/${e.dashboard_id}` : "—"}
                    {props.unavailableDashboardIds == null
                      ? <span class="badge badge-gray">Availability unknown</span>
                      : props.unavailableDashboardIds.includes(e.dashboard_id ?? "")
                        ? <span class="badge badge-gray">Unavailable in Node-RED</span> : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

interface EntityNewPageProps {
  user: string;
  cameras: Camera[];
  error?: string;
  values?: Record<string, string>;
}

function entityFormScript(rootId: string): string {
  // Show/hide type-specific fieldsets when the type select changes.
  return (
    `(function(){` +
    `var root=document.getElementById('${rootId}');` +
    `if(!root)return;` +
    `var sel=root.querySelector('select[name="type"]');` +
    `var cf=root.querySelector('.ent-fields-camera');` +
    `var wf=root.querySelector('.ent-fields-web');` +
    `var hf=root.querySelector('.ent-fields-html');` +
    `function t(){var v=sel?sel.value:"html";` +
    `if(cf)cf.style.display=v==='camera'?'block':'none';` +
    `if(wf)wf.style.display=v==='web'?'block':'none';` +
    `if(hf)hf.style.display=v==='html'?'block':'none';var p=root.querySelector('[data-web-permissions]');if(p)p.style.display=v==='camera'?'none':'block';}` +
    `if(sel)sel.addEventListener('change',t);t();})()`
  );
}

function SmartUrlEditor({ config }: { config?: import("../schemas/wire/smart-url.js").SmartUrlConfig | null }) {
  return (
        <div class="form-group" id="smart-url-entity">
          <label style="font-weight:600">Smart URL Steps</label>
          <div style="font-size:0.7rem;color:#666;margin-bottom:0.5rem">
            Run only when this entity redirects to the login URL prefix. Leave steps empty for manual login.
          </div>
          <div id="steps-entity">
            {(config?.steps ?? []).map((step, idx: number) => (
              <div style="display:grid;grid-template-columns:100px 1fr auto;gap:4px;margin-bottom:4px;align-items:center">
                <select name={`step_${idx}_type`} class="form-input" style="font-size:0.75rem">
                  {["navigate","fill","click","wait","wait_for","javascript"].map((t) => (
                    <option value={t} selected={step.type === t}>{t}</option>
                  ))}
                </select>
                <input name={`step_${idx}_value`} type="text" class="form-input" style="font-size:0.75rem"
                  placeholder={step.type === "navigate" ? "URL" : step.type === "fill" ? "selector=value" : step.type === "click" ? "CSS selector" : step.type === "wait" ? "ms" : step.type === "javascript" ? "JS code" : "selector"}
                  value={step.type === "fill" ? `${step.selector ?? ""}=${step.value ?? ""}` : step.url ?? step.selector ?? step.script ?? (step.delay_ms != null ? String(step.delay_ms) : "")} />
                <button type="button" class="btn btn-sm btn-danger" style="padding:2px 6px"
                  onclick={`this.closest('div').remove()`}>x</button>
              </div>
            ))}
          </div>
          <button type="button" class="btn btn-sm btn-ghost" style="font-size:0.75rem"
            onclick={`var d=document.createElement('div');d.style='display:grid;grid-template-columns:100px 1fr auto;gap:4px;margin-bottom:4px;align-items:center';var n=Array.from(document.querySelectorAll('#steps-entity select')).reduce(function(m,s){return Math.max(m,Number(s.name.split('_')[1])+1)},0);d.innerHTML='<select name=\"step_'+n+'_type\" class=\"form-input\" style=\"font-size:0.75rem\"><option value=\"navigate\">navigate</option><option value=\"fill\">fill</option><option value=\"click\">click</option><option value=\"wait\">wait</option><option value=\"wait_for\">wait_for</option><option value=\"javascript\">javascript</option></select><input name=\"step_'+n+'_value\" type=\"text\" class=\"form-input\" style=\"font-size:0.75rem\" placeholder=\"value\"><button type=\"button\" class=\"btn btn-sm btn-danger\" style=\"padding:2px 6px\" onclick=\"this.closest(\\'div\\').remove()\">x</button>';document.getElementById('steps-entity').appendChild(d)`}
          >+ Add Step</button>
          <div style="margin-top:0.5rem">
            <label style="font-size:0.7rem">Login path or full URL prefix (run authentication steps when it starts with this)</label>
            <input name="smart_url_login_detect" type="text" class="form-input" style="font-size:0.75rem"
              value={config?.login_detect_url ?? ""} placeholder="e.g. /auth or https://example.com/login" />
          </div>
        </div>
  );
}

export function EntityNewPage(props: EntityNewPageProps) {
  const v = props.values ?? {};
  const selType = v["type"] ?? "html";
  return (
    <Layout
      title="New Entity"
      user={props.user}
      activeNav="entities"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div id="entity-new-root" style="max-width:600px">
        <form method="post" action="/admin/entities/new" class="card">
          <div class="form-group">
            <label for="name">Name</label>
            <input id="name" name="name" type="text" class="form-input" required maxlength="128" value={v["name"] ?? ""} />
          </div>

          <div class="form-group">
            <label for="type">Type</label>
            <select id="type" name="type" class="form-input">
              <option value="html" selected={selType === "html"}>HTML snippet</option>
              <option value="web" selected={selType === "web"}>Web URL</option>
              <option value="camera" selected={selType === "camera"}>Camera reference</option>
            </select>
          </div>

          <div class="form-group">
            <label for="description">Description (optional)</label>
            <input id="description" name="description" type="text" class="form-input" value={v["description"] ?? ""} />
          </div>

          <div class="ent-fields-camera" style={selType === "camera" ? "" : "display:none"}>
            <div class="form-group">
              <label for="camera_id">Camera</label>
              <select id="camera_id" name="camera_id" class="form-input">
                <option value="">-- Select --</option>
                {props.cameras.map((cam) => (
                  <option value={String(cam.id)} selected={v["camera_id"] === String(cam.id)}>{cam.name}</option>
                ))}
              </select>
            </div>
          </div>

          <div class="ent-fields-web" style={selType === "web" ? "" : "display:none"}>
            <div class="form-group">
              <label for="web_url">URL</label>
              <input id="web_url" name="web_url" type="url" class="form-input" placeholder="https://example.com" value={v["web_url"] ?? ""} />
            </div>
            <SmartUrlEditor config={smartUrlFormDraft(v)} />
          </div>

          <div class="ent-fields-html" style={selType === "html" ? "" : "display:none"}>
            <div class="form-group">
              <label for="html_content">HTML</label>
              <textarea id="html_content" name="html_content" class="form-input" rows="6">{escapeText(v["html_content"] ?? "")}</textarea>
            </div>
          </div>

          <div data-web-permissions="1" style={selType === "camera" ? "display:none" : ""}><WebPermissionsEditor config={v["web_permissions_present"] ? webPermissionsForm(v) : undefined} /></div>
          <button type="submit" class="btn btn-primary">Create Entity</button>
          <a href="/admin/entities" class="btn btn-ghost" style="margin-left:0.5rem">Cancel</a>
        </form>
      </div>
      <script>{js(entityFormScript("entity-new-root"))}</script>
    </Layout>
  );
}

interface EntityEditPageProps {
  user: string;
  entity: Entity;
  cameras: Camera[];
  error?: string;
  success?: string;
  values?: Record<string, string>;
  legacySmartUrls?: import("../schemas/wire/smart-url.js").SmartUrlConfig[];
}

export function EntityEditPage(props: EntityEditPageProps) {
  const e = props.entity;
  const inputOptions = e.input_options_json ?? {};
  const keyboardMode = String(inputOptions["keyboard_mode"] ?? "disabled");
  const allowlist = Array.isArray(inputOptions["keyboard_allowlist"]) ? inputOptions["keyboard_allowlist"].join(", ") : "";
  return (
    <Layout
      title={`Entity: ${escapeText(entityDisplayName(e))}`}
      user={props.user}
      activeNav="entities"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <div id="entity-edit-root" style="max-width:600px">
        <div class="card" style="margin-bottom:1rem">
          <div style="margin-bottom:0.75rem">Type: {entityBadge(e.type)}</div>
          <form method="post" action={`/admin/entities/${e.id}`}>
            {/* Type is fixed after creation — switching type would break attached cells. */}
            <input type="hidden" name="type" value={e.type} />
            <div class="form-group">
              <label for="name">Name</label>
              <input id="name" name="name" type="text" class="form-input" required value={entityDisplayName(e)} maxlength="128" />
            </div>
            <div class="form-group">
              <label for="description">Description</label>
              <input id="description" name="description" type="text" class="form-input" value={entityDisplayDescription(e)} />
            </div>

            {e.type === "camera" && (
              <div class="form-group">
                <label for="camera_id">Camera</label>
                <select id="camera_id" name="camera_id" class="form-input">
                  <option value="">-- Select --</option>
                  {props.cameras.map((cam) => (
                    <option value={String(cam.id)} selected={e.camera_id === cam.id}>{cam.name}</option>
                  ))}
                </select>
              </div>
            )}
            {e.type === "camera" && e.camera_id != null && (
              <div class="form-group">
                <label>Live Preview</label>
                <div style="background:#111827; border-radius:4px; overflow:hidden; aspect-ratio:16/9; display:flex; align-items:center; justify-content:center">
                  <img
                    id={`snap-${String(e.id)}`}
                    src={`/admin/entities/${e.id}/snapshot?t=${String(Date.now())}`}
                    alt="Camera snapshot"
                    style="width:100%; height:100%; object-fit:contain; display:block"
                    {...{ "onerror": "this.style.display='none'; var s=this.nextElementSibling; if(s) s.style.display='block';" }}
                  />
                  <span style="display:none; color:#fca5a5; font-size:0.85rem">Snapshot failed — camera unreachable or RTSP not configured</span>
                </div>
                <div style="margin-top:0.5rem">
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost"
                    {...{ "onclick": `(function(){var img=document.getElementById('snap-${String(e.id)}'); if(img){img.style.display='block'; img.src='/admin/entities/${String(e.id)}/snapshot?t='+Date.now();}})()` }}
                  >
                    Refresh
                  </button>
                  <span style="margin-left:0.5rem; color:#666; font-size:0.8rem">Pulls one frame via ffmpeg/gst (up to ~8s).</span>
                </div>
              </div>
            )}
            {e.type === "web" && (
              <div class="form-group">
                <label for="web_url">URL</label>
                <input id="web_url" name="web_url" type="url" class="form-input" value={props.values?.["web_url"] ?? e.web_url ?? ""} />
                <SmartUrlEditor config={props.values ? smartUrlFormDraft(props.values) : e.smart_url_json} />
                {(props.legacySmartUrls?.length ?? 0) > 1 && (
                  <details class="form-hint">
                    <summary>Review previous block authentication settings</summary>
                    <p>This entity had different authentication settings in its blocks. Set one configuration above. Previous block settings are no longer applied.</p>
                    {props.legacySmartUrls!.map((config) => <pre>{JSON.stringify(config, null, 2)}</pre>)}
                  </details>
                )}
              </div>
            )}
            {e.type === "html" && (
              <div class="form-group">
                <label for="html_content">HTML</label>
                <textarea id="html_content" name="html_content" class="form-input" rows="8">{escapeText(e.html_content ?? "")}</textarea>
              </div>
            )}
            {e.type === "dashboard" && (
              <div class="form-group">
                <label>Node-RED Tab ID</label>
                <code style="display:block; padding:0.5rem; background:#f9fafb; border-radius:4px; font-size:0.85rem">{e.dashboard_id ?? "—"}</code>
                <div class="form-hint">
                  Synced from Node-RED. Resolved as <code>/dash/{e.dashboard_id ?? "?"}</code> in
                  kiosk bundles. Edit the dashboard contents in the Node-RED editor.
                </div>
              </div>
            )}

            {["web","html","dashboard","ablesign"].includes(e.type) && <WebPermissionsEditor config={props.values?.["web_permissions_present"] ? webPermissionsForm(props.values) : e.web_permissions_json} />}
            <div class="card" style="box-shadow:none; border:1px solid #eee; margin:1rem 0; padding:1rem">
              <h3 style="margin:0 0 0.75rem; font-size:0.95rem">ioBOX Input</h3>
              <div class="form-group">
                <label for="keyboard_mode">Keyboard</label>
                <select id="keyboard_mode" name="keyboard_mode" class="form-input">
                  <option value="disabled" selected={keyboardMode === "disabled"}>Disabled</option>
                  <option value="all" selected={keyboardMode === "all"}>All keys</option>
                  <option value="alphanumeric" selected={keyboardMode === "alphanumeric"}>Alphanumeric only</option>
                  <option value="custom" selected={keyboardMode === "custom"}>Custom allowlist</option>
                </select>
              </div>
              <div class="form-group">
                <label for="keyboard_allowlist">Custom Keys</label>
                <input id="keyboard_allowlist" name="keyboard_allowlist" class="form-input" value={allowlist} placeholder="Enter, Backspace, Digit1, ArrowLeft" />
              </div>
              <label style="display:block; margin-bottom:0.5rem">
                <input type="checkbox" name="mouse_enabled" value="1" checked={inputOptions["mouse_enabled"] === true} /> Allow mouse
              </label>
              <label style="display:block">
                <input type="checkbox" name="ptz_enabled" value="1" checked={inputOptions["ptz_enabled"] === true} /> Allow PTZ controls
              </label>
            </div>

            <button type="submit" class="btn btn-primary">Save</button>
            <a href="/admin/entities" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
            {e.type === "dashboard" && (
              <a href="/admin/nodered" class="btn btn-ghost" style="margin-left:0.5rem">Open in Node-RED</a>
            )}
          </form>
        </div>

        <form method="post" action={`/admin/entities/${e.id}/delete`}>
          <button type="submit" class="btn btn-danger" {...{"onclick": "return confirm('Delete this entity? Cells using it will be left empty.')"}}>Delete Entity</button>
        </form>
      </div>
    </Layout>
  );
}

// ---- Kiosks -----------------------------------------------------------------

interface KiosksProps {
  user: string;
  kiosks: Kiosk[];
  pendingCodes: PairingCode[];
  error?: string;
}

function KioskDisplayIdentification(kiosk: Pick<Kiosk, "id" | "capabilities">) {
  if (!kiosk.capabilities?.includes("identify-displays-v1")) return undefined;
  const endpoint = `/admin/kiosks/${encodeURIComponent(kiosk.id)}/identify-displays`;
  const controlsId = `identify-displays-${kiosk.id}`;
  const statusId = `${controlsId}-status`;
  return (
    <div id={controlsId} hx-sync={`#${controlsId}:queue last`} hx-target={`#${statusId}`}>
      <div style="display:flex; gap:.5rem; flex-wrap:wrap">
        <button type="button" class="btn btn-sm" hx-post={`${endpoint}/show`}>Show display identification</button>
        <button type="button" class="btn btn-sm btn-ghost" hx-post={`${endpoint}/hide`}>Hide display identification</button>
      </div>
      <div id={statusId} role="status" class="form-hint"></div>
    </div>
  );
}

export function KiosksPage(props: KiosksProps) {
  const hasIdentification = props.kiosks.some((kiosk) => kiosk.capabilities?.includes("identify-displays-v1"));
  return (
    <Layout title="Kiosks" user={props.user} activeNav="kiosks" flash={props.error ? { type: "error", message: props.error } : undefined}>
      <div class="two-col">
        <div>
          <div class="section-header">
            <h2 class="section-title">Paired Kiosks</h2>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Hardware</th>
                  <th>Last Seen</th>
                  <th>Status</th>
                  {hasIdentification && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {props.kiosks.length === 0 ? (
                  <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">No kiosks paired</td></tr>
                ) : (
                  props.kiosks.map((k) => (
                    <tr>
                      <td><a href={`/admin/kiosks/${k.id}`}><strong>{k.name}</strong></a></td>
                      <td style="font-size:0.85rem">{k.hardware_model ?? "—"}</td>
                      <td style="font-size:0.85rem; white-space:nowrap">{k.last_seen_at ? <LocalTime value={k.last_seen_at} /> : "Never"}</td>
                      <td>
                        {k.enabled
                          ? <span class="badge badge-green">Active</span>
                          : <span class="badge badge-gray">Disabled</span>
                        }
                      </td>
                      {hasIdentification && <td>{KioskDisplayIdentification(k)}</td>}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div class="section-header">
            <h2 class="section-title">Pair New Kiosk</h2>
          </div>
          <div class="card">
            <form method="post" action="/admin/kiosks/pair">
              <div class="form-group">
                <label for="code">Pairing Code</label>
                <input
                  id="code"
                  name="code"
                  type="text"
                  class="form-input"
                  required
                  maxlength="8"
                  pattern="[A-Z2-9]{8}"
                  style="text-transform:uppercase; text-align:center; font-size:1.25rem; letter-spacing:0.2rem"
                />
                <div class="form-hint">8-character code shown on kiosk screen.</div>
              </div>
              <div class="form-group">
                <label for="replace_kiosk_id">Replacing existing kiosk?</label>
                <select id="replace_kiosk_id" name="replace_kiosk_id" class="form-input">
                  <option value="">-- No, this is a new kiosk --</option>
                  {props.kiosks.map((k) => (
                    <option
                      value={String(k.id)}
                      {...(k.last_seen_at ? localTimeData(k.last_seen_at, "short", `${k.name} (last seen `, ")") : {})}
                    >
                      {k.last_seen_at ? `${k.name} (last seen ${formatTimeFallback(k.last_seen_at)})` : `${k.name} (never seen)`}
                    </option>
                  ))}
                </select>
                <div class="form-hint">
                  Pick the kiosk this device replaces. Display, layouts, labels, and GPIO
                  bindings stay; only the device credentials roll. Old kiosk's key is revoked.
                </div>
              </div>
              <div class="form-group">
                <label for="name_override">Name Override (new kiosks only)</label>
                <input id="name_override" name="name_override" type="text" class="form-input" />
              </div>
              <div class="form-group">
                <label style="font-weight:normal">
                  <input type="checkbox" name="force" value="1" />
                  {" "}Force replace (skip hardware / capability / managed-image match check)
                </label>
              </div>
              <div class="form-group">
                <label for="initial_labels">Initial Labels (new kiosks only)</label>
                <input id="initial_labels" name="initial_labels" type="text" class="form-input" placeholder="lobby, floor-1" />
                <div class="form-hint">Comma-separated label names.</div>
              </div>
              <button type="submit" class="btn btn-primary btn-block">Pair Kiosk</button>
            </form>

            {props.pendingCodes.length > 0 && (
              <div style="margin-top:1.25rem; border-top:1px solid #eee; padding-top:1rem">
                <div style="font-weight:600; font-size:0.85rem; margin-bottom:0.5rem">Pending Codes</div>
                {props.pendingCodes.map((pc) => {
                  const managed = pc.extras?.["managed_image"] === true;
                  return (
                    <div style="font-size:0.8rem; padding:0.4rem 0; border-top:1px dashed #eee">
                      <div style="display:flex; justify-content:space-between">
                        <code style="font-size:0.95rem">{pc.code}</code>
                        <span style="color:#666">expires <LocalTime value={pc.expires_at} /></span>
                      </div>
                      <div style="color:#666; margin-top:0.2rem">
                        {pc.kiosk_proposed_name ? <>name: <code>{pc.kiosk_proposed_name}</code></> : "(no name)"}
                        {pc.kiosk_hardware_model ? <> · hw: <code>{pc.kiosk_hardware_model}</code></> : null}
                        {managed ? <> · <span style="color:#080">managed image</span></> : null}
                      </div>
                      {pc.kiosk_capabilities?.length > 0 ? (
                        <div style="color:#666; margin-top:0.15rem">caps: {pc.kiosk_capabilities.join(", ")}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </Layout>
  );
}

// ---- Account ----------------------------------------------------------------

interface AccountProps {
  user: string;
  totpEnabled: boolean;
  rootRequired?: boolean;
  error?: string;
  success?: string;
}

export function AccountPage(props: AccountProps) {
  return (
    <Layout
      title="Account"
      user={props.user}
      activeNav="account"
      flash={
        props.error
          ? { type: "error", message: props.error }
          : props.success
            ? { type: "success", message: props.success }
            : undefined
      }
    >
      {props.rootRequired ? (
        <div style="max-width:600px">
          <div class="card">
            <h2 style="margin:0 0 1rem; font-size:1.1rem">Default tenant required</h2>
            <p style="color:#666; margin-bottom:1rem">
              Platform account security settings can only be changed from the Default tenant.
            </p>
            <form method="post" action="/admin/tenants/switch">
              <input type="hidden" name="tenant_slug" value="default" />
              <button type="submit" class="btn btn-primary">Switch to Default</button>
            </form>
          </div>
        </div>
      ) : (
      <div style="max-width:600px">
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Change Password</h2>
          <form method="post" action="/admin/account/password">
            <div class="form-group">
              <label for="current_password">Current Password</label>
              <input id="current_password" name="current_password" type="password" class="form-input" required autocomplete="current-password" />
            </div>
            <div class="form-group">
              <label for="new_password">New Password</label>
              <input id="new_password" name="new_password" type="password" class="form-input" required minlength="12" autocomplete="new-password" />
              <div class="form-hint">At least 12 characters.</div>
            </div>
            <button type="submit" class="btn btn-primary">Change Password</button>
          </form>
        </div>

        <div class="card">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Two-Factor Authentication</h2>
          {props.totpEnabled ? (
            <div>
              <p style="color:#065f46; margin-bottom:1rem">
                <span class="badge badge-green">Enabled</span>
                {" "}TOTP is active on this account.
              </p>
              <form method="post" action="/admin/account/totp/disable">
                <div class="form-group">
                  <label for="disable_password">Enter password to disable</label>
                  <input id="disable_password" name="password" type="password" class="form-input" required />
                </div>
                <button type="submit" class="btn btn-danger">Disable 2FA</button>
              </form>
            </div>
          ) : (
            <div>
              <p style="color:#666; margin-bottom:1rem">
                Protect your account with a TOTP authenticator app.
              </p>
              <form method="post" action="/admin/account/totp/begin">
                <button type="submit" class="btn btn-primary">Enable 2FA</button>
              </form>
            </div>
          )}
        </div>
      </div>
      )}
    </Layout>
  );
}

// ---- TOTP Enrollment --------------------------------------------------------

interface TotpEnrollProps {
  user: string;
  secret: string;
  provisioningUri: string;
  recoveryCodes: string[];
}

export function TotpEnrollPage(props: TotpEnrollProps) {
  return (
    <Layout title="Enable Two-Factor Auth" user={props.user} activeNav="account">
      <div style="max-width:600px">
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Step 1: Scan QR Code</h2>
          <p style="color:#666; margin-bottom:1rem">
            Scan this with your authenticator app (Google Authenticator, Authy, etc.).
          </p>
          <div style="text-align:center; padding:1rem; background:#f9fafb; border-radius:4px; margin-bottom:1rem">
            <div id="qr-code" style="display:inline-block"></div>
          </div>
          <details>
            <summary style="cursor:pointer; color:#666; font-size:0.85rem">Can't scan? Enter manually</summary>
            <code style="display:block; padding:0.75rem; background:#f9fafb; border-radius:4px; margin-top:0.5rem; word-break:break-all; font-size:0.9rem">{props.secret}</code>
          </details>
        </div>

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Step 2: Save Recovery Codes</h2>
          <p style="color:#dc2626; font-weight:500; margin-bottom:1rem">
            Save these codes somewhere safe. They will not be shown again.
          </p>
          <div class="code-grid">
            {props.recoveryCodes.map((code) => (
              <div class="code-item">{code}</div>
            ))}
          </div>
        </div>

        <div class="card">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Step 3: Verify</h2>
          <form method="post" action="/admin/account/totp/confirm">
            <input type="hidden" name="recovery_codes" value={JSON.stringify(props.recoveryCodes)} />
            <div class="form-group">
              <label for="code">Enter code from your authenticator</label>
              <input
                id="code"
                name="code"
                type="text"
                class="form-input"
                required
                maxlength="6"
                pattern="[0-9]{6}"
                autocomplete="one-time-code"
                inputmode="numeric"
                style="text-align:center; font-size:1.5rem; letter-spacing:0.3rem; max-width:250px"
              />
            </div>
            <button type="submit" class="btn btn-primary">Confirm &amp; Enable</button>
            <a href="/admin/account" class="btn btn-ghost" style="margin-left:0.5rem">Cancel</a>
          </form>
        </div>
      </div>
    </Layout>
  );
}

// ---- Simple list page -------------------------------------------------------

interface SimpleListProps {
  user: string;
  pageTitle: string;
  description: string;
  activeNav: string;
  items: Array<{ name: string; detail?: string; badge?: string }>;
}

export function SimpleListPage(props: SimpleListProps) {
  return (
    <Layout title={props.pageTitle} user={props.user} activeNav={props.activeNav}>
      <p style="color:#666; margin-bottom:1.25rem">{props.description}</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {props.items.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">None configured yet</td></tr>
            ) : (
              props.items.map((item) => (
                <tr>
                  <td>
                    <strong>{item.name}</strong>
                    {item.badge && (
                      <span class="badge" style={`margin-left:0.5rem; background-color:${item.badge}`}>{item.badge}</span>
                    )}
                  </td>
                  <td style="color:#666">{item.detail ?? ""}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Camera Edit ------------------------------------------------------------

interface CameraSubscription {
  kiosk: Kiosk;
  layouts: string[]; // layout names that reference this camera
  active: boolean; // true if camera is in the kiosk's active layout right now
}

interface CameraEditProps {
  user: string;
  camera: Camera;
  device?: CameraDevice | null;
  labels: Array<{ label_id: string; name: string; inherited: boolean }>;
  allLabels: Label[];
  streams: Array<{ id: string; role: string; name: string; rtsp_uri: string }>;
  subscriptions: CameraSubscription[];
  eventSubscriptions?: CameraEventSubscription[];
  error?: string;
  success?: string;
}

/**
 * Render the camera labels region (chips + add forms). Returned standalone so
 * htmx label add/remove can swap just this fragment via
 * hx-target="#camera-labels-<id>" hx-swap="innerHTML".
 */
function renderLabelEditor(
  ownerPath: string,
  targetSelector: string,
  labels: Array<{ label_id: string; name: string; inherited?: boolean }>,
  allLabels: Label[],
): string {
  return (
    <div>
      {labels.length > 0 ? (
        <div style="display:flex; flex-wrap:wrap; gap:0.5rem; margin-bottom:1rem">
          {labels.map((l) => l.inherited ? (
            <span class="badge badge-gray" title="Inherited from device">{l.name} (device)</span>
          ) : (
            <button
              type="button"
              class="badge badge-blue"
              style="cursor:pointer; border:none"
              title="Click to remove"
              hx-post={`${ownerPath}/labels/remove`}
              hx-vals={JSON.stringify({ label_id: l.label_id })}
              hx-target={targetSelector}
              hx-swap="innerHTML"
            >
              {l.name} ×
            </button>
          ))}
        </div>
      ) : (
        <p style="color:#999; margin-bottom:1rem">No labels attached</p>
      )}
      <form
        hx-post={`${ownerPath}/labels`}
        hx-target={targetSelector}
        hx-swap="innerHTML"
        style="display:flex; gap:0.5rem"
      >
        <select name="label_id" class="form-input" style="flex:1">
          {allLabels
            .filter((al) => !labels.some((l) => l.label_id === al.id))
            .map((al) => <option value={String(al.id)}>{al.name}</option>)}
        </select>
        <button type="submit" class="btn btn-primary">Add</button>
      </form>
      <form
        hx-post={`${ownerPath}/labels`}
        hx-target={targetSelector}
        hx-swap="innerHTML"
        style="display:flex; gap:0.5rem; margin-top:0.5rem"
      >
        <input name="new_label" type="text" class="form-input" placeholder="Or create new label..." style="flex:1" />
        <button type="submit" class="btn btn-ghost">Create &amp; Add</button>
      </form>
    </div>
  );
}

export function renderCameraLabels(
  cameraId: string,
  labels: Array<{ label_id: string; name: string; inherited: boolean }>,
  allLabels: Label[],
): string {
  return renderLabelEditor(`/admin/cameras/${String(cameraId)}`, `#camera-labels-${String(cameraId)}`, labels, allLabels);
}

export function renderCameraDeviceLabels(
  deviceId: string,
  labels: Array<{ label_id: string; name: string }>,
  allLabels: Label[],
): string {
  return renderLabelEditor(`/admin/camera-devices/${String(deviceId)}`, `#device-labels-${String(deviceId)}`, labels, allLabels);
}

export function CameraEditPage(props: CameraEditProps) {
  const cam = props.camera;
  return (
    <Layout
      title={`Camera: ${cam.name}`}
      user={props.user}
      activeNav="cameras"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <div>
        {cam.type === "cloud" && (
          <div class="card" style="margin-bottom:1.5rem">
            <h2 style="margin:0 0 1rem; font-size:1.1rem">
              <span class="badge badge-blue" style="margin-right:0.5rem">Cloud</span>
              {cam.name}
            </h2>
            <p style="color:#666; font-size:0.85rem; margin-bottom:1rem">
              This camera is managed by a cloud account sync. It cannot be edited manually.
              Changes are applied automatically when the cloud account is synced.
            </p>
            <div style="font-size:0.85rem; display:grid; gap:0.35rem; color:#444">
              <div><strong>Type:</strong> Cloud ({cam.cloud_stream_type ?? "unknown stream"})</div>
              <div><strong>Vendor Camera ID:</strong> <code>{cam.cloud_vendor_camera_id ?? "—"}</code></div>
              {cam.cloud_stream_url && (
                <div><strong>Stream URL:</strong> <code style="font-size:0.8rem; word-break:break-all">{cam.cloud_stream_url}</code></div>
              )}
              <div><strong>Status:</strong> {cam.enabled ? <span class="badge badge-green">Enabled</span> : <span class="badge badge-red">Disabled</span>}</div>
              <div><strong>Last seen:</strong> {cam.last_seen_at ? <LocalTime value={cam.last_seen_at} /> : "Never"}</div>
            </div>
            <a href="/admin/cameras" class="btn btn-ghost" style="margin-top:1rem">Back</a>
          </div>
        )}

        {cam.type !== "cloud" && (<>
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Edit Camera</h2>
          {props.device && <p style="color:#666;font-size:0.85rem;margin-bottom:1rem">Connection and credentials are managed by <a href={`/admin/camera-devices/${props.device.id}`}>{props.device.name}</a>.</p>}
          <form method="post" action={`/admin/cameras/${cam.id}`}>
            <div class="form-group">
              <label for="name">Name</label>
              <input id="name" name="name" type="text" class="form-input" value={cam.name} required maxlength="128" />
            </div>
            <div class="form-group">
              <label for="camera_number">Camera Number</label>
              <input id="camera_number" name="camera_number" type="text" class="form-input" value={cam.camera_number ?? ""} maxlength="128" placeholder="e.g. 0142" />
            </div>
            {cam.type === "rtsp" && (() => {
              const mainStream = props.streams.find((s) => s.role === "main") ?? props.streams[0];
              const parts = parseRtspUrl(mainStream?.rtsp_uri ?? cam.rtsp_url ?? "");
              const host = cam.onvif_host ?? parts.host;
              const port = cam.onvif_port != null ? String(cam.onvif_port) : parts.port;
              const username = cam.onvif_username ?? parts.username;
              return (
                <div>
                  <div class="form-group">
                    <label for="rtsp_host">Host</label>
                    <input id="rtsp_host" name="rtsp_host" type="text" class="form-input" value={host} />
                  </div>
                  <div style="display:grid; grid-template-columns:1fr 2fr; gap:0.75rem">
                    <div class="form-group">
                      <label for="rtsp_port">Port</label>
                      <input id="rtsp_port" name="rtsp_port" type="number" class="form-input" value={port} />
                    </div>
                    <div class="form-group">
                      <label for="rtsp_path">Path</label>
                      <input id="rtsp_path" name="rtsp_path" type="text" class="form-input" value={parts.path} />
                    </div>
                  </div>
                  <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
                    <div class="form-group">
                      <label for="rtsp_username">Username</label>
                      <input id="rtsp_username" name="rtsp_username" type="text" class="form-input" value={username} />
                    </div>
                    <div class="form-group">
                      <label for="rtsp_password">Password (leave blank to keep)</label>
                      <input id="rtsp_password" name="rtsp_password" type="password" class="form-input" />
                    </div>
                  </div>
                </div>
              );
            })()}
            {cam.type === "onvif" && !props.device && (
              <div>
                <div class="form-group">
                  <label for="onvif_host">ONVIF Host</label>
                  <input id="onvif_host" name="onvif_host" type="text" class="form-input" value={cam.onvif_host ?? ""} />
                </div>
                <div class="form-group">
                  <label for="onvif_port">Port</label>
                  <input id="onvif_port" name="onvif_port" type="number" class="form-input" value={String(cam.onvif_port ?? 80)} />
                </div>
                <div class="form-group">
                  <label for="onvif_username">Username</label>
                  <input id="onvif_username" name="onvif_username" type="text" class="form-input" value={cam.onvif_username ?? ""} />
                </div>
                <div class="form-group">
                  <label for="onvif_password">Password (leave blank to keep)</label>
                  <input id="onvif_password" name="onvif_password" type="password" class="form-input" />
                </div>
              </div>
            )}
            <div class="form-group">
              <label>
                <input type="checkbox" name="enabled" value="1" checked={cam.enabled} />
                {" "}Enabled
              </label>
            </div>
            {cam.type === "onvif" && (
              <div class="form-group">
                <label>
                  <input type="checkbox" name="ptz_enabled" value="1" checked={cam.capabilities.some((capability) => capability.toLowerCase() === "ptz")} />
                  {" "}PTZ controls
                </label>
                <div class="form-hint">Show movement and camera presets in the operator console.</div>
              </div>
            )}

            {cam.type === "onvif" && (
              <div style="margin-top:1rem; padding-top:1rem; border-top:1px solid #eee">
                <h3 style="margin:0 0 0.5rem; font-size:0.95rem">Event Routing</h3>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
                  <div class="form-group">
                    <label for="event_source">Event Source (who polls)</label>
                    <select id="event_source" name="event_source" class="form-input">
                      <option value="auto" selected={cam.event_source === "auto"}>Auto (nearest kiosk)</option>
                      <option value="server" selected={cam.event_source === "server"}>Server</option>
                      {props.subscriptions.map((sub) => (
                        <option value={`kiosk:${sub.kiosk.id}`} selected={cam.event_source === `kiosk:${sub.kiosk.id}`}>
                          Kiosk: {sub.kiosk.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div class="form-group">
                    <label for="event_sink">Event Sink (push target)</label>
                    <select id="event_sink" name="event_sink" class="form-input">
                      <option value="auto" selected={cam.event_sink === "auto"}>Auto (same subnet → kiosk, else server)</option>
                      <option value="poll" selected={cam.event_sink === "poll"}>Poll (PullPoint, 5s interval)</option>
                      <option value="server" selected={cam.event_sink === "server"}>Server</option>
                      {props.subscriptions.map((sub) => (
                        <option value={`kiosk:${sub.kiosk.id}`} selected={cam.event_sink === `kiosk:${sub.kiosk.id}`}>
                          Kiosk: {sub.kiosk.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            )}

            <button type="submit" class="btn btn-primary">Save</button>
            <a href="/admin/cameras" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
          </form>
        </div>

        {cam.type === "onvif" && (() => {
          const subs = props.eventSubscriptions ?? [];
          const subMap = new Map(subs.map((s) => [s.topic, s]));
          // Merge: show all topics from subscriptions table + any in supported_event_topics not yet in DB
          const allTopics = new Set([...subs.map((s) => s.topic), ...cam.supported_event_topics]);
          const sortedTopics = [...allTopics].sort();
          const hasInactive = subs.some((s) => s.status === "inactive");
          return (
            <div class="card" style="margin-bottom:1.5rem">
              <h2 style="margin:0 0 1rem; font-size:1.1rem">Event Topics &amp; Subscriptions</h2>
              <p style="color:#666; font-size:0.85rem; margin-bottom:0.75rem">
                Topics this camera advertises via GetEventProperties. Click refresh
                to re-query the camera (via the designated event source). New topics
                are merged into the list and never removed.
              </p>
              <div style="display:flex; gap:0.5rem; margin-bottom:0.75rem">
                <form method="post" action={`/admin/cameras/${cam.id}/refresh-events`}>
                  <button type="submit" class="btn btn-sm">Refresh from camera</button>
                </form>
                {hasInactive && (
                  <form method="post" action={`/admin/cameras/${cam.id}/subscribe-events`}>
                    <button type="submit" class="btn btn-sm btn-primary">Subscribe all inactive</button>
                  </form>
                )}
              </div>
              {sortedTopics.length > 0 ? (
                <div class="table-wrap">
                  <table>
                    <thead><tr><th style="width:2rem">Status</th><th>Topic</th><th>Source</th><th>Sink</th><th>Last Event</th><th>Error</th></tr></thead>
                    <tbody>
                      {[...sortedTopics].map((t) => {
                        const sub = subMap.get(t);
                        const status = sub?.status ?? "inactive";
                        const dotColor =
                          status === "active" ? "#22c55e" :
                          status === "pending" ? "#f59e0b" :
                          status === "failed" ? "#ef4444" :
                          "#9ca3af";
                        const dotTitle =
                          status === "active" ? "Active" :
                          status === "pending" ? "Pending" :
                          status === "failed" ? "Failed" :
                          "Inactive";
                        const sinkRaw = sub?.event_sink ?? null;
                        const sinkLabel = sinkRaw === "push:kiosk" ? "Push → Kiosk"
                          : sinkRaw === "push:server" ? "Push → Server"
                          : sinkRaw === "poll" ? "Poll (5s)"
                          : sinkRaw ? sinkRaw : (status === "active" ? "unknown" : "—");
                        const sinkColor = sinkRaw?.startsWith("push:") ? "#22c55e"
                          : sinkRaw === "poll" ? "#f59e0b"
                          : "#9ca3af";
                        return (
                          <tr>
                            <td style="text-align:center" title={dotTitle}>
                              <span style={`display:inline-block; width:10px; height:10px; border-radius:50%; background:${dotColor}`}></span>
                            </td>
                            <td><code style="font-size:0.8rem">{t}</code></td>
                            <td style="font-size:0.8rem; color:#666">{sub?.event_source ?? "—"}</td>
                            <td style="font-size:0.8rem">
                              <span style={`display:inline-block; padding:0.1rem 0.4rem; border-radius:3px; font-size:0.75rem; color:#fff; background:${sinkColor}`}>
                                {sinkLabel}
                              </span>
                            </td>
                            <td style="font-size:0.8rem; white-space:nowrap; color:#666">
                              {sub?.last_event_at ? <LocalTime value={sub.last_event_at} /> : "—"}
                            </td>
                            <td style="font-size:0.75rem; color:#ef4444; max-width:200px; overflow:hidden; text-overflow:ellipsis">
                              {sub?.error_message ?? ""}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p style="color:#999">No topics discovered yet. Click refresh above.</p>
              )}
            </div>
          );
        })()}

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Labels</h2>
          <div id={`camera-labels-${String(cam.id)}`}>
            {renderCameraLabels(cam.id, props.labels, props.allLabels)}
          </div>
        </div>

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Streams</h2>
          {props.streams.length > 0 ? (
            <div class="table-wrap">
              <table>
                <thead><tr><th>Role</th><th>Name</th><th>URI</th></tr></thead>
                <tbody>
                  {props.streams.map((s) => (
                    <tr>
                      <td><span class="badge badge-gray">{s.role}</span></td>
                      <td>{s.name}</td>
                      <td style="font-size:0.8rem; word-break:break-all">{maskRtspPassword(s.rtsp_uri)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p style="color:#999">No streams configured</p>
          )}
        </div>

        {cam.type === "onvif" && (
          <div class="card" style="margin-bottom:1.5rem">
            <h2 style="margin:0 0 1rem; font-size:1.1rem">Live Events</h2>
            <p style="color:#666; font-size:0.85rem; margin-bottom:0.75rem">
              ONVIF events from kiosks subscribed to this camera. Auto-refreshes
              every 5s. All topics shown — motion, ANPR, line crossing, I/O, analytics, unknown.
            </p>
            <div
              id={`camera-events-${String(cam.id)}`}
              class="table-wrap"
              {...{
                "hx-get": `/admin/cameras/${cam.id}/events`,
                "hx-trigger": "load, every 5s",
                "hx-swap": "innerHTML",
              }}
              style="max-height:300px; overflow:auto"
            >
              <div style="color:#999; font-size:0.85rem; padding:1rem 0">Loading...</div>
            </div>
          </div>
        )}

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Kiosk Subscriptions</h2>
          <p style="color:#666; font-size:0.85rem; margin-bottom:0.75rem">
            Kiosks whose layouts reference this camera. Snapshots are pulled
            from a subscribed kiosk (same LAN as camera) when available.
          </p>
          {props.subscriptions.length > 0 ? (
            <div class="table-wrap">
              <table>
                <thead><tr><th>Kiosk</th><th>Layouts</th><th>Status</th></tr></thead>
                <tbody>
                  {props.subscriptions.map((sub) => (
                    <tr>
                      <td>
                        <a href={`/admin/kiosks/${sub.kiosk.id}`}><strong>{sub.kiosk.name}</strong></a>
                      </td>
                      <td style="font-size:0.85rem">{sub.layouts.join(", ") || "—"}</td>
                      <td>
                        {sub.active
                          ? <span class="badge badge-green">active</span>
                          : <span class="badge badge-gray">bundled</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p style="color:#999">No kiosk has this camera in any layout.</p>
          )}
        </div>

        <form method="post" action={`/admin/cameras/${cam.id}/delete`} style="margin-top:1rem">
          <button type="submit" class="btn btn-danger" {...{"onclick": "return confirm('Delete this camera?')"}}>Delete Camera</button>
        </form>
        </>)}
      </div>
    </Layout>
  );
}

// ---- Kiosk Edit -------------------------------------------------------------

interface KioskEditProps {
  user: string;
  kiosk: Kiosk;
  labels: Array<{ label_id: string; name: string; role: string }>;
  allLabels: Label[];
  displays?: Display[];
  displayLayouts?: Array<{ display: Display; layouts: LayoutType[] }>;
  localCameras?: Array<{ name: string; local_short_key?: string }>;
  gpioBindings?: KioskGpioBinding[];
  firmwareReleases?: FirmwareRelease[];
  osReleases?: OsUpdateRelease[];
  simpleVmsSources?: SimpleVmsSummary[];
  error?: string;
  success?: string;
}

interface AxiomStatus {
  clientTime: string | null;
  appOtaEnabled: boolean;
  osOtaEnabled: boolean;
  axiomEnabled: boolean | null;
  axiomActive: boolean | null;
  axiomFlushCount: number | null;
  axiomErrorCount: number | null;
  axiomEventsReceived: number | null;
  axiomLastFlush: string | null;
  axiomLastAttempt: string | null;
  axiomLastError: string | null;
}
const EMPTY_AXIOM: AxiomStatus = {
  clientTime: null,
  appOtaEnabled: true, osOtaEnabled: true,
  axiomEnabled: null, axiomActive: null, axiomFlushCount: null,
  axiomErrorCount: null, axiomEventsReceived: null,
  axiomLastFlush: null, axiomLastAttempt: null, axiomLastError: null,
};
function parseKioskLogging(raw: string | null): AxiomStatus {
  if (!raw) return EMPTY_AXIOM;
  try {
    const parsed = JSON.parse(raw);
    const a = parsed?.axiom;
    return {
      clientTime: typeof parsed?.client_time === "string" ? parsed.client_time : null,
      appOtaEnabled: parsed?.updates?.app_enabled !== false,
      osOtaEnabled: parsed?.updates?.os_enabled !== false,
      axiomEnabled: typeof a?.enabled === "boolean" ? a.enabled : null,
      axiomActive: typeof a?.active === "boolean" ? a.active : null,
      axiomFlushCount: typeof a?.flush_count === "number" ? a.flush_count : null,
      axiomErrorCount: typeof a?.error_count === "number" ? a.error_count : null,
      axiomEventsReceived: typeof a?.events_received === "number" ? a.events_received : null,
      axiomLastFlush: typeof a?.last_flush_at === "string" ? a.last_flush_at : null,
      axiomLastAttempt: typeof a?.last_attempt_at === "string" ? a.last_attempt_at : null,
      axiomLastError: typeof a?.last_error === "string" ? a.last_error : null,
    };
  } catch {
    return EMPTY_AXIOM;
  }
}

/**
 * Render the kiosk labels region (chips + add forms). Returned standalone so
 * htmx label add/remove can swap just this fragment via
 * hx-target="#kiosk-labels-<id>" hx-swap="innerHTML".
 */
export function renderKioskLabels(
  kioskId: string,
  labels: Array<{ label_id: string; name: string; role: string }>,
  allLabels: Label[],
): string {
  const labelsTargetSelector = `#kiosk-labels-${String(kioskId)}`;
  return (
    <div>
      {labels.length > 0 ? (
        <div style="display:flex; flex-wrap:wrap; gap:0.5rem; margin-bottom:1rem">
          {labels.map((l) => (
            <button
              type="button"
              class="badge badge-blue"
              style="cursor:pointer; border:none"
              title="Click to remove"
              hx-post={`/admin/kiosks/${String(kioskId)}/labels/remove`}
              hx-vals={JSON.stringify({ label_id: l.label_id, role: l.role })}
              hx-target={labelsTargetSelector}
              hx-swap="innerHTML"
            >
              {l.name} ({l.role}) ×
            </button>
          ))}
        </div>
      ) : (
        <p style="color:#999; margin-bottom:1rem">No labels attached</p>
      )}
      <form
        hx-post={`/admin/kiosks/${String(kioskId)}/labels`}
        hx-target={labelsTargetSelector}
        hx-swap="innerHTML"
        style="display:flex; gap:0.5rem"
      >
        <select name="label_id" class="form-input" style="flex:1">
          {allLabels.map((al) => <option value={String(al.id)}>{al.name}</option>)}
        </select>
        <select name="role" class="form-input" style="width:120px">
          <option value="consume">consume</option>
          <option value="operate">operate</option>
        </select>
        <button type="submit" class="btn btn-primary">Add</button>
      </form>
      <div class="form-hint">A label may be attached as both consume and operate.</div>
      <form
        hx-post={`/admin/kiosks/${String(kioskId)}/labels`}
        hx-target={labelsTargetSelector}
        hx-swap="innerHTML"
        style="display:flex; gap:0.5rem; margin-top:0.5rem"
      >
        <input name="new_label" type="text" class="form-input" placeholder="Or create new label..." style="flex:1" />
        <select name="role" class="form-input" style="width:120px">
          <option value="consume">consume</option>
          <option value="operate">operate</option>
        </select>
        <button type="submit" class="btn btn-ghost">Create &amp; Add</button>
      </form>
    </div>
  );
}

/**
 * Managed-image device config editor. Only rendered when the kiosk reported
 * managed_image=true at pairing. Server pushes the resulting JSON on the
 * next heartbeat; kiosk applies it and echoes the version back, so we show
 * "version N applied at …" plus the last error (if any) so the operator can
 * see whether their change actually landed.
 */
function ManagedConfigCard(props: { kiosk: Kiosk }) {
  const k = props.kiosk;
  let cfg: {
    hostname?: string;
    timezone?: string;
    network?: {
      mode?: string;
      interface?: string;
      ip_cidr?: string;
      gateway?: string;
      dns?: string[];
      vlan_id?: number;
    };
    wifi?: { ssid?: string };
  } = {};
  if (k.managed_config_json) {
    try { cfg = JSON.parse(k.managed_config_json); } catch { /* ignore */ }
  }
  const net = cfg.network ?? {};
  const wifi = cfg.wifi ?? {};
  const pending = k.managed_config_version > k.managed_config_applied_version;
  return (
    <div class="card" style="margin-bottom:1.5rem">
      <h2 style="margin:0 0 1rem; font-size:1.1rem">Managed Config (Pi image)</h2>
      <div style="font-size:0.85rem; color:#666; margin-bottom:0.75rem">
        <div>
          Version: {String(k.managed_config_version)}
          {" · Applied: "}{String(k.managed_config_applied_version)}
          {k.managed_config_applied_at ? <> (<LocalTime value={k.managed_config_applied_at} />)</> : null}
          {pending ? <span style="color:#b06; margin-left:0.5rem">pending push…</span> : null}
        </div>
        {k.managed_config_error
          ? <div style="color:#b00; margin-top:0.25rem">Last error: {k.managed_config_error}</div>
          : null}
      </div>
      <form method="post" action={`/admin/kiosks/${k.id}/managed-config`}>
        <div class="form-group">
          <label for="mc_hostname">Hostname</label>
          <input id="mc_hostname" name="hostname" type="text" class="form-input"
            value={cfg.hostname ?? ""} placeholder="betterframe-kiosk" />
        </div>
        <div class="form-group">
          <label for="mc_timezone">Timezone</label>
          <input id="mc_timezone" name="timezone" type="text" class="form-input"
            value={cfg.timezone ?? ""} placeholder="Etc/UTC" />
        </div>

        <h3 style="margin:1rem 0 0.5rem; font-size:0.95rem">Network</h3>
        <div class="form-group">
          <label for="mc_net_mode">Mode</label>
          <select id="mc_net_mode" name="network_mode" class="form-input">
            <option value="" selected={!net.mode}>—</option>
            <option value="dhcp" selected={net.mode === "dhcp"}>DHCP</option>
            <option value="static" selected={net.mode === "static"}>Static</option>
          </select>
        </div>
        <div class="form-group">
          <label for="mc_net_iface">Interface</label>
          <input id="mc_net_iface" name="network_interface" type="text" class="form-input"
            value={net.interface ?? ""} placeholder="eth0" />
        </div>
        <div class="form-group">
          <label for="mc_net_ip">Static IP (CIDR)</label>
          <input id="mc_net_ip" name="network_ip_cidr" type="text" class="form-input"
            value={net.ip_cidr ?? ""} placeholder="192.168.1.50/24" />
        </div>
        <div class="form-group">
          <label for="mc_net_gw">Gateway</label>
          <input id="mc_net_gw" name="network_gateway" type="text" class="form-input"
            value={net.gateway ?? ""} placeholder="192.168.1.1" />
        </div>
        <div class="form-group">
          <label for="mc_net_dns">DNS (comma-separated)</label>
          <input id="mc_net_dns" name="network_dns" type="text" class="form-input"
            value={(net.dns ?? []).join(", ")} placeholder="1.1.1.1, 8.8.8.8" />
        </div>
        <div class="form-group">
          <label for="mc_net_vlan">VLAN ID</label>
          <input id="mc_net_vlan" name="network_vlan_id" type="number" min="1" max="4094"
            class="form-input" value={net.vlan_id != null ? String(net.vlan_id) : ""} />
        </div>

        <h3 style="margin:1rem 0 0.5rem; font-size:0.95rem">Wi-Fi (optional)</h3>
        <div class="form-group">
          <label for="mc_wifi_ssid">SSID</label>
          <input id="mc_wifi_ssid" name="wifi_ssid" type="text" class="form-input"
            value={wifi.ssid ?? ""} />
        </div>
        <div class="form-group">
          <label for="mc_wifi_psk">PSK</label>
          <input id="mc_wifi_psk" name="wifi_psk" type="password" class="form-input"
            placeholder={wifi.ssid ? "(unchanged — leave blank to keep)" : ""} />
          <div style="font-size:0.75rem; color:#999; margin-top:0.2rem">
            Encrypted with cluster key before storage. Leave blank to keep existing PSK.
          </div>
        </div>

        <button type="submit" class="btn btn-primary">Save &amp; Push</button>
      </form>
    </div>
  );
}

function WindowsPolicyCard(props: { kiosk: Kiosk }) {
  const k = props.kiosk;
  let cfg: any = {};
  if (k.managed_config_json) {
    try { cfg = JSON.parse(k.managed_config_json); } catch { /* ignore */ }
  }
  const policy = cfg.windows_policy ?? {};
  const controls = policy.controls ?? {};
  const displays = policy.displays ?? {};
  const pending = k.managed_config_version > k.managed_config_applied_version;
  return (
    <div class="card" style="margin-bottom:1.5rem">
      <h2 style="margin:0 0 1rem; font-size:1.1rem">Windows Kiosk Policy</h2>
      <div style="font-size:0.85rem; color:#666; margin-bottom:0.75rem">
        Version: {String(k.managed_config_version)}
        {" · Applied: "}{String(k.managed_config_applied_version)}
        {pending ? <span style="color:#b06; margin-left:0.5rem">pending push...</span> : null}
        {k.managed_config_error ? <div style="color:#b00; margin-top:0.25rem">Last error: {k.managed_config_error}</div> : null}
      </div>
      <form method="post" action={`/admin/kiosks/${k.id}/windows-policy`}>
        <h3 style="margin:0 0 0.5rem; font-size:0.95rem">Host Controls</h3>
        <label style="display:block; margin-bottom:0.5rem">
          <input type="checkbox" name="display_power" value="1" checked={controls.display_power === true} /> Allow display standby/wake
        </label>
        <label style="display:block; margin-bottom:0.5rem">
          <input type="checkbox" name="host_sleep_wake" value="1" checked={controls.host_sleep_wake === true} /> Allow host sleep/wake
        </label>
        <label style="display:block; margin-bottom:0.5rem">
          <input type="checkbox" name="volume" value="1" checked={controls.volume === true} /> Allow volume control
        </label>
        <label style="display:block; margin-bottom:0.5rem">
          <input type="checkbox" name="host_reboot" value="1" checked={controls.host_reboot === true} /> Allow host reboot
        </label>
        <label style="display:block; margin-bottom:1rem">
          <input type="checkbox" name="app_restart" value="1" checked={controls.app_restart !== false} /> Allow app restart
        </label>

        <h3 style="margin:1rem 0 0.5rem; font-size:0.95rem">Display Takeover</h3>
        <div class="form-group">
          <label>Mode</label>
          <select name="display_mode" class="form-input">
            <option value="all" selected={displays.mode !== "selected"}>All reported displays</option>
            <option value="selected" selected={displays.mode === "selected"}>Selected display names only</option>
          </select>
        </div>
        <div class="form-group">
          <label>Selected Display Names</label>
          <textarea name="selected_display_names" class="form-input" rows="3" placeholder={`\\\\.\\DISPLAY1`}>{Array.isArray(displays.selected_display_names) ? displays.selected_display_names.join("\n") : ""}</textarea>
          <div class="form-hint">One Windows display name per line. Use the names reported in this kiosk's Displays table.</div>
        </div>
        <button type="submit" class="btn btn-primary">Save &amp; Push</button>
      </form>
    </div>
  );
}

function OperatorConsoleCard(props: { kiosk: Kiosk }) {
  const k = props.kiosk;
  let tools: Array<{ label: string; url: string }> = [];
  let vmsSettings: Record<string, unknown> = {};
  try { tools = JSON.parse(k.operator_tools_json || "[]"); } catch { /* show empty */ }
  try { vmsSettings = JSON.parse(k.simple_vms_settings_json || "{}"); } catch { /* show empty */ }
  const origin = k.operator_console_host
    ? `https://${k.operator_console_host}:${String(k.operator_console_port)}/operator/`
    : null;
  return (
    <div class="card" style="margin-bottom:1.5rem">
      <h2 style="margin:0 0 .5rem; font-size:1.1rem">Operator Console</h2>
      <p class="form-hint">Kiosk-hosted CCTV console. Station keys persist in the browser and the client exposes no logout action.</p>
      <form method="post" action={`/admin/kiosks/${k.id}/operator-console`}>
        <label style="display:block; margin-bottom:.75rem"><input type="checkbox" name="operator_console_enabled" value="1" checked={k.operator_console_enabled} /> Enable Operator Console</label>
        <div style="display:grid; grid-template-columns:2fr 1fr; gap:.75rem">
          <div class="form-group"><label>Stable hostname or static IP</label><input name="operator_console_host" class="form-input" value={k.operator_console_host ?? ""} placeholder="wall-01.local" /></div>
          <div class="form-group"><label>HTTPS port</label><input name="operator_console_port" type="number" class="form-input" value="18443" readonly /></div>
        </div>
        <div class="form-group"><label>Monitor 2 links</label><textarea name="operator_tools" class="form-input" rows="4" placeholder="Incidents|https://incident.example/">{tools.map((tool) => `${tool.label}|${tool.url}`).join("\n")}</textarea><div class="form-hint">One <code>Label|https://URL</code> entry per line.</div></div>
        <button type="submit" class="btn btn-primary">Save &amp; Push</button>
        {origin ? <a class="btn btn-ghost" style="margin-left:.5rem" href={origin}>Open Console</a> : null}
        {k.operator_console_host ? <a class="btn btn-ghost" style="margin-left:.5rem" href={`http://${k.operator_console_host}:18090/local/operator-certificate.crt`}>Download trust certificate</a> : null}
      </form>
      {k.operator_console_enabled ? (
        <div style="margin-top:1rem;padding-top:1rem;border-top:1px solid #eee">
          <form hx-post={`/admin/kiosks/${k.id}/operator-console/enroll`} hx-target={`#operator-enroll-${k.id}`} hx-swap="innerHTML" style="display:flex;gap:.5rem;align-items:end">
            <div class="form-group" style="flex:1;margin:0"><label>Station name</label><input name="name" class="form-input" value="CCTV Operator" maxlength="128" /></div>
            <button class="btn" type="submit">Generate one-time code</button>
          </form>
          <div id={`operator-enroll-${k.id}`} style="margin-top:.75rem"></div>
          <button class="btn btn-ghost" style="margin-top:.75rem" type="button" hx-get={`/admin/kiosks/${k.id}/operator-console/stations`} hx-target={`#operator-stations-${k.id}`} hx-swap="innerHTML">Refresh enrolled stations</button>
          <div id={`operator-stations-${k.id}`} style="margin-top:.5rem"></div>
        </div>
      ) : null}
    </div>
  );
}

function displayAvailabilityBadge(display: Display) {
  if (display.is_available === true) return <span class="badge badge-green">Connected</span>;
  if (display.is_available === false) return <span class="badge badge-gray">Disconnected</span>;
  return <span class="badge badge-gray">Unknown</span>;
}

export function KioskDisplaysFragment(rows: NonNullable<KioskEditProps["displayLayouts"]>) {
  if (!rows.length) return <p style="color:#999">No displays associated with this kiosk</p>;
  return (
    <div class="table-wrap">
      <table>
        <thead><tr><th>Name</th><th>Resolution</th><th>Connection</th><th>Power</th><th>Layout</th></tr></thead>
        <tbody>
          {rows.map(({ display, layouts }) => (
            <tr>
              <td>
                <a href={`/admin/displays/${display.id}`}><strong>{display.name}</strong></a>
                {!display.is_enabled && <span class="badge badge-gray" style="margin-left:.5rem">Disabled</span>}
              </td>
              <td>{String(display.width_px)}x{String(display.height_px)}<br /><small>Index {String(display.index)}</small></td>
              <td>{displayAvailabilityBadge(display)}</td>
              <td>{powerBadge(display.actual_power_state)}</td>
              <td>
                {display.is_enabled && (layouts.length ? (
                  <form method="post" action={`/admin/displays/${display.id}/layout`}
                    hx-post={`/admin/displays/${display.id}/layout`} hx-swap="none"
                    style="display:flex; gap:.5rem; align-items:center">
                    <select name="layout_id" aria-label={`Layout for ${display.name}`} class="form-input">
                      {layouts.map((layout) => (
                        <option value={layout.id} selected={layout.id === display.active_layout_id}>
                          {layout.name}{layout.id === display.active_layout_id ? " (active)" : ""}
                        </option>
                      ))}
                    </select>
                    <button type="submit" class="btn btn-sm">Switch</button>
                  </form>
                ) : <span style="color:#999">No attached layouts</span>)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function KioskEditPage(props: KioskEditProps) {
  const k = props.kiosk;
  const displayIdentification = KioskDisplayIdentification(k);
  const localLayouts = [...new Map((props.displayLayouts ?? [])
    .filter(({ display }) => display.is_enabled)
    .flatMap(({ layouts }) => layouts)
    .map((layout) => [layout.id, layout])).values()];
  const logging = parseKioskLogging(k.logging_json);
  return (
    <Layout
      title={`Kiosk: ${k.name}`}
      user={props.user}
      activeNav="kiosks"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <div style="max-width:700px">
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Edit Kiosk</h2>
          <form method="post" action={`/admin/kiosks/${k.id}`}>
            <div class="form-group">
              <label for="name">Name</label>
              <input id="name" name="name" type="text" class="form-input" value={k.name} required />
            </div>
            <div class="form-group">
              <label>
                <input type="checkbox" name="enabled" value="1" checked={k.enabled} />
                {" "}Enabled
              </label>
            </div>
            <button type="submit" class="btn btn-primary">Save</button>
            <a href="/admin/kiosks" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
          </form>
          <div style="margin-top:1rem">
            <a class="btn btn-ghost" href={'/admin/hostname-overrides/kiosks/' + encodeURIComponent(k.id)}>Network settings</a>
          </div>
          {displayIdentification && (
            <div style="margin-top:1rem">{displayIdentification}</div>
          )}
          <div style="margin-top:1rem; color:#666; font-size:0.85rem">
            <div>Hardware: {k.hardware_model ?? "—"}</div>
            <div>Paired: {k.paired_at ? <LocalTime value={k.paired_at} /> : "—"}</div>
            <div>Last seen: {k.last_seen_at ? <LocalTime value={k.last_seen_at} /> : "Never"}</div>
            <div>Client time: {logging.clientTime ? <LocalTime value={logging.clientTime} /> : "—"}</div>
            <div>
              Axiom (optional): {
                logging.axiomEnabled == null
                  ? "Unknown"
                  : !logging.axiomEnabled
                    ? "Disabled"
                    : logging.axiomActive
                      ? "Active"
                      : logging.axiomActive === false
                        ? "Enabled (not sending)"
                        : "Enabled"
              }
              {logging.axiomLastError ? (
                <span style="color:#c00; margin-left:0.5rem">Error: {logging.axiomLastError}</span>
              ) : null}
            </div>
            {logging.axiomEnabled ? (
              <div style="margin-top:0.25rem; font-size:0.8rem; color:#888">
                {logging.axiomEventsReceived != null ? `Events: ${logging.axiomEventsReceived}` : null}
                {logging.axiomFlushCount != null ? ` · Flushes: ${logging.axiomFlushCount}` : null}
                {logging.axiomErrorCount ? ` · Errors: ${logging.axiomErrorCount}` : null}
                {logging.axiomLastFlush ? <> · Last flush: <LocalTime value={logging.axiomLastFlush} /></> : null}
                {logging.axiomLastAttempt ? <> · Last attempt: <LocalTime value={logging.axiomLastAttempt} /></> : null}
              </div>
            ) : null}
          </div>
          {!isAndroidViewer(k) || supportsAndroidStandby(k) ? (
            <div style="margin-top:1rem; padding-top:1rem; border-top:1px solid #eee">
              <div style="font-size:0.85rem; font-weight:600; margin-bottom:0.5rem">Display Power</div>
              {supportsAndroidStandby(k) ? <div class="form-hint">Standby blanks the app and stops playback. Wake resumes it while the device screen is on.</div> : null}
              <button
                type="button"
                class="btn btn-sm"
                {...{
                  "hx-post": `/admin/kiosks/${String(k.id)}/power/wake`,
                  "hx-swap": "none",
                }}
              >Wake</button>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                style="margin-left:0.5rem"
                {...{
                  "hx-post": `/admin/kiosks/${String(k.id)}/power/standby`,
                  "hx-swap": "none",
                }}
              >Standby</button>
            </div>
          ) : null}

          <div style="margin-top:1rem; padding-top:1rem; border-top:1px solid #eee">
            <div style="font-size:0.85rem; font-weight:600; margin-bottom:0.5rem">Hardware</div>
            <div style="display:flex; gap:1.5rem; flex-wrap:wrap; font-size:0.85rem; color:#666; margin-bottom:0.75rem">
              <div>CPU: {k.cpu_temp_c != null ? `${k.cpu_temp_c.toFixed(1)}°C` : "—"}</div>
              <div>Fan: {k.fan_rpm ?? 0} RPM</div>
              <div>CPU Load: {percentText(k.cpu_load_percent)}</div>
              <div>RAM: {mbPair(k.memory_used_mb, k.memory_total_mb)}</div>
              <div>Disk: {k.disk_free_mb != null && k.disk_total_mb != null ? `${String(k.disk_free_mb)} MB free / ${String(k.disk_total_mb)} MB` : "—"} {k.disk_used_percent != null ? `(${k.disk_used_percent.toFixed(1)}%)` : ""}</div>
              <div>PWM: {k.fan_pwm ?? 0}/255</div>
              <div>Fan policy: &lt;30°C off · 30–40°C 50% · &gt;40°C full</div>
            </div>
            {(() => {
              const parts = (() => {
                const raw = (k as any).partitions_json;
                if (!raw) return [];
                if (Array.isArray(raw)) return raw;
                if (typeof raw === "string") { try { return JSON.parse(raw); } catch { return []; } }
                return [];
              })();
              if (parts.length === 0) return null;
              return (
                <div style="margin-top:0.5rem">
                  <div style="font-size:0.8rem; color:#999; margin-bottom:0.25rem">Partitions</div>
                  <table style="font-size:0.8rem; border-collapse:collapse; width:100%">
                    <thead><tr style="border-bottom:1px solid #eee; text-align:left">
                      <th style="padding:2px 8px">Mount</th>
                      <th style="padding:2px 8px">Device</th>
                      <th style="padding:2px 8px">Total</th>
                      <th style="padding:2px 8px">Used</th>
                      <th style="padding:2px 8px">Free</th>
                      <th style="padding:2px 8px">%</th>
                    </tr></thead>
                    <tbody>
                      {parts.map((p: any) => (
                        <tr style="border-bottom:1px solid #f5f5f5">
                          <td style="padding:2px 8px; font-family:monospace">{p.mountpoint}</td>
                          <td style="padding:2px 8px; font-family:monospace; color:#999">{p.device}</td>
                          <td style="padding:2px 8px">{String(p.total_mb)} MB</td>
                          <td style="padding:2px 8px">{String(p.used_mb)} MB</td>
                          <td style="padding:2px 8px">{String(p.free_mb)} MB</td>
                          <td style="padding:2px 8px">{typeof p.used_percent === "number" ? `${p.used_percent.toFixed(1)}%` : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}
            {!isAndroidViewer(k) ? (
              <>
                <div style="margin-top:1rem; padding-top:0.75rem; border-top:1px solid #f0f0f0; display:flex; gap:0.5rem; align-items:center">
                  <div style="font-size:0.8rem; font-weight:600">Power</div>
                  <button type="button" class="btn btn-sm btn-ghost" style="color:#c00" {...{
                    "hx-post": `/admin/kiosks/${String(k.id)}/reboot`,
                    "hx-swap": "none",
                    "hx-confirm": "Reboot this kiosk? It will be offline for ~30 seconds.",
                  }}>Reboot</button>
                </div>
                <div style="margin-top:1rem; padding-top:0.75rem; border-top:1px solid #f0f0f0">
                  <div style="font-size:0.8rem; font-weight:600; margin-bottom:0.5rem">Audio</div>
                  <form style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap; margin-bottom:0.5rem" {...{
                    "hx-post": `/admin/kiosks/${String(k.id)}/volume`,
                    "hx-swap": "none",
                  }}>
                    <input
                      type="range"
                      name="volume"
                      min="0"
                      max="100"
                      value={String((k as any).audio_default_volume_percent ?? 50)}
                      style="width:12rem"
                      {...{"oninput": "this.nextElementSibling.value = this.value + '%'"}}
                    />
                    <output style="font-size:0.85rem; min-width:3rem">{String((k as any).audio_default_volume_percent ?? 50)}%</output>
                    <button type="submit" name="action" value="apply" class="btn btn-sm btn-ghost">Apply</button>
                    <button type="submit" name="action" value="save_default" class="btn btn-sm">Save Boot Default</button>
                  </form>
                  <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap">
                    <button type="button" class="btn btn-sm btn-ghost" {...{
                      "hx-post": `/admin/kiosks/${String(k.id)}/volume`,
                      "hx-vals": JSON.stringify({ action: "mute" }),
                      "hx-swap": "none",
                    }}>Mute</button>
                    <button type="button" class="btn btn-sm btn-ghost" {...{
                      "hx-post": `/admin/kiosks/${String(k.id)}/volume`,
                      "hx-vals": JSON.stringify({ action: "unmute" }),
                      "hx-swap": "none",
                    }}>Unmute</button>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </div>

        {/* Associated displays */}
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Displays</h2>
          <div hx-get={`/admin/kiosks/${k.id}/displays/fragment`}
            hx-trigger="every 5s [!this.contains(document.activeElement)]" hx-swap="innerHTML">
            {KioskDisplaysFragment(props.displayLayouts ?? (props.displays ?? []).map((display) => ({ display, layouts: [] })))}
          </div>
        </div>

        {props.firmwareReleases && (
          KioskFirmwarePanel({ kiosk: props.kiosk, releases: props.firmwareReleases })
        )}

        {props.osReleases && (
          KioskOsUpdatePanel({ kiosk: props.kiosk, releases: props.osReleases })
        )}

        {(props.kiosk.local_key && props.kiosk.local_port) && KioskLocalPanel({ kiosk: props.kiosk, layouts: localLayouts, cameras: props.localCameras })}

        {SimpleVmsKioskCard({ kiosk: props.kiosk, sources: props.simpleVmsSources ?? [] })}
        {OperatorConsoleCard({ kiosk: props.kiosk })}

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Tailscale VPN</h2>
          {(() => {
            const ts = (k as any).tailscale;
            if (!ts || !ts.installed) return <p style="color:#999; font-size:0.85rem">Tailscale not installed on this kiosk.</p>;
            if (ts.logged_in) return (
              <div style="font-size:0.85rem">
                <div style="display:flex; gap:1rem; flex-wrap:wrap; color:#666; margin-bottom:0.5rem">
                  <div><span class="badge badge-green">Connected</span></div>
                  {ts.ip ? <div>{"IP: "}{String(ts.ip)}</div> : ""}
                  {ts.hostname ? <div>{"Host: "}{String(ts.hostname)}</div> : ""}
                </div>
              </div>
            );
            return (
              <form method="POST" action={`/admin/kiosks/${String(k.id)}/tailscale`}
                style="display:flex; gap:0.5rem; align-items:end">
                <label style="font-size:0.85rem">
                  {"Auth Key"}<br/>
                  <input type="password" name="auth_key" required style="width:20rem" placeholder="tskey-auth-..." />
                </label>
                <button type="submit" class="btn btn-sm">Connect</button>
              </form>
            );
          })()}
        </div>

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Remote Debug</h2>
          {kioskDebugEnabled(k) ? (
            <div style="display:flex; gap:0.5rem; flex-wrap:wrap">
              <a href={`/admin/kiosks/${String(k.id)}/logs`} class="btn btn-sm">Live journal (debug)</a>
              <a href={`/admin/kiosks/${String(k.id)}/terminal`} class="btn btn-sm">Terminal</a>
            </div>
          ) : (
            <div style="display:flex; gap:0.5rem; flex-wrap:wrap; align-items:center">
              <button type="button" class="btn btn-sm" disabled title={kioskDebugRequirement(k)}>Journal Logs</button>
              <button type="button" class="btn btn-sm" disabled title={kioskDebugRequirement(k)}>Terminal</button>
              <span style="font-size:0.8rem; color:#999">{kioskDebugRequirement(k)}</span>
            </div>
          )}
        </div>

        {/* GPIO bindings */}
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">GPIO Bindings</h2>
          <p style="color:#666; font-size:0.85rem; margin-bottom:1rem">
            Each input binding fires an event with the configured topic when the
            pin's edge triggers. Pi 5's main GPIO chip is <code>gpiochip4</code>;
            older Pis use <code>gpiochip0</code>.
          </p>
          {props.gpioBindings && props.gpioBindings.length > 0 ? (
            <div class="table-wrap" style="margin-bottom:1rem">
              <table>
                <thead>
                  <tr>
                    <th>Chip</th>
                    <th>Pin</th>
                    <th>Dir</th>
                    <th>Pull</th>
                    <th>Edge</th>
                    <th>Topic</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {props.gpioBindings.map((g) => (
                    <tr>
                      <td style="font-family:monospace; font-size:0.85rem">{g.chip}</td>
                      <td style="font-family:monospace">{String(g.pin)}</td>
                      <td><span class="badge badge-gray">{g.direction}</span></td>
                      <td style="font-size:0.85rem">{g.pull ?? "—"}</td>
                      <td style="font-size:0.85rem">{g.edge ?? "—"}</td>
                      <td style="font-family:monospace; font-size:0.85rem">{g.topic}</td>
                      <td>
                        <button
                          type="button"
                          class="btn btn-sm btn-danger"
                          {...{
                            "hx-post": `/admin/kiosks/${String(k.id)}/gpio/${String(g.id)}/delete`,
                            "hx-target": "closest tr",
                            "hx-swap": "outerHTML",
                            "hx-confirm": "Remove GPIO binding?",
                          }}
                        >×</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p style="color:#999; margin-bottom:1rem">No GPIO bindings configured</p>
          )}

          <form method="post" action={`/admin/kiosks/${k.id}/gpio`} style="display:grid; grid-template-columns:repeat(6, 1fr) auto; gap:0.5rem; align-items:end">
            <div>
              <label style="font-size:0.75rem; color:#666">Chip</label>
              <input name="chip" class="form-input" value="gpiochip0" />
            </div>
            <div>
              <label style="font-size:0.75rem; color:#666">Pin</label>
              <input name="pin" type="number" class="form-input" required min="0" />
            </div>
            <div>
              <label style="font-size:0.75rem; color:#666">Dir</label>
              <select name="direction" class="form-input">
                <option value="in">in</option>
                <option value="out">out</option>
              </select>
            </div>
            <div>
              <label style="font-size:0.75rem; color:#666">Pull</label>
              <select name="pull" class="form-input">
                <option value="">—</option>
                <option value="up">up</option>
                <option value="down">down</option>
                <option value="none">none</option>
              </select>
            </div>
            <div>
              <label style="font-size:0.75rem; color:#666">Edge</label>
              <select name="edge" class="form-input">
                <option value="">—</option>
                <option value="rising">rising</option>
                <option value="falling">falling</option>
                <option value="both">both</option>
              </select>
            </div>
            <div>
              <label style="font-size:0.75rem; color:#666">Topic</label>
              <input name="topic" class="form-input" required placeholder="gpio/button-1" />
            </div>
            <button type="submit" class="btn btn-primary btn-sm">Add</button>
          </form>
        </div>

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Labels</h2>
          <div id={`kiosk-labels-${String(k.id)}`}>
            {renderKioskLabels(k.id, props.labels, props.allLabels)}
          </div>
        </div>

        {k.capabilities?.includes("windows") ? <WindowsPolicyCard kiosk={k} /> : null}

        {k.managed_image ? <ManagedConfigCard kiosk={k} /> : null}

        <div id="diagnostic-logs" class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 .5rem; font-size:1.1rem">Stored logs</h2>
          <p class="form-hint">Search OS and application logs, inspect full messages and context, and browse retained history.</p>
          <a class="btn btn-primary" href={`/admin/kiosks/${encodeURIComponent(k.id)}/diagnostics`}>Open log viewer</a>
          <a class="btn btn-ghost" href="/admin/logs" style="margin-left:.5rem">All kiosk logs</a>
        </div>

        <form method="post" action={`/admin/kiosks/${k.id}/delete`} style="margin-top:1rem">
          <button type="submit" class="btn btn-danger" {...{"onclick": "return confirm('Delete this kiosk?')"}}>Delete Kiosk</button>
        </form>
      </div>
    </Layout>
  );
}

// ---- Labels Management ------------------------------------------------------

interface LabelsPageProps {
  user: string;
  labels: Label[];
  error?: string;
}

export function LabelsPage(props: LabelsPageProps) {
  return (
    <Layout
      title="Labels"
      user={props.user}
      activeNav="labels"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div class="section-header">
        <h2 class="section-title">All Labels</h2>
      </div>
      <div style="max-width:500px; margin-bottom:1.5rem">
        <form method="post" action="/admin/labels/new" style="display:flex; gap:0.5rem">
          <input name="name" type="text" class="form-input" placeholder="New label name" required pattern="[a-z0-9][a-z0-9_-]*" style="flex:1" />
          <input name="color" type="color" value="#2563eb" style="width:40px; height:38px; border:1px solid #d0d0d0; border-radius:4px" />
          <button type="submit" class="btn btn-primary">Create</button>
        </form>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Color</th><th>Actions</th></tr></thead>
          <tbody>
            {props.labels.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">No labels</td></tr>
            ) : (
              props.labels.map((l) => (
                <tr>
                  <td><strong>{l.name}</strong></td>
                  <td>{l.color ? <span class="badge" style={`background-color:${l.color}; color:#fff`}>{l.color}</span> : "—"}</td>
                  <td>
                    <form method="post" action={`/admin/labels/${l.id}/delete`} style="display:inline">
                      <button type="submit" class="btn btn-sm btn-danger" {...{"onclick": "return confirm('Delete label?')"}}>Delete</button>
                    </form>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Layouts ----------------------------------------------------------------

interface LayoutsPageProps {
  user: string;
  layouts: LayoutType[];
  /** layout_id → number of displays the layout is attached to */
  displayCounts: Map<string, number>;
}

export function LayoutsPage(props: LayoutsPageProps) {
  return (
    <Layout title="Layouts" user={props.user} activeNav="layouts">
      <div class="section-header">
        <h2 class="section-title">All Layouts</h2>
        <a href="/admin/layouts/new" class="btn btn-primary">New Layout</a>
      </div>
      <p style="color:#666; margin-bottom:1.25rem">
        Layouts are standalone — they define a grid of regions and bind cameras or
        other content into them. Attach a layout to one or more displays from the
        display's edit page.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Displays</th>
              <th>Priority</th>
            </tr>
          </thead>
          <tbody>
            {props.layouts.length === 0 ? (
              <tr><td colspan="3" style="text-align:center; color:#999; padding:2rem">No layouts created yet</td></tr>
            ) : (
              props.layouts.map((l) => {
                const count = props.displayCounts.get(l.id) ?? 0;
                return (
                  <tr>
                    <td><a href={`/admin/layouts/${l.id}`}><strong>{l.name}</strong></a></td>
                    <td>
                      {count === 0
                        ? <span style="color:#999">unattached</span>
                        : <span>{String(count)} display{count !== 1 ? "s" : ""}</span>}
                    </td>
                    <td>
                      {l.priority === "hot"
                        ? <span class="badge badge-red">hot</span>
                        : l.priority === "cold"
                          ? <span class="badge badge-blue">cold</span>
                          : <span class="badge badge-gray">normal</span>
                      }
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Layout New -------------------------------------------------------------

interface LayoutNewPageProps {
  user: string;
  error?: string;
  values?: Record<string, string>;
}

export function LayoutNewPage(props: LayoutNewPageProps) {
  const v = props.values ?? {};
  return (
    <Layout
      title="New Layout"
      user={props.user}
      activeNav="layouts"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div style="max-width:600px">
        <p style="color:#666; margin-bottom:1.25rem">
          Create an empty layout. You'll add cells visually on the next page,
          then attach the layout to one or more displays.
        </p>
        <div class="card">
          <form method="post" action="/admin/layouts/new">
            <div class="form-group">
              <label for="name">Layout Name</label>
              <input id="name" name="name" type="text" class="form-input" required maxlength="128" value={v["name"] ?? ""} />
            </div>

            <div class="form-group">
              <label for="description">Description (optional)</label>
              <input id="description" name="description" type="text" class="form-input" value={v["description"] ?? ""} />
            </div>

            <div class="form-group">
              <label for="priority">Priority</label>
              <select id="priority" name="priority" class="form-input">
                <option value="normal" selected={v["priority"] !== "hot" && v["priority"] !== "cold"}>Normal</option>
                <option value="hot" selected={v["priority"] === "hot"}>Hot (always warm)</option>
                <option value="cold" selected={v["priority"] === "cold"}>Cold</option>
              </select>
            </div>
            <div class="form-group">
              <label for="idle_timeout_seconds">Idle Timeout Override (seconds)</label>
              <input id="idle_timeout_seconds" name="idle_timeout_seconds" type="number" class="form-input" value={v["idle_timeout_seconds"] ?? ""} min="0" placeholder="Use display default" />
            </div>

            <div class="form-group">
              <label>
                <input type="checkbox" name="resets_idle_timer" value="1" checked={v["resets_idle_timer"] !== "0"} />
                {" "}Resets idle timer when activated
              </label>
            </div>

            <button type="submit" class="btn btn-primary">Create Layout</button>
            <a href="/admin/layouts" class="btn btn-ghost" style="margin-left:0.5rem">Cancel</a>
          </form>
        </div>
      </div>
    </Layout>
  );
}

// ---- Layout Edit ------------------------------------------------------------

interface LayoutEditPageProps {
  user: string;
  layout: LayoutType;
  /** Displays this layout is attached to (informational, read-only). */
  displays: Display[];
  cells: LayoutCell[];
  cameras: Camera[];
  entities: Entity[];
  devices: CameraDevice[];
  /** If set, render the content-assignment form for this cell beneath the grid. */
  selectedCellId?: number | null;
  error?: string;
  success?: string;
}

export const LAYOUT_BUILDER_CSS = `
.layout-builder { display: grid; gap: 4px; width: 100%; min-height: min(56.25vw, 720px); background: #ddd; padding: 4px; border-radius: 4px; }
.layout-cell { background: #fff; border: 2px solid #2563eb; border-radius: 4px; display: flex; align-items: center; justify-content: center; cursor: pointer; position: relative; min-height: 60px; padding: 4px; text-align: center; font-size: 0.85rem; font-weight: 600; color: #1e40af; overflow: visible; }
.layout-cell:hover { background: #f0f7ff; }
.layout-cell.editing { background: #f9fafb; border-color: #1e40af; box-shadow: 0 0 0 2px #1e40af33; cursor: default; align-items: stretch; justify-content: stretch; text-align: left; font-weight: 400; color: inherit; padding: 8px; overflow: auto; }
.layout-cell-empty-text { color: #aaa; font-size: 0.75rem; font-weight: 400; }
.layout-cell:has(.layout-cell-empty-text) { border-style: dashed; border-color: #ccc; background: #fafafa; }
.layout-cell-side { position: absolute; opacity: 0; transition: opacity 0.2s; z-index: 3; }
.layout-cell:hover .layout-cell-side, .layout-cell-side:hover { opacity: 1; }
.layout-cell-side-top { top: -12px; left: 50%; transform: translateX(-50%); }
.layout-cell-side-right { right: -12px; top: 50%; transform: translateY(-50%); }
.layout-cell-side-bottom { bottom: -12px; left: 50%; transform: translateX(-50%); }
.layout-cell-side-left { left: -12px; top: 50%; transform: translateY(-50%); }
.layout-cell-side-trigger { background: #2563eb; color: #fff; border: none; width: 24px; height: 24px; border-radius: 50%; cursor: pointer; font-size: 16px; line-height: 1; padding: 0; }
.layout-cell-side-trigger:hover { background: #1e40af; }
.layout-cell-side-menu { display: none; position: absolute; gap: 4px; background: #111827; border-radius: 4px; padding: 4px; box-shadow: 0 8px 18px rgba(15, 23, 42, 0.25); left: 50%; top: 50%; transform: translate(-50%, -50%); }
.layout-cell-side:hover .layout-cell-side-menu { display: flex; }
.layout-cell-side-menu button { background: #fff; color: #111827; border: none; border-radius: 3px; cursor: pointer; font-size: 0.7rem; line-height: 1; padding: 5px 7px; white-space: nowrap; }
.layout-cell-side-menu button:hover { background: #dbeafe; color: #1e40af; }
.layout-cell-delete { position: absolute; top: 4px; right: 4px; background: rgba(220, 38, 38, 0.9); color: #fff; border: none; width: 20px; height: 20px; border-radius: 50%; cursor: pointer; font-size: 12px; line-height: 1; padding: 0; opacity: 0; transition: opacity 0.2s; z-index: 2; }
.layout-cell:hover .layout-cell-delete { opacity: 1; }
.layout-cell-edit-form { width: 100%; }
.layout-cell-edit-form .form-group { margin-bottom: 0.5rem; }
.layout-cell-edit-form label { font-size: 0.75rem; font-weight: 600; display: block; margin-bottom: 0.15rem; }
.layout-cell-edit-form .form-input, .layout-cell-edit-form input, .layout-cell-edit-form select, .layout-cell-edit-form textarea { font-size: 0.8rem; padding: 0.25rem 0.4rem; width: 100%; box-sizing: border-box; }
.layout-cell-edit-form .btn { font-size: 0.75rem; padding: 0.25rem 0.6rem; }
.layout-cell-edit-form-actions { display: flex; gap: 0.35rem; margin-top: 0.5rem; flex-wrap: wrap; }
.layout-cell-edit-form .span-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.35rem; }
.layout-editor-shell { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 1rem; align-items: start; }
.layout-editor-sidebar { position: sticky; top: 1rem; border: 1px solid #d1d5db; border-radius: 4px; background: #fff; padding: 0.9rem; min-height: 220px; }
.layout-editor-sidebar-empty { color: #666; font-size: 0.85rem; line-height: 1.4; }
.layout-minimap { display: grid; gap: 1px; background: #111827; border: 1px solid #111827; width: 100%; max-width: 260px; aspect-ratio: 1 / 1; margin-bottom: 0.9rem; }
.layout-minimap-pixel { background: #374151; min-width: 0; min-height: 0; }
.layout-minimap-pixel.empty { background: #1f2937; }
.layout-minimap-pixel.selected { background: #16a34a; }
.layout-editor-sidebar h3 { margin: 0 0 0.75rem; font-size: 1rem; }
@media (max-width: 1100px) { .layout-editor-shell { grid-template-columns: 1fr; } .layout-editor-sidebar { position: static; } }
.layout-empty { display: flex; align-items: center; justify-content: center; aspect-ratio: 16/9; background: #f3f4f6; border-radius: 4px; }
.layout-empty-add { background: #2563eb; color: #fff; border: none; width: 80px; height: 80px; border-radius: 50%; cursor: pointer; font-size: 36px; line-height: 1; padding: 0; }
.layout-empty-add:hover { background: #1e40af; }
.layout-quick-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1rem; }
.layout-quick-actions form { display: inline-flex; }
.layout-quick-actions .btn { white-space: nowrap; }
`;

const LAYOUT_QUICK_PRESETS = [
  { id: "single", label: "1x1" },
  { id: "grid-2", label: "2x2" },
  { id: "grid-4", label: "4x4" },
  { id: "grid-8", label: "8x8" },
  { id: "left-focus", label: "Big left + rail" },
  { id: "focus-right-bottom", label: "Focus + right/bottom" },
] as const;

function cellLabel(
  c: LayoutCell,
  entityById: Map<string, Entity>,
  cameraById: Map<string, Camera>,
): string {
  if (c.entity_id != null) {
    const ent = entityById.get(c.entity_id);
    if (ent) return ent.name;
  }
  if (c.content_type === "camera" && c.camera_id) {
    return cameraById.get(c.camera_id)?.name ?? `cam #${String(c.camera_id)}`;
  }
  if (c.content_type === "none") return "None";
  if (c.content_type === "web") return c.web_url ? `Web: ${c.web_url}` : "Web";
  if (c.content_type === "html") return c.html_content ? "HTML" : "HTML (empty)";
  return "Empty";
}

function cellGridStyle(c: LayoutCell): string {
  return `grid-column:${String(c.col + 1)} / span ${String(c.col_span)}; grid-row:${String(c.row + 1)} / span ${String(c.row_span)};`;
}

function actionParamsText(inputOptions: Record<string, unknown>, kind: "click" | "double_click" | "hold"): string {
  const events = inputOptions["events"];
  if (!events || typeof events !== "object") return "{}";
  const event = (events as Record<string, unknown>)[kind];
  if (!event || typeof event !== "object") return "{}";
  const params = (event as Record<string, unknown>)["params"];
  return JSON.stringify(params && typeof params === "object" ? params : {}, null, 2);
}

function actionName(inputOptions: Record<string, unknown>, kind: "click" | "double_click" | "hold"): string {
  const events = inputOptions["events"];
  if (!events || typeof events !== "object") return "";
  const event = (events as Record<string, unknown>)[kind];
  if (!event || typeof event !== "object") return "";
  const action = (event as Record<string, unknown>)["action"];
  return typeof action === "string" ? action : "";
}

function renderMiniMap(cells: LayoutCell[], selectedCellId: string): string {
  let gridCols = 1;
  let gridRows = 1;
  for (const c of cells) {
    const right = c.col + c.col_span;
    const bottom = c.row + c.row_span;
    if (right > gridCols) gridCols = right;
    if (bottom > gridRows) gridRows = bottom;
  }
  const slots: Array<{ occupied: boolean; selected: boolean }> = [];
  for (let row = 0; row < gridRows; row += 1) {
    for (let col = 0; col < gridCols; col += 1) {
      const owner = cells.find((cell) =>
        row >= cell.row && row < cell.row + cell.row_span
        && col >= cell.col && col < cell.col + cell.col_span
      );
      slots.push({ occupied: !!owner, selected: owner?.id === selectedCellId });
    }
  }
  return (
    <div
      class="layout-minimap"
      aria-hidden="true"
      style={`grid-template-columns:repeat(${String(gridCols)}, minmax(0, 1fr)); grid-template-rows:repeat(${String(gridRows)}, minmax(0, 1fr))`}
    >
      {slots.map((slot) => (
        <div class={`layout-minimap-pixel${slot.occupied ? "" : " empty"}${slot.selected ? " selected" : ""}`}></div>
      ))}
    </div>
  );
}

export function renderCellSidebar(
  layoutId: string,
  selected: LayoutCell | null,
  cells: LayoutCell[],
  entities: Entity[],
  cameras: Camera[],
): string {
  if (!selected) {
    return (
      <div id="layout-cell-sidebar" class="layout-editor-sidebar">
        <div class="layout-editor-sidebar-empty">Select a block to edit its content, fit, input, and click actions.</div>
      </div>
    );
  }

  const entityById = new Map<string, Entity>();
  for (const e of entities) entityById.set(e.id, e);
  const c = selected;
  const cellGetUrl = `/admin/layouts/${String(layoutId)}/cells/${String(c.id)}`;
  const deleteUrl = `${cellGetUrl}/delete`;
  const inputOptions = c.input_options_json ?? {};
  const keyboardMode = String(inputOptions["keyboard_mode"] ?? "disabled");
  const allowlist = Array.isArray(inputOptions["keyboard_allowlist"]) ? inputOptions["keyboard_allowlist"].join(", ") : "";
  const actionKinds = [
    ["click", "Click"],
    ["double_click", "Double Click"],
    ["hold", "Hold"],
  ] as const;

  return (
    <div id="layout-cell-sidebar" class="layout-editor-sidebar">
      {renderMiniMap(cells, String(c.id))}
      <h3>Block Configuration</h3>
      <form class="layout-cell-edit-form" {...{"hx-on::response-error": "var box=this.querySelector('[data-web-actions-error]');if(box){try{box.textContent=JSON.parse(event.detail.xhr.responseText).error}catch(e){box.textContent='Unable to save block'}}"}} hx-post={cellGetUrl} hx-target="#layout-cell-sidebar" hx-swap="outerHTML">
        <div class="form-group">
          <label>Entity</label>
          <select name="entity_id" class="form-input">
            <option value="">-- Empty --</option>
            {entities.map((e) => (
              <option value={String(e.id)} selected={c.entity_id === e.id}>
                [{entityTypeLabel(e.type)}] {escapeText(entityDisplayName(e))}
              </option>
            ))}
          </select>
          <div class="form-hint" style="font-size:0.7rem">
            <a href="/admin/iptv" class="btn">IPTV channels</a>
            <a href="/admin/entities/new">+ New entity</a>
          </div>
        </div>

        <div class="form-group" style={(c.entity_id != null && entityById.get(c.entity_id)?.type === "camera") ? "" : "display:none"}>
          <label>Stream</label>
          <select name="stream_selector" class="form-input">
            <option value="auto" selected={c.stream_selector === "auto"}>Auto</option>
            <option value="main" selected={c.stream_selector === "main"}>Main</option>
            <option value="sub" selected={c.stream_selector === "sub"}>Sub</option>
          </select>
        </div>

        <div class="form-group">
          <input type="hidden" name="audio_present" value="1" />
          <label><input type="checkbox" name="audio" value="1" checked={c.options?.["audio"] === true} /> Play audio</label>
          <div class="form-hint">Muted by default. Web content also requires the entity’s Sound permission.</div>
        </div>
        <div class="form-group">
          <label>Fit</label>
          <select name="fit" class="form-input">
            <option value="cover" selected={c.fit === "cover"}>Cover (fill, crop overflow)</option>
            <option value="contain" selected={c.fit === "contain"}>Contain (letterbox)</option>
            <option value="fill" selected={c.fit === "fill"}>Fill (stretch)</option>
          </select>
        </div>

        {c.entity_id != null && entityById.get(c.entity_id)?.type === "web" && (
          <div class="form-hint">Authentication is configured on the <a href={`/admin/entities/${c.entity_id}`}>web entity</a>.</div>
        )}

        {c.entity_id != null && ["web", "html", "dashboard", "ablesign"].includes(entityById.get(c.entity_id)?.type ?? "") &&
          <WebActionsEditor config={c.options?.["web_actions"] as WebActions | undefined} />}

        <div class="form-group span-grid">
          <div>
            <label>Width</label>
            <input name="col_span" type="number" class="form-input" min="1" value={String(c.col_span)} />
          </div>
          <div>
            <label>Height</label>
            <input name="row_span" type="number" class="form-input" min="1" value={String(c.row_span)} />
          </div>
        </div>

        <div class="form-group">
          <label>ioBOX Keyboard</label>
          <select name="keyboard_mode" class="form-input">
            <option value="disabled" selected={keyboardMode === "disabled"}>Disabled</option>
            <option value="all" selected={keyboardMode === "all"}>All keys</option>
            <option value="alphanumeric" selected={keyboardMode === "alphanumeric"}>Alphanumeric</option>
            <option value="custom" selected={keyboardMode === "custom"}>Custom</option>
          </select>
        </div>
        <div class="form-group">
          <label>Allowed Keys</label>
          <input name="keyboard_allowlist" class="form-input" value={allowlist} placeholder="Enter, Digit1, ArrowLeft" />
        </div>
        <label style="display:block; font-size:0.75rem; margin-bottom:0.25rem">
          <input type="checkbox" name="mouse_enabled" value="1" checked={inputOptions["mouse_enabled"] === true} /> Mouse
        </label>
        <label style="display:block; font-size:0.75rem">
          <input type="checkbox" name="ptz_enabled" value="1" checked={inputOptions["ptz_enabled"] === true} /> PTZ
        </label>

        <div class="card" style="box-shadow:none; border:1px solid #eee; margin:0.8rem 0; padding:0.8rem">
          <h4 style="margin:0 0 0.6rem; font-size:0.85rem">Block Events</h4>
          {actionKinds.map(([kind, label]) => (
            <div class="form-group">
              <label>{label} Action</label>
              <input name={`${kind}_action`} class="form-input" value={actionName(inputOptions, kind)} placeholder="layout.switch" />
              <textarea name={`${kind}_params_json`} class="form-input" rows="3" style="margin-top:0.25rem" placeholder={`{"layout_id":"..."}`}>{actionParamsText(inputOptions, kind)}</textarea>
            </div>
          ))}
        </div>

        <div class="layout-cell-edit-form-actions">
          <button type="submit" class="btn btn-primary">Save</button>
          <button type="button" class="btn btn-danger" hx-post={deleteUrl} hx-target="#layout-cell-sidebar" hx-swap="outerHTML" hx-confirm="Delete this cell?">Delete</button>
        </div>
      </form>
      <div hx-get={`/admin/overlays/blocks/${c.id}`} hx-trigger="load" hx-swap="outerHTML">Loading overlay…</div>
    </div>
  );
}

export function renderCellSidebarResponse(
  layoutId: string,
  selectedCellId: string | null,
  cells: LayoutCell[],
  entities: Entity[],
  cameras: Camera[],
): string {
  const selected = selectedCellId ? cells.find((cell) => cell.id === selectedCellId) ?? null : null;
  return (
    <>
      {renderCellSidebar(layoutId, selected, cells, entities, cameras)}
      <div id="layout-grid" hx-swap-oob="innerHTML">
        {renderGrid(layoutId, cells, entities, cameras, selectedCellId)}
      </div>
    </>
  );
}

/**
 * Render a single cell in the layout grid. Clicking it loads the cell into the
 * editor sidebar. Returns a `<div class="layout-cell" ...>` element.
 */
export function renderCell(
  layoutId: string,
  c: LayoutCell,
  entities: Entity[],
  cameras: Camera[],
  selected = false,
): string {
  const cameraById = new Map<string, Camera>();
  for (const cam of cameras) cameraById.set(cam.id, cam);
  const entityById = new Map<string, Entity>();
  for (const e of entities) entityById.set(e.id, e);
  const style = cellGridStyle(c);
  const cellGetUrl = `/admin/layouts/${String(layoutId)}/cells/${String(c.id)}`;
  const cellEditUrl = `${cellGetUrl}/edit`;
  const addUrl = `/admin/layouts/${String(layoutId)}/cells`;
  const deleteUrl = `${cellGetUrl}/delete`;
  const resizeUrl = `${cellGetUrl}/resize`;

  // Empty when no entity is bound.
  const ent = c.entity_id != null ? entityById.get(c.entity_id) ?? null : null;
  const isEmpty = !ent && (
    c.content_type === "none"
    || (c.content_type === "html" && !c.html_content)
    || (c.content_type === "camera" && !c.camera_id)
    || (c.content_type === "web" && !c.web_url)
  );
  const label = cellLabel(c, entityById, cameraById);

  return (
    <div
      class={`layout-cell${selected ? " bf-selected" : ""}`}
      id={`cell-${String(c.id)}`}
      data-cell-id={String(c.id)}
      style={style}
      hx-get={cellEditUrl}
      hx-target="#layout-cell-sidebar"
      hx-swap="outerHTML"
      hx-trigger="click"
    >
      {isEmpty
        ? <span class="layout-cell-empty-text" style="color:#aaa;font-size:0.75rem">+ empty</span>
        : <span style={`font-size:0.75rem;display:flex;align-items:center;gap:4px`}>
            <span style={`display:inline-block;width:8px;height:8px;border-radius:2px;background:${
              c.content_type === "camera" ? "#2a7" : c.content_type === "web" ? "#27c" : c.content_type === "html" ? "#c72" : "#888"
            }`} />
            {label}
          </span>}

      {/* + buttons (4 sides) — htmx posts to add endpoint, swaps grid */}
      {(["top", "right", "bottom", "left"] as const).map((dir) => {
        const directionParam = dir === "top" ? "above" : dir;
        return (
          <div class={`layout-cell-side layout-cell-side-${dir}`} {...{ "onclick": "event.stopPropagation()" }}>
            <button type="button" class="layout-cell-side-trigger" title={`Actions ${dir}`}>+</button>
            <div class="layout-cell-side-menu">
              <button
                type="button"
                title={`Expand ${dir}`}
                hx-post={resizeUrl}
                hx-vals={JSON.stringify({ direction: directionParam })}
                hx-target="#layout-grid"
                hx-swap="innerHTML"
              >Expand</button>
              <button
                type="button"
                title={`Add cell ${dir}`}
                hx-post={addUrl}
                hx-vals={JSON.stringify({ after_cell_id: c.id, direction: directionParam })}
                hx-target="#layout-grid"
                hx-swap="innerHTML"
              >Add</button>
            </div>
          </div>
        );
      })}

      {/* delete button */}
      <button
        type="button"
        class="layout-cell-delete"
        title="Delete cell"
        hx-post={deleteUrl}
        hx-target="#layout-grid"
        hx-swap="innerHTML"
        hx-confirm="Delete this cell?"
        {...{ "onclick": "event.stopPropagation()" }}
      >×</button>
    </div>
  );
}

/**
 * Render the inner content of the `#layout-grid` container — either the empty
 * placeholder or the full builder grid with all cells. This is what htmx swaps
 * in via `hx-target="#layout-grid" hx-swap="innerHTML"` after add/delete/resize.
 */
export function renderGrid(
  layoutId: string,
  cells: LayoutCell[],
  entities: Entity[],
  cameras: Camera[],
  selectedCellId: string | null = null,
): string {
  if (cells.length === 0) {
    return (
      <div class="layout-empty">
        <button
          type="button"
          class="layout-empty-add"
          title="Add first cell"
          hx-post={`/admin/layouts/${String(layoutId)}/cells`}
          hx-vals={JSON.stringify({ row: 0, col: 0 })}
          hx-target="#layout-grid"
          hx-swap="innerHTML"
        >+</button>
      </div>
    );
  }

  // Compute grid dimensions.
  let gridCols = 1;
  let gridRows = 1;
  for (const c of cells) {
    const right = c.col + c.col_span;
    const bottom = c.row + c.row_span;
    if (right > gridCols) gridCols = right;
    if (bottom > gridRows) gridRows = bottom;
  }

  return (
    <>
      <style>{`
        .bf-resize-handle { position:absolute; z-index:10; }
        .bf-resize-right { right:0; top:0; width:6px; height:100%; cursor:col-resize; }
        .bf-resize-bottom { left:0; bottom:0; width:100%; height:6px; cursor:row-resize; }
        .bf-resize-corner { right:0; bottom:0; width:12px; height:12px; cursor:nwse-resize; }
        .bf-resize-handle:hover { background:rgba(30,64,175,0.3); }
        .layout-cell.bf-selected { outline:2px solid #1e40af; outline-offset:-2px; }
        .layout-cell.bf-dragging { opacity:0.5; }
        .layout-cell { position:relative; }
      `}</style>
      <div
        class="layout-builder"
        data-layout-editor={String(layoutId)}
        style={`grid-template-columns:repeat(${String(gridCols)}, minmax(0, 1fr)); grid-template-rows:repeat(${String(gridRows)}, minmax(80px, 1fr))`}
      >
        {cells.map((c) => renderCell(layoutId, c, entities, cameras, selectedCellId === c.id))}
      </div>
      <script src="/static/layout-editor.js" />
    </>
  );
}

export function LayoutEditPage(props: LayoutEditPageProps) {
  const l = props.layout;
  const cells = props.cells;
  const inputOptions = l.input_options_json ?? {};

  // Compute grid dimensions from cells (for summary text).
  let gridCols = 1;
  let gridRows = 1;
  for (const c of cells) {
    const right = c.col + c.col_span;
    const bottom = c.row + c.row_span;
    if (right > gridCols) gridCols = right;
    if (bottom > gridRows) gridRows = bottom;
  }

  return (
    <Layout
      title={`Layout: ${l.name}`}
      user={props.user}
      activeNav="layouts"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <style>{LAYOUT_BUILDER_CSS}</style>
      <div>
        {/* Settings */}
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Settings</h2>
          <form method="post" action={`/admin/layouts/${l.id}`}>
            <div class="form-group">
              <label for="name">Name</label>
              <input id="name" name="name" type="text" class="form-input" value={l.name} required maxlength="128" />
            </div>
            <div class="form-group">
              <label for="description">Description</label>
              <input id="description" name="description" type="text" class="form-input" value={l.description ?? ""} />
            </div>
            <div class="form-group">
              <label for="priority">Priority</label>
              <select id="priority" name="priority" class="form-input">
                <option value="normal" selected={l.priority === "normal"}>Normal</option>
                <option value="hot" selected={l.priority === "hot"}>Hot</option>
                <option value="cold" selected={l.priority === "cold"}>Cold</option>
              </select>
            </div>
            <div class="form-group">
              <label for="cooling_timeout_seconds">Cooling Timeout (seconds)</label>
              <input id="cooling_timeout_seconds" name="cooling_timeout_seconds" type="number" class="form-input" value={l.cooling_timeout_seconds != null ? String(l.cooling_timeout_seconds) : ""} min="0" placeholder="None" />
              <div class="form-hint">How long streams stay warm after leaving this layout. Leave blank for no timeout.</div>
            </div>
            <div class="form-group">
              <label for="idle_timeout_seconds">Idle Timeout Override (seconds)</label>
              <input id="idle_timeout_seconds" name="idle_timeout_seconds" type="number" class="form-input" value={l.idle_timeout_seconds != null ? String(l.idle_timeout_seconds) : ""} min="0" placeholder="Use display default" />
              <div class="form-hint">Leave blank to use the display idle timeout. Set 0 to disable idle revert for this layout.</div>
            </div>
            <div class="form-group">
              <label>
                <input type="checkbox" name="resets_idle_timer" value="1" checked={l.resets_idle_timer} />
                {" "}Resets idle timer
              </label>
            </div>
            <div class="card" style="box-shadow:none; border:1px solid #eee; margin:1rem 0; padding:1rem">
              <h3 style="margin:0 0 0.75rem; font-size:0.95rem">ioBOX Input</h3>
              <label style="display:block; margin-bottom:0.5rem"><input type="checkbox" name="keyboard_enabled" value="1" checked={inputOptions["keyboard_enabled"] === true} /> Accept keyboard events</label>
              <label style="display:block; margin-bottom:0.5rem"><input type="checkbox" name="mouse_enabled" value="1" checked={inputOptions["mouse_enabled"] === true} /> Accept mouse events</label>
              <label style="display:block; margin-bottom:0.5rem"><input type="checkbox" name="joystick_enabled" value="1" checked={inputOptions["joystick_enabled"] === true} /> Accept joystick/PTZ events</label>
              <label style="display:block; margin-bottom:0.5rem"><input type="checkbox" name="selection_enabled" value="1" checked={inputOptions["selection_enabled"] === true} /> Enable cell selection</label>
              <label style="display:block"><input type="checkbox" name="selection_border_enabled" value="1" checked={inputOptions["selection_border_enabled"] === true} /> Show selected-cell border</label>
            </div>
            <button type="submit" class="btn btn-primary">Save</button>
            <a href="/admin/layouts" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
          </form>
          <form method="post" action={`/admin/layouts/${l.id}/clone`} style="display:inline-block; margin-top:0.5rem">
            <button type="submit" class="btn btn-ghost">Clone Layout</button>
          </form>
          <div style="margin-top:1rem; color:#666; font-size:0.85rem">
            <div>Grid: {String(gridCols)}x{String(gridRows)}, {String(cells.length)} cell{cells.length !== 1 ? "s" : ""}</div>
            <div>
              {props.displays.length === 0
                ? <span>Attached to no displays — attach from a display's edit page.</span>
                : (
                  <span>
                    Attached to:{" "}
                    {props.displays.map((d, i) => (
                      <span>
                        {i > 0 ? ", " : ""}
                        <a href={`/admin/displays/${d.id}`}>{d.name}</a>
                      </span>
                    ))}
                  </span>
                )}
            </div>
          </div>
        </div>

        {/* Visual builder */}
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Layout Builder</h2>
          <p style="color:#666; font-size:0.85rem; margin-bottom:1rem">
            Hover a side <strong>+</strong> to add a neighbour or expand the cell.
            Expanding pushes cells in that direction out of the way. Click a cell
            to edit it in the sidebar.
          </p>
          <div class="layout-quick-actions">
            {LAYOUT_QUICK_PRESETS.map((preset) => (
              <form
                hx-post={`/admin/layouts/${l.id}/quick-layout`}
                hx-target="#layout-grid"
                hx-swap="innerHTML"
                hx-confirm="Apply this quick layout? This replaces all blocks in this layout."
              >
                <input type="hidden" name="preset" value={preset.id} />
                <button type="submit" class="btn btn-sm btn-ghost">{preset.label}</button>
              </form>
            ))}
            {props.devices.length > 0 && (
              <form
                hx-post={`/admin/layouts/${l.id}/device`}
                hx-target="#layout-grid"
                hx-swap="innerHTML"
                hx-confirm="Fill this layout from the device? This replaces all blocks in this layout."
              >
                <select name="device_id" class="form-input" style="min-width:180px">
                  {props.devices.map((device) => <option value={device.id}>{device.name}</option>)}
                </select>
                <button type="submit" class="btn btn-sm btn-primary">Fill from device</button>
              </form>
            )}
          </div>
          <div class="layout-editor-shell">
            <div id="layout-grid">
              {renderGrid(l.id, cells, props.entities, props.cameras)}
            </div>
            {renderCellSidebar(l.id, null, cells, props.entities, props.cameras)}
          </div>
        </div>

        <form method="post" action={`/admin/layouts/${l.id}/delete`} style="margin-top:1rem">
          <button type="submit" class="btn btn-danger" {...{"onclick": "return confirm('Delete this layout and all its cells?')"}}>Delete Layout</button>
        </form>
      </div>
    </Layout>
  );
}

// ---- Display Edit -----------------------------------------------------------

interface DisplayEditPageProps {
  user: string;
  display: Display;
  /** Layouts currently attached to this display. */
  attachedLayouts: LayoutType[];
  /** All other layouts that could be attached. */
  availableLayouts: LayoutType[];
  kioskName?: string | null;
  kiosk?: Pick<Kiosk, "capabilities"> | null;
  hasDisconnectedSimpleVmsDefault?: boolean;
  error?: string;
  success?: string;
}

/**
 * Render the attached + available layouts region for a display. Returned
 * standalone so htmx attach/detach can swap just this fragment via
 * hx-target="#display-layouts-<id>" hx-swap="innerHTML".
 *
 * Both lists render as flat tables with the same columns. Available rows
 * leave Priority + Default blank and show an Attach button. The
 * default-layout `<select>` outside this fragment is kept in sync via an
 * htmx out-of-band swap appended by the route handler — see
 * `renderDefaultLayoutSelect`.
 */
export function renderDisplayLayouts(
  displayId: string,
  defaultLayoutId: string | null,
  attached: LayoutType[],
  available: LayoutType[],
): string {
  const target = `#display-layouts-${String(displayId)}`;
  return (
    <div>
      <h3 style="margin:0 0 0.5rem; font-size:0.95rem">Attached</h3>
      {attached.length === 0 ? (
        <p style="color:#999; margin-bottom:1rem; font-size:0.85rem">No layouts attached yet.</p>
      ) : (
        <div class="table-wrap" style="margin-bottom:1.5rem">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Priority</th>
                <th>Default</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {attached.map((l) => (
                <tr>
                  <td><a href={`/admin/layouts/${String(l.id)}`}><strong>{l.name}</strong></a></td>
                  <td><span class={`badge ${l.priority === "hot" ? "badge-red" : l.priority === "cold" ? "badge-blue" : "badge-gray"}`}>{l.priority}</span></td>
                  <td>{defaultLayoutId === l.id ? <span class="badge badge-green">Yes</span> : ""}</td>
                  <td>
                    <button
                      type="button"
                      class="btn btn-sm"
                      style="margin-right:0.25rem"
                      {...{
                        "hx-post": `/admin/displays/${String(displayId)}/layout/${String(l.id)}`,
                        "hx-swap": "none",
                      }}
                    >Show</button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      disabled={!!l.simple_vms_source_id}
                      title={l.simple_vms_source_id ? "Managed by the SimpleVMS connection" : "Detach layout"}
                      {...{
                        "hx-post": `/admin/displays/${String(displayId)}/layouts/${String(l.id)}/remove`,
                        "hx-target": target,
                        "hx-swap": "innerHTML",
                        "hx-confirm": "Detach this layout from the display?",
                      }}
                    >Detach</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 style="margin:0 0 0.5rem; font-size:0.95rem">Available</h3>
      {available.length === 0 ? (
        <p style="color:#999; font-size:0.85rem; margin:0">
          {attached.length === 0
            ? <span>No layouts exist yet. <a href="/admin/layouts/new">Create one</a>.</span>
            : "All existing layouts are already attached."}
        </p>
      ) : (
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Priority</th>
                <th>Default</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {available.map((l) => (
                <tr>
                  <td><a href={`/admin/layouts/${String(l.id)}`}><strong>{l.name}</strong></a></td>
                  <td></td>
                  <td></td>
                  <td>
                    <button
                      type="button"
                      class="btn btn-sm btn-success"
                      {...{
                        "hx-post": `/admin/displays/${String(displayId)}/layouts`,
                        "hx-vals": `{"layout_id": "${String(l.id)}"}`,
                        "hx-target": target,
                        "hx-swap": "innerHTML",
                      }}
                    >Attach</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Render the "Default Layout" select for a display. Wrapped in an out-of-band
 * htmx swap so attach/detach responses can refresh it without the rest of the
 * page. The id matches the in-page select so swap-by-id works.
 */
export function renderDefaultLayoutSelect(
  defaultLayoutId: string | null,
  attached: LayoutType[],
  oob: boolean = false,
): string {
  const oobAttr = oob ? { "hx-swap-oob": "outerHTML" } : {};
  return (
    <select id="default_layout_id" name="default_layout_id" class="form-input" {...oobAttr}>
      <option value="">-- None --</option>
      {attached.map((l) => (
        <option value={String(l.id)} selected={defaultLayoutId === l.id}>
          {l.name}
        </option>
      ))}
    </select>
  );
}

export function DisplayEditPage(props: DisplayEditPageProps) {
  const d = props.display;
  return (
    <Layout
      title={`Display: ${d.name}`}
      user={props.user}
      activeNav="displays"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <div style="max-width:600px">
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Display Info</h2>
          <div style="color:#666; font-size:0.85rem; margin-bottom:1rem">
            <div>Index: {String(d.index)}</div>
            <div>Connection {displayAvailabilityBadge(d)}</div>
            <div>Resolution: {String(d.width_px)}x{String(d.height_px)} <span style="color:#999">(reported by kiosk)</span></div>
            <div>Power: {powerBadge(d.actual_power_state)} {d.actual_power_state_at ? <span style="color:#999">as of <LocalTime value={d.actual_power_state_at} /></span> : ""}</div>
            {d.kiosk_id && (
              <div>Kiosk: <a href={`/admin/kiosks/${d.kiosk_id}`}>{props.kioskName ?? `#${String(d.kiosk_id)}`}</a></div>
            )}
            {(() => {
              const active = props.attachedLayouts.find((l) => l.id === d.active_layout_id);
              return (
                <div>
                  Active layout: {active
                    ? <strong>{active.name}</strong>
                    : <span style="color:#999">(unknown — kiosk hasn't reported)</span>}
                </div>
              );
            })()}
          </div>
          {props.attachedLayouts.length > 0 && d.kiosk_id && d.is_enabled ? (
            <div style="margin-bottom:1rem; padding:0.75rem; background:#f9fafb; border-radius:4px">
              <div style="font-size:0.85rem; font-weight:600; margin-bottom:0.5rem">Switch Layout Now</div>
              <form
                method="post"
                action={`/admin/displays/${d.id}/layout`}
                style="display:flex; gap:0.5rem; align-items:center"
                {...{
                  "hx-post": `/admin/displays/${d.id}/layout`,
                  "hx-swap": "none",
                }}
              >
                <select name="layout_id" class="form-input" style="flex:1">
                  {props.attachedLayouts.map((l) => (
                    <option
                      value={String(l.id)}
                      selected={l.id === d.active_layout_id}
                    >{l.name}{l.id === d.active_layout_id ? " (active)" : ""}</option>
                  ))}
                </select>
                <button
                  type="submit"
                  class="btn btn-sm"
                >Switch</button>
              </form>
            </div>
          ) : null}

          {d.kiosk_id && (!isAndroidViewer(props.kiosk) || supportsAndroidStandby(props.kiosk)) ? (
            <div style="margin-bottom:1rem; display:flex; gap:0.5rem; flex-wrap:wrap">
              <button
                type="button"
                class="btn btn-sm"
                {...{
                  "hx-post": `/admin/displays/${d.id}/power/wake`,
                  "hx-swap": "none",
                }}
              >Wake Display</button>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                {...{
                  "hx-post": `/admin/displays/${d.id}/power/standby`,
                  "hx-swap": "none",
                }}
              >Standby Display</button>
            </div>
          ) : null}

          <form method="post" action={`/admin/displays/${d.id}`}>
            <div class="form-group">
              <label for="name">Name</label>
              <input id="name" name="name" type="text" class="form-input" value={d.name} required />
            </div>

            <div class="form-group">
              <label style="display:flex; align-items:center; gap:0.5rem; cursor:pointer">
                <input
                  type="checkbox"
                  name="is_enabled"
                  value="on"
                  checked={d.is_enabled}
                />
                <span>Enabled</span>
              </label>
              <div class="form-hint">
                When disabled, the kiosk will not open a window on this display. Display stays in the list so you can re-enable it later.
              </div>
            </div>

            <div class="form-group">
              <label for="default_layout_id">Default Layout</label>
              {renderDefaultLayoutSelect(d.default_layout_id, props.attachedLayouts)}
              <div class="form-hint">
                Layout shown on idle revert. Only layouts attached below are eligible.
              </div>
            </div>

            <div class="form-group">
              <label for="idle_timeout_seconds">Idle Timeout (seconds)</label>
              <input id="idle_timeout_seconds" name="idle_timeout_seconds" type="number" class="form-input" value={String(d.idle_timeout_seconds)} min="0" />
              <div class="form-hint">Revert to default layout after this many seconds of inactivity. 0 to disable.</div>
            </div>

            <div class="form-group">
              <label for="sleep_timeout_seconds">Sleep Timeout (seconds)</label>
              <input id="sleep_timeout_seconds" name="sleep_timeout_seconds" type="number" class="form-input" value={String(d.sleep_timeout_seconds)} min="0" />
              <div class="form-hint">Send display standby after this many seconds of inactivity. 0 to disable.</div>
            </div>

            <button type="submit" class="btn btn-primary">Save</button>
            <a href="/admin/displays" class="btn btn-ghost" style="margin-left:0.5rem">Back</a>
          </form>
          {props.hasDisconnectedSimpleVmsDefault ? <form method="post" action={`/admin/displays/${d.id}/clear-default`} style="margin-top:1rem">
            <p>A disconnected SimpleVMS layout will return as the default when its recorder reconnects.</p>
            <button type="submit" class="btn btn-ghost">Keep no default</button>
          </form> : null}
        </div>

        {/* Layout attachments */}
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Available Layouts</h2>
          <p style="color:#666; font-size:0.85rem; margin-bottom:1rem">
            Pick which layouts this display can show. The kiosk receives only
            attached layouts in its bundle.
          </p>

          <div id={`display-layouts-${String(d.id)}`}>
            {renderDisplayLayouts(
              d.id,
              d.default_layout_id ?? null,
              props.attachedLayouts,
              props.availableLayouts,
            )}
          </div>
        </div>
      </div>
    </Layout>
  );
}

// ---- Displays List (with clickable links) -----------------------------------

interface DisplaysPageProps {
  user: string;
  displays: Array<{ display: Display; kiosk: Pick<Kiosk, "id" | "name"> | null }>;
}

export function DisplaysPage(props: DisplaysPageProps) {
  return (
    <Layout title="Displays" user={props.user} activeNav="displays">
      <p style="color:#666; margin-bottom:1.25rem">Physical HDMI displays. Created automatically when kiosks are paired.</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Kiosk</th>
              <th>Name</th>
              <th>Details</th>
              <th>Power</th>
            </tr>
          </thead>
          <tbody>
            {props.displays.length === 0 ? (
              <tr><td colspan="4" style="text-align:center; color:#999; padding:2rem">None configured yet</td></tr>
            ) : (
              props.displays.map(({ display: d, kiosk }) => (
                <tr>
                  <td>
                    {kiosk
                      ? <a href={`/admin/kiosks/${kiosk.id}`}>{kiosk.name}</a>
                      : <span style="color:#999">Unassigned</span>}
                  </td>
                  <td>
                    <a href={`/admin/displays/${d.id}`}><strong>{displayNameWithoutKioskPrefix(d.name, kiosk?.name ?? null)}</strong></a>
                    {!d.is_enabled && (
                      <span style="margin-left:0.5rem; padding:0.1rem 0.4rem; font-size:0.7rem; background:#fee; color:#a00; border-radius:3px">disabled</span>
                    )}
                  </td>
                  <td style="color:#666">{String(d.width_px)}x{String(d.height_px)} — index {String(d.index)}</td>
                  <td>{powerBadge(d.actual_power_state)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Helpers ----------------------------------------------------------------

function displayNameWithoutKioskPrefix(displayName: string, kioskName: string | null): string {
  if (!kioskName) return displayName;
  const prefix = `${kioskName}: `;
  return displayName.startsWith(prefix) ? displayName.slice(prefix.length) : displayName;
}

function parseRtspUrl(url: string): { host: string; port: string; path: string; username: string; password: string } {
  const m = url.match(/^rtsp:\/\/(?:([^:@]+)(?::([^@]*))?@)?([^:/]+)(?::(\d+))?(\/.*)?$/);
  if (!m) return { host: "", port: "554", path: "", username: "", password: "" };
  return {
    username: decodeURIComponent(m[1] ?? ""),
    password: decodeURIComponent(m[2] ?? ""),
    host: m[3] ?? "",
    port: m[4] ?? "554",
    path: m[5] ?? "",
  };
}

function maskRtspPassword(uri: string): string {
  return uri.replace(/(rtsp:\/\/[^:]+:)([^@]+)(@)/, "$1**********$3");
}

// ---- System Health ----------------------------------------------------------

interface SystemHealthRow {
  kiosk: Kiosk;
  online: boolean;
  bundleMismatch: boolean;
  expectedBundleVersion: string | null;
  displays: Display[];
}

interface SystemHealthPageProps {
  user: string;
  rows: SystemHealthRow[];
}

function tempBadge(temp: number | null) {
  if (temp == null) return <span class="badge badge-gray">—</span>;
  const txt = `${temp.toFixed(1)}°C`;
  if (temp >= 80) return <span class="badge badge-red">{txt}</span>;
  if (temp >= 70) return <span class="badge" style="background-color:#fef3c7; color:#92400e">{txt}</span>;
  return <span class="badge badge-green">{txt}</span>;
}

function percentText(value: number | null): string {
  return value == null ? "—" : `${value.toFixed(1)}%`;
}

function mbPair(used: number | null, total: number | null): string {
  if (used == null || total == null) return "—";
  return `${String(used)} / ${String(total)} MB`;
}

function powerBadge(state: Display["actual_power_state"]) {
  if (state === "awake") return <span class="badge badge-green">awake</span>;
  if (state === "standby") return <span class="badge badge-blue">standby</span>;
  return <span class="badge badge-gray">unknown</span>;
}

// ---- Node-RED Embed ---------------------------------------------------

export function NoderedEmbedPage(props: { user: string }) {
  return (
    <Layout title="Node-RED" user={props.user} activeNav="nodered">
      <div style="position:fixed; top:48px; left:220px; right:0; bottom:0; background:#fff">
        <iframe
          src="/nrdp/"
          style="width:100%; height:100%; border:none; display:block"
          {...{ "sandbox": "allow-same-origin allow-scripts allow-forms allow-popups allow-downloads" }}
        />
      </div>
    </Layout>
  );
}

export function SystemHealthPage(props: SystemHealthPageProps) {
  const total = props.rows.length;
  const online = props.rows.filter((r) => r.online).length;
  const hot = props.rows.filter((r) => r.kiosk.cpu_temp_c != null && r.kiosk.cpu_temp_c >= 70).length;
  const mismatched = props.rows.filter((r) => r.bundleMismatch).length;
  return (
    <Layout title="System Health" user={props.user} activeNav="health">
      <meta http-equiv="refresh" content="30" />
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">Kiosks</div>
          <div class="stat-value">{String(total)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Online</div>
          <div class="stat-value" style={online === total ? "color:#065f46" : "color:#92400e"}>{String(online)}/{String(total)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Hot (≥70°C)</div>
          <div class="stat-value" style={hot > 0 ? "color:#b91c1c" : "color:#065f46"}>{String(hot)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Bundle Mismatch</div>
          <div class="stat-value" style={mismatched > 0 ? "color:#b91c1c" : "color:#065f46"}>{String(mismatched)}</div>
        </div>
      </div>
      <p style="color:#666; margin-bottom:1rem; font-size:0.85rem">
        Auto-refresh every 30 seconds. Online = last seen within 5 minutes.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Kiosk</th>
              <th>Status</th>
              <th>Last Seen</th>
              <th>CPU Temp</th>
              <th>CPU Load</th>
              <th>RAM</th>
              <th>Disk</th>
              <th>Fan</th>
              <th>Bundle</th>
              <th>Displays</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.length === 0 ? (
              <tr><td colspan="10" style="text-align:center; color:#999; padding:2rem">No kiosks paired</td></tr>
            ) : (
              props.rows.map((row) => {
                const k = row.kiosk;
                return (
                  <tr>
                    <td><a href={`/admin/kiosks/${k.id}`}><strong>{k.name}</strong></a></td>
                    <td>
                      {row.online
                        ? <span class="badge badge-green">Online</span>
                        : <span class="badge badge-red">Offline</span>}
                    </td>
                    <td style="font-size:0.85rem; white-space:nowrap">{k.last_seen_at ? <LocalTime value={k.last_seen_at} /> : "Never"}</td>
                    <td>{tempBadge(k.cpu_temp_c)}</td>
                    <td style="font-size:0.85rem">{percentText(k.cpu_load_percent)}</td>
                    <td style="font-size:0.85rem">{mbPair(k.memory_used_mb, k.memory_total_mb)}</td>
                    <td style="font-size:0.85rem">
                      {k.disk_free_mb != null && k.disk_total_mb != null
                        ? `${String(k.disk_free_mb)} MB free / ${String(k.disk_total_mb)} MB`
                        : "—"}
                      {k.disk_used_percent != null ? <span style="color:#999"> ({k.disk_used_percent.toFixed(1)}%)</span> : ""}
                    </td>
                    <td style="font-size:0.85rem">
                      {String(k.fan_rpm ?? 0)} RPM
                      <span style="color:#999"> ({String(k.fan_pwm ?? 0)}/255)</span>
                    </td>
                    <td style="font-size:0.85rem">
                      {row.bundleMismatch ? (
                        <span class="badge badge-red" title={`expected ${row.expectedBundleVersion ?? "?"}, have ${k.last_bundle_version ?? "none"}`}>mismatch</span>
                      ) : k.last_bundle_version ? (
                        <span class="badge badge-green">{k.last_bundle_version.slice(0, 8)}</span>
                      ) : (
                        <span class="badge badge-gray">—</span>
                      )}
                    </td>
                    <td style="font-size:0.85rem">
                      {row.displays.length === 0 ? (
                        <span style="color:#999">none</span>
                      ) : (
                        row.displays.map((d) => (
                          <div>{d.name}: {String(d.width_px)}×{String(d.height_px)}</div>
                        ))
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Firmware ---------------------------------------------------------------

interface FirmwarePageProps {
  user: string;
  releases: FirmwareRelease[];
  publicKeyPem: string;
}

export function FirmwarePage(props: FirmwarePageProps) {
  return (
    <Layout title="App" user={props.user} activeNav="firmware">
      <p style="color:#666; margin-bottom:1rem">
        Kiosk app releases must be signed by the vendor release key before upload.
        <a href="/admin/firmware/rollouts" style="margin-left:0.5rem">Rollouts →</a>
      </p>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="margin:0 0 1rem; font-size:1.1rem">Upload release</h2>
        <form
          method="post"
          action="/admin/firmware/upload"
          enctype="multipart/form-data"
          style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem"
        >
          <div class="form-group" style="grid-column:1/-1">
            <label for="artifact">Binary</label>
            <input id="artifact" name="artifact" type="file" required class="form-input" />
            <div class="form-hint">Stripped release binary, no archive wrapper.</div>
          </div>
          <div class="form-group" style="grid-column:1/-1">
            <label for="signature">Vendor signature</label>
            <input id="signature" name="signature" type="file" required class="form-input" />
            <div class="form-hint">Base64url Ed25519 signature produced by the release workflow.</div>
          </div>
          <div class="form-group">
            <label for="version">Version</label>
            <input id="version" name="version" type="text" required class="form-input" placeholder="0.4.2" />
          </div>
          <div class="form-group">
            <label for="channel">Channel</label>
            <select id="channel" name="channel" class="form-input">
              <option value="stable">stable</option>
              <option value="beta">beta</option>
              <option value="dev">dev</option>
            </select>
          </div>
          <div class="form-group" style="grid-column:1/-1">
            <label for="target">Target</label>
            <select id="target" name="target" class="form-input">
              <option value="betterframe-rpi5-aarch64">Raspberry Pi 5</option>
              <option value="betterframe-pc-x86_64">PC x86_64</option>
              <option value="windows-x64">Windows x64</option>
            </select>
          </div>
          <div class="form-group" style="grid-column:1/-1">
            <label for="release_notes">Release notes</label>
            <textarea id="release_notes" name="release_notes" class="form-input" rows="3" />
          </div>
          <button type="submit" class="btn btn-primary" style="grid-column:1/-1">Verify + upload</button>
        </form>
      </div>

      <div class="table-wrap" style="margin-bottom:1.5rem">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>Channel</th>
              <th>Target</th>
              <th>Size</th>
              <th>SHA256</th>
              <th>Uploaded</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {props.releases.length === 0 ? (
              <tr><td colspan="7" style="text-align:center; color:#999; padding:2rem">No app releases yet.</td></tr>
            ) : (
              props.releases.map((r) => (
                <tr style={r.yanked_at ? "opacity:0.4" : ""}>
                  <td><strong>{r.version}</strong></td>
                  <td><span class={`badge ${r.channel === "stable" ? "badge-green" : r.channel === "beta" ? "badge-yellow" : "badge-gray"}`}>{r.channel}</span></td>
                  <td style="font-size:0.85rem">
                    <div>{firmwareTargetLabel(r.arch)}</div>
                    <code style="font-size:0.75rem">{normalizeFirmwareTarget(r.arch)}</code>
                  </td>
                  <td style="font-size:0.85rem">{Math.round(r.size_bytes / 1024)} KiB</td>
                  <td style="font-family:monospace; font-size:0.75rem">{r.sha256.slice(0, 12)}…</td>
                  <td style="font-size:0.85rem; white-space:nowrap"><LocalTime value={r.uploaded_at} /></td>
                  <td>
                    {r.yanked_at ? (
                      <span style="color:#999; font-size:0.8rem">yanked</span>
                    ) : (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        {...{
                          "hx-post": `/admin/firmware/${r.id}/yank`,
                          "hx-confirm": "Yank this release? Devices already running it stay, but no new devices will pick it up.",
                          "hx-swap": "none",
                          "hx-on::after-request": "location.reload()",
                        }}
                      >Yank</button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <details class="card" style="font-size:0.85rem">
        <summary style="cursor:pointer; font-weight:600">Signing public key</summary>
        <p style="color:#666; margin:0.5rem 0">
          Vendor Ed25519 key embedded in release builds. The server can verify releases but cannot sign them.
        </p>
        <pre style="background:#fafafa; padding:0.75rem; overflow:auto; font-size:0.75rem">{props.publicKeyPem || "Not configured (BF_CLIENT_FIRMWARE_PUBLIC_KEY)"}</pre>
      </details>
    </Layout>
  );
}

interface KioskFirmwarePanelProps {
  kiosk: Kiosk;
  releases: FirmwareRelease[];
}

export function KioskFirmwarePanel(props: KioskFirmwarePanelProps) {
  const k = props.kiosk;
  const updatable = !k.managed_image && parseKioskLogging(k.logging_json).appOtaEnabled;
  const current = k.kiosk_app_version ?? "unknown";
  const target = normalizeFirmwareTarget(k.firmware_target);
  const matchingReleases = target
    ? props.releases.filter((r) => !r.yanked_at && normalizeFirmwareTarget(r.arch) === target)
    : [];
  return (
    <div id={`kiosk-firmware-${String(k.id)}`} class="card" style="margin-bottom:1.5rem">
      <h3 style="margin:0 0 0.75rem; font-size:1rem">App</h3>
      <div style="font-size:0.85rem; color:#666; margin-bottom:0.75rem">
        <div>Running: <code>{current}</code></div>
        <div>
          Target: {target ? <><strong>{firmwareTargetLabel(target)}</strong> <code>{target}</code></> : "unknown, waiting for kiosk check-in"}
        </div>
        {k.firmware_last_attempt_version && (
          <div>
            Last attempt: <code>{k.firmware_last_attempt_version}</code>
            {k.firmware_last_attempt_at && <span> at <LocalTime value={k.firmware_last_attempt_at} /></span>}
            {k.firmware_last_error && <span style="color:#a00"> — {k.firmware_last_error}</span>}
          </div>
        )}
      </div>
      {!updatable ? (
        <div class="form-hint">App updates are delivered with this kiosk's OS image.{k.managed_image ? <> Channel: <strong>{effectiveFirmwareChannel(k)}</strong> (linked to OS).</> : ""}</div>
      ) : <form
        {...{
          "hx-post": `/admin/kiosks/${String(k.id)}/firmware`,
          "hx-target": `#kiosk-firmware-${String(k.id)}`,
          "hx-swap": "outerHTML",
        }}
        style="display:grid; grid-template-columns:1fr 1fr; gap:0.5rem; align-items:end"
      >
        <div class="form-group">
          <label for={`channel-${String(k.id)}`}>Channel</label>
          <select id={`channel-${String(k.id)}`} name="channel" class="form-input">
            {(["stable", "beta", "dev"] as const).map((c) => (
              <option value={c} selected={k.firmware_channel === c}>{c}</option>
            ))}
          </select>
        </div>
        <div class="form-group">
          <label for={`target-${String(k.id)}`}>Pin to version</label>
          <select id={`target-${String(k.id)}`} name="target_version" class="form-input">
            <option value="">-- follow channel --</option>
            {matchingReleases.map((r) => (
              <option value={r.version} selected={k.firmware_target_version === r.version}>
                {r.version} ({r.channel})
              </option>
            ))}
          </select>
          {!target && <div class="form-hint">Kiosk must check in before a version can be pinned.</div>}
          {target && matchingReleases.length === 0 && <div class="form-hint">No releases for {firmwareTargetLabel(target)}.</div>}
        </div>
        <div style="grid-column:1/-1; display:flex; gap:0.5rem">
          <button type="submit" class="btn btn-primary">Save</button>
          <button
            type="button"
            class="btn"
            {...{
              "hx-post": `/admin/kiosks/${String(k.id)}/firmware/push`,
              "hx-swap": "none",
            }}
          >Push update now</button>
        </div>
      </form>}
    </div>
  );
}

// ---- Kiosk local-server panel (LAN GET API + admin proxy) ------------------

interface KioskLocalPanelProps {
  kiosk: Kiosk;
  layouts?: Array<{ name: string; local_short_key?: string }>;
  cameras?: Array<{ name: string; local_short_key?: string }>;
}

interface ReportedNetworkInterface {
  name: string;
  mac?: string | null;
  operstate?: string | null;
  ips: string[];
}

function parseReportedNetworkInterfaces(raw: string | null): ReportedNetworkInterface[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => ({
      name: typeof item?.name === "string" ? item.name : "unknown",
      mac: typeof item?.mac === "string" ? item.mac : null,
      operstate: typeof item?.operstate === "string" ? item.operstate : null,
      ips: Array.isArray(item?.ips) ? item.ips.filter((ip: unknown) => typeof ip === "string") : [],
    })).filter((item) => item.ips.length > 0);
  } catch {
    return [];
  }
}

function ipWithoutCidr(ip: string): string {
  return ip.includes("/") ? ip.slice(0, ip.indexOf("/")) : ip;
}

function isUsableLanIp(ip: string): boolean {
  const bare = ipWithoutCidr(ip);
  return bare !== "::1" && !bare.startsWith("127.") && !bare.startsWith("169.254.");
}

function localShortLink(url: string) {
  return <div style="margin:0.25rem 0 0.75rem">
    <code style="display:block; user-select:all; word-break:break-all">{url}</code>
    <span style={url.length > 127 ? "color:#b91c1c" : "color:#666"}>
      {url.length} / 127 characters{url.length > 127 ? " — exceeds the endpoint field limit" : ""}
    </span>
  </div>;
}

export function KioskLocalPanel(props: KioskLocalPanelProps) {
  const k = props.kiosk;
  if (!k.local_key || !k.local_port) return "";
  const reportedInterfaces = parseReportedNetworkInterfaces(k.network_interfaces_json);
  const reportedIps = reportedInterfaces.flatMap((iface) => iface.ips);
  const primaryReportedIp = reportedIps.find(isUsableLanIp);
  const hasConcreteIp = Boolean(primaryReportedIp || k.local_last_ip);
  const ip = primaryReportedIp ? ipWithoutCidr(primaryReportedIp) : (k.local_last_ip || "<kiosk-ip>");
  const base = `http://${ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip}:${String(k.local_port)}`;
  const layoutSample = `${base}/local/layout/<layout_id>?key=${k.local_key}`;
  const infoSample = `${base}/local/info?key=${k.local_key}`;
  const snapshotSample = `${base}/local/snapshot/<camera_id>?key=${k.local_key}`;
  const ptzStopSample = `${base}/local/onvif/<camera_id>/ptz/stop?key=${k.local_key}&profileToken=<profile_token>`;
  const ptzPresetSample = `${base}/local/onvif/<camera_id>/ptz/preset/<preset_token>?key=${k.local_key}&profileToken=<profile_token>`;
  const ptzMoveSample = `${base}/local/onvif/<camera_id>/ptz/move?key=${k.local_key}&profileToken=<profile_token>&dir=left&speed=0.5&timeoutMs=1000`;
  const proxy = `${base}/proxy/admin/...`;
  return (
    <div class="card" style="margin-bottom:1.5rem">
      <h3 style="margin:0 0 0.5rem; font-size:1rem">Local LAN endpoints</h3>
      <p style="font-size:0.8rem; color:#666; margin:0 0 0.75rem">
        Kiosk runs an HTTP listener on its own LAN address. Bookmark-friendly
        GET URLs trigger layout switches without needing an admin session.
      </p>
      <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap; margin-bottom:0.75rem">
        <strong style="font-size:0.8rem">Local key:</strong>
        <code style="font-size:0.78rem; word-break:break-all">{k.local_key}</code>
        <form method="post" action={`/admin/kiosks/${String(k.id)}/local-key/rotate`} style="margin:0">
          <button type="submit" class="btn btn-sm btn-ghost">Rotate key</button>
        </form>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.75rem">
        <strong>Layout shortlinks (GET)</strong>
        <p>Permanent six-character keys. Requires a kiosk app with shortlink support and a refreshed bundle.</p>
        {(props.layouts ?? []).filter((layout) => layout.local_short_key).map((layout) => (
          <div><strong>{layout.name}</strong>{localShortLink(`${base}/lsh/${layout.local_short_key}?key=${k.local_key}`)}</div>
        ))}
        {!(props.layouts ?? []).length ? <p>No layouts assigned to enabled displays.</p> : null}
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.75rem">
        <strong>PTZ shortlinks (GET)</strong>
        <p>Move uses speed 0.5 for one second. Preset examples use token 1; replace it with the camera's preset token. Optional profileToken, speed and timeoutMs parameters can increase URL length.</p>
        {(props.cameras ?? []).filter((camera) => camera.local_short_key).map((camera) => (
          <div>
            <strong>{camera.name} — Stop</strong>
            {localShortLink(`${base}/lsh/${camera.local_short_key}/s?key=${k.local_key}`)}
            <strong>Move left</strong>
            {localShortLink(`${base}/lsh/${camera.local_short_key}/m?key=${k.local_key}&dir=left`)}
            <strong>Preset token 1 (example)</strong>
            {localShortLink(`${base}/lsh/${camera.local_short_key}/p/1?key=${k.local_key}`)}
          </div>
        ))}
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>Local info (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{infoSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>Layout switch (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{layoutSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>Snapshot (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{snapshotSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>PTZ stop (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{ptzStopSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>PTZ preset goto (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{ptzPresetSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>PTZ move (GET):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap; word-break:break-all">{ptzMoveSample}</pre>
      </div>
      <div style="font-size:0.8rem; margin-bottom:0.5rem">
        <strong>Admin proxy (forwards your Bearer to server):</strong>
        <pre style="background:#fafafa; padding:0.5rem; margin:0.25rem 0; font-size:0.75rem; white-space:pre-wrap">{proxy}</pre>
      </div>
      {k.reported_hostname || reportedInterfaces.length > 0 ? (
        <div style="font-size:0.8rem; margin-bottom:0.5rem">
          {k.reported_hostname ? <div><strong>Reported hostname:</strong> <code>{k.reported_hostname}</code></div> : null}
          {reportedInterfaces.length > 0 ? (
            <div style="margin-top:0.35rem">
              <strong>Reported interfaces:</strong>
              <ul style="margin:0.25rem 0 0; padding-left:1.25rem">
                {reportedInterfaces.map((iface) => (
                  <li>
                    <code>{iface.name}</code>
                    {iface.operstate ? <> ({iface.operstate})</> : null}
                    {": "}
                    {iface.ips.map((ipAddr, idx) => (
                      <>
                        {idx > 0 ? ", " : ""}
                        <code>{ipAddr}</code>
                      </>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      {!hasConcreteIp ? (
        <div style="font-size:0.78rem; color:#a16207; margin-bottom:0.5rem">
          LAN IP has not been reported yet, so the examples above still contain a placeholder host.
        </div>
      ) : null}
      <div style="font-size:0.75rem; color:#999">
        Heartbeat source IP: <code>{k.local_last_ip ?? "--"}</code>.
      </div>
    </div>
  );
}

// ---- Firmware rollouts -----------------------------------------------------

interface FirmwareRolloutsPageProps {
  user: string;
  rollouts: FirmwareRollout[];
  releases: FirmwareRelease[];
  kiosks: Kiosk[];
}

export function FirmwareRolloutsPage(props: FirmwareRolloutsPageProps) {
  const releaseById = new Map(props.releases.map((r) => [r.id, r]));
  const kioskById = new Map(props.kiosks.map((k) => [k.id, k]));
  return (
    <Layout title="App rollouts" user={props.user} activeNav="kiosks">
      <p style="color:#666; margin-bottom:1rem">
        Push a specific release to a slice of the fleet. <code>percentage</code>
        buckets kiosks deterministically by id, so re-running a 50% rollout
        with the same targets touches the same half.
      </p>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="margin:0 0 1rem; font-size:1.1rem">New rollout</h2>
        <form method="post" action="/admin/firmware/rollouts/new"
              style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
          <div class="form-group">
            <label for="release_id">Release</label>
            <select id="release_id" name="release_id" class="form-input" required>
              <option value="">--</option>
              {props.releases.filter((r) => !r.yanked_at).map((r) => (
                <option value={r.id}>{r.version} · {r.channel} · {firmwareTargetLabel(r.arch)}</option>
              ))}
            </select>
          </div>
          <div class="form-group">
            <label for="percentage">Percentage</label>
            <input id="percentage" name="percentage" type="number" min="1" max="100" value="100" class="form-input" />
          </div>
          <div class="form-group" style="grid-column:1/-1">
            <label for="target_kiosk_ids">Targets (leave empty = all kiosks on release channel)</label>
            <select id="target_kiosk_ids" name="target_kiosk_ids" class="form-input" multiple size="6">
              {props.kiosks.map((k) => (
                <option value={String(k.id)} data-target={normalizeFirmwareTarget(k.firmware_target)}>
                  {k.name} ({firmwareTargetLabel(k.firmware_target)})
                </option>
              ))}
            </select>
            <div class="form-hint">Cmd/Ctrl-click to multi-select. Or post a comma-separated id list via API.</div>
          </div>
          <script>{`
            (function() {
              var releaseTargets = ${JSON.stringify(Object.fromEntries(props.releases.map((r) => [r.id, normalizeFirmwareTarget(r.arch)])))};
              var release = document.getElementById('release_id');
              var targets = document.getElementById('target_kiosk_ids');
              function syncTargets() {
                var target = releaseTargets[release.value] || '';
                Array.prototype.forEach.call(targets.options, function(k) {
                  var match = !target || k.getAttribute('data-target') === target;
                  k.disabled = !match;
                  if (!match) k.selected = false;
                  k.hidden = !match;
                });
              }
              if (release && targets) {
                release.addEventListener('change', syncTargets);
                syncTargets();
              }
            })();
          `}</script>
          <button type="submit" class="btn btn-primary" style="grid-column:1/-1">Create + activate</button>
        </form>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Release</th>
              <th>State</th>
              <th>%</th>
              <th>Targets</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {props.rollouts.length === 0 ? (
              <tr><td colspan="6" style="text-align:center; color:#999; padding:2rem">No rollouts yet.</td></tr>
            ) : (
              props.rollouts.map((r) => {
                const rel = releaseById.get(r.release_id);
                const targetCount = r.target_kiosk_ids.length;
                const targetSummary = targetCount === 0
                  ? "(all on channel)"
                  : r.target_kiosk_ids.slice(0, 3).map((id) => kioskById.get(id)?.name ?? `#${String(id)}`).join(", ")
                    + (targetCount > 3 ? ` +${String(targetCount - 3)} more` : "");
                return (
                  <tr>
                    <td><strong>{rel?.version ?? r.release_id}</strong>{rel && <span style="color:#999"> ({rel.channel}/{firmwareTargetLabel(rel.arch)})</span>}</td>
                    <td><span class={`badge ${r.state === "active" ? "badge-green" : r.state === "paused" ? "badge-yellow" : r.state === "complete" ? "badge-gray" : "badge-blue"}`}>{r.state}</span></td>
                    <td>{String(r.percentage)}%</td>
                    <td style="font-size:0.85rem">{targetSummary}</td>
                    <td style="font-size:0.85rem; white-space:nowrap"><LocalTime value={r.created_at} /></td>
                    <td>
                      <form method="post" action={`/admin/firmware/rollouts/${r.id}/state`} style="display:inline">
                        <input type="hidden" name="state" value={r.state === "paused" ? "active" : "paused"} />
                        <button type="submit" class="btn btn-sm" style="margin-right:0.25rem">
                          {r.state === "paused" ? "Resume" : "Pause"}
                        </button>
                      </form>
                      <form method="post" action={`/admin/firmware/rollouts/${r.id}/state`} style="display:inline">
                        <input type="hidden" name="state" value="complete" />
                        <button type="submit" class="btn btn-sm btn-danger">Complete</button>
                      </form>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Audit log -------------------------------------------------------------

interface AuditLogPageProps {
  user: string;
  entries: AuditEntry[];
  filterAction?: string;
  filterActorType?: string;
}

export function AuditLogPage(props: AuditLogPageProps) {
  return (
    <Layout title="Audit log" user={props.user} activeNav="audit">
      <p style="color:#666; margin-bottom:1rem">
        Append-only record of admin + kiosk + system actions. Most recent first.
      </p>
      <form method="get" action="/admin/audit" style="display:flex; gap:0.5rem; margin-bottom:1rem">
        <input type="text" name="action" placeholder="action prefix (e.g. firmware.)"
               value={props.filterAction ?? ""} class="form-input" />
        <select name="actor_type" class="form-input" style="max-width:200px">
          <option value="" selected={!props.filterActorType}>any actor</option>
          {(["user", "api_key", "kiosk", "system"] as const).map((t) => (
            <option value={t} selected={props.filterActorType === t}>{t}</option>
          ))}
        </select>
        <button type="submit" class="btn">Filter</button>
      </form>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th><th>Actor</th><th>Action</th><th>Resource</th><th>IP</th><th>Result</th><th>Metadata</th>
            </tr>
          </thead>
          <tbody>
            {props.entries.length === 0 ? (
              <tr><td colspan="7" style="text-align:center; color:#999; padding:2rem">No entries.</td></tr>
            ) : (
              props.entries.map((e) => (
                <tr>
                  <td style="font-size:0.8rem; white-space:nowrap"><LocalTime value={e.ts} format="event" /></td>
                  <td style="font-size:0.85rem">
                    <span class="badge badge-gray">{e.actor_type}</span>
                    {e.actor_label && <span style="margin-left:0.25rem">{e.actor_label}</span>}
                  </td>
                  <td style="font-family:monospace; font-size:0.8rem">{e.action}</td>
                  <td style="font-size:0.85rem">{e.resource_type ? `${e.resource_type}#${e.resource_id ?? ""}` : ""}</td>
                  <td style="font-size:0.8rem">{e.ip ?? ""}</td>
                  <td>
                    <span class={`badge ${e.result === "ok" ? "badge-green" : "badge-red"}`}>{e.result}</span>
                  </td>
                  <td style="font-size:0.75rem; font-family:monospace; max-width:300px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap" title={JSON.stringify(e.metadata)}>
                    {Object.keys(e.metadata).length === 0 ? "" : JSON.stringify(e.metadata)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

// ---- Backup / restore -------------------------------------------------------

interface BackupPageProps {
  user: string;
  error?: string;
  success?: string;
}

export function BackupPage(props: BackupPageProps) {
  return (
    <Layout title="Backup & restore" user={props.user} activeNav="backup"
      flash={
        props.error ? { type: "error", message: props.error }
        : props.success ? { type: "success", message: props.success }
        : undefined
      }
    >
      <p>
        Back up PostgreSQL, server keys, and Node-RED data together during a
        maintenance window. Use the stack backup command on the deployment host
        and follow the recovery guide supplied with this release.
      </p>
      <p>
        Older .bfbak files do not contain the PostgreSQL database and cannot be
        restored through this page. Restoring their keys alone would make the
        active database unreadable.
      </p>
    </Layout>
  );
}

// ---- OS updates -------------------------------------------------------------
//
// Mirrors the FirmwarePage / FirmwareRolloutsPage / KioskFirmwarePanel
// triplet but targeting RAUC OS bundles. CI publishes a release via
// /api/admin/os/import; the admin doesn't normally upload by hand — the
// page surfaces the table so an operator can yank a bad release and
// kick off a rollout to a slice of the fleet.

interface OsUpdatePageProps {
  user: string;
  releases: OsUpdateRelease[];
}

export function OsUpdatePage(props: OsUpdatePageProps) {
  return (
    <Layout title="OS Updates" user={props.user} activeNav="os-updates">
      <p style="color:#666; margin-bottom:1rem">
        Signed RAUC bundles. Kiosks running the BetterFrame A/B image poll
        for new bundles every 60s and atomic-swap into the inactive slot
        on match. Tryboot rolls back if the new slot fails to boot.
        <a href="/admin/os-updates/rollouts" style="margin-left:0.5rem">Rollouts →</a>
      </p>

      <div class="card" style="margin-bottom:1.5rem; background:#fafafa; font-size:0.85rem">
        <strong>How bundles get here:</strong> the CI build workflow signs the
        .raucb with the operator's signing cert, uploads it as a GitHub Release
        asset, then POSTs to <code>/api/admin/os/import</code> with the asset URL
        + sha256. Configure GitHub secrets <code>BF_RAUC_SIGNING_CERT</code>,
        <code>BF_RAUC_SIGNING_KEY</code>, <code>BF_AUTOIMPORT_URL</code>,
        <code>BF_AUTOIMPORT_API_KEY</code> to enable the pipeline. See
        <code>scripts/gen-rauc-signing-keys.sh</code>.
      </div>

      <div class="table-wrap" style="margin-bottom:1.5rem">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>Channel</th>
              <th>Compatibility</th>
              <th>Size</th>
              <th>SHA256</th>
              <th>Uploaded</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {props.releases.length === 0 ? (
              <tr><td colspan="7" style="text-align:center; color:#999; padding:2rem">No OS releases yet. Push a master commit with signing secrets configured.</td></tr>
            ) : (
              props.releases.map((r) => (
                <tr style={r.yanked_at ? "opacity:0.4" : ""}>
                  <td><strong>{r.version}</strong></td>
                  <td><span class={`badge ${r.channel === "stable" ? "badge-green" : r.channel === "beta" ? "badge-yellow" : "badge-gray"}`}>{r.channel}</span></td>
                  <td style="font-family:monospace; font-size:0.8rem">{r.compatibility}</td>
                  <td style="font-size:0.85rem">{Math.round(r.size_bytes / 1024 / 1024)} MiB</td>
                  <td style="font-family:monospace; font-size:0.75rem">{r.sha256.slice(0, 12)}…</td>
                  <td style="font-size:0.85rem; white-space:nowrap"><LocalTime value={r.uploaded_at} /></td>
                  <td>
                    {r.yanked_at ? (
                      <span style="color:#999; font-size:0.8rem">yanked</span>
                    ) : (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        {...{
                          "hx-post": `/admin/os-updates/${r.id}/yank`,
                          "hx-confirm": "Yank this OS release? Kiosks already updated keep it; new kiosks won't pick it up.",
                          "hx-swap": "none",
                          "hx-on::after-request": "location.reload()",
                        }}
                      >Yank</button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

interface OsUpdateRolloutsPageProps {
  user: string;
  rollouts: OsUpdateRollout[];
  releases: OsUpdateRelease[];
  kiosks: Kiosk[];
}

export function OsUpdateRolloutsPage(props: OsUpdateRolloutsPageProps) {
  const releaseById = new Map(props.releases.map((r) => [r.id, r]));
  const kioskById = new Map(props.kiosks.map((k) => [k.id, k]));
  return (
    <Layout title="OS rollouts" user={props.user} activeNav="os-updates">
      <p style="color:#666; margin-bottom:1rem">
        Push a specific OS bundle to a slice of the fleet. Bucket assignment
        is deterministic by kiosk id — re-running a 50% rollout with the same
        targets touches the same half.
      </p>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="margin:0 0 1rem; font-size:1.1rem">New rollout</h2>
        <form method="post" action="/admin/os-updates/rollouts/new"
              style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem">
          <div class="form-group">
            <label for="release_id">Release</label>
            <select id="release_id" name="release_id" class="form-input" required>
              <option value="">--</option>
              {props.releases.filter((r) => !r.yanked_at).map((r) => (
                <option value={r.id}>{r.version} · {r.channel} · {r.compatibility}</option>
              ))}
            </select>
          </div>
          <div class="form-group">
            <label for="percentage">Percentage</label>
            <input id="percentage" name="percentage" type="number" min="1" max="100" value="100" class="form-input" />
          </div>
          <div class="form-group" style="grid-column:1/-1">
            <label for="target_kiosk_ids">Targets (leave empty = all kiosks on release channel)</label>
            <select id="target_kiosk_ids" name="target_kiosk_ids" class="form-input" multiple size="6">
              {props.kiosks.map((k) => (
                <option value={String(k.id)} data-compatibility={k.os_update_compatibility ?? ""}>
                  {k.name} ({k.os_update_compatibility ?? "unknown"})
                </option>
              ))}
            </select>
            <div class="form-hint">Cmd/Ctrl-click to multi-select.</div>
          </div>
          <script>{`
            (function() {
              var releaseCompat = ${JSON.stringify(Object.fromEntries(props.releases.map((r) => [r.id, r.compatibility])))};
              var release = document.getElementById('release_id');
              var targets = document.getElementById('target_kiosk_ids');
              function syncTargets() {
                var compat = releaseCompat[release.value] || '';
                Array.prototype.forEach.call(targets.options, function(k) {
                  var match = !compat || k.getAttribute('data-compatibility') === compat;
                  k.disabled = !match;
                  if (!match) k.selected = false;
                  k.hidden = !match;
                });
              }
              if (release && targets) {
                release.addEventListener('change', syncTargets);
                syncTargets();
              }
            })();
          `}</script>
          <button type="submit" class="btn btn-primary" style="grid-column:1/-1">Create + activate</button>
        </form>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Release</th>
              <th>State</th>
              <th>%</th>
              <th>Targets</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {props.rollouts.length === 0 ? (
              <tr><td colspan="6" style="text-align:center; color:#999; padding:2rem">No OS rollouts yet.</td></tr>
            ) : (
              props.rollouts.map((r) => {
                const rel = releaseById.get(r.release_id);
                const targetCount = r.target_kiosk_ids.length;
                const targetSummary = targetCount === 0
                  ? "(all on channel)"
                  : r.target_kiosk_ids.slice(0, 3).map((id) => kioskById.get(id)?.name ?? `#${String(id)}`).join(", ")
                    + (targetCount > 3 ? ` +${String(targetCount - 3)} more` : "");
                return (
                  <tr>
                    <td><strong>{rel?.version ?? r.release_id}</strong>{rel && <span style="color:#999"> ({rel.channel})</span>}</td>
                    <td><span class={`badge ${r.state === "active" ? "badge-green" : r.state === "paused" ? "badge-yellow" : r.state === "complete" ? "badge-gray" : "badge-blue"}`}>{r.state}</span></td>
                    <td>{String(r.percentage)}%</td>
                    <td style="font-size:0.85rem">{targetSummary}</td>
                    <td style="font-size:0.85rem; white-space:nowrap"><LocalTime value={r.created_at} /></td>
                    <td>
                      <form method="post" action={`/admin/os-updates/rollouts/${r.id}/state`} style="display:inline">
                        <input type="hidden" name="state" value={r.state === "paused" ? "active" : "paused"} />
                        <button type="submit" class="btn btn-sm" style="margin-right:0.25rem">
                          {r.state === "paused" ? "Resume" : "Pause"}
                        </button>
                      </form>
                      <form method="post" action={`/admin/os-updates/rollouts/${r.id}/state`} style="display:inline">
                        <input type="hidden" name="state" value="complete" />
                        <button type="submit" class="btn btn-sm btn-danger">Complete</button>
                      </form>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

interface KioskOsUpdatePanelProps {
  kiosk: Kiosk;
  releases: OsUpdateRelease[];
}

// ---- Cloud Accounts ---------------------------------------------------------

interface CloudAccountRow {
  id: string;
  name: string;
  vendor: string;
  camera_count: number;
  last_sync_at: string | null;
  last_sync_error: string | null;
}

interface CloudCredField {
  vendor: string;
  name: string;
  label: string;
  type: string;
  required: boolean;
}

interface CloudAccountsPageProps {
  user: string;
  accounts: CloudAccountRow[];
  vendors: Array<{ value: string; label: string }>;
  credentialFields: CloudCredField[];
}

export function CloudAccountsPage(props: CloudAccountsPageProps) {
  return (
    <Layout title="Cloud Cameras" user={props.user} activeNav="cloud">
      <div style="max-width:900px">
        <p style="color:#666; margin-bottom:1.25rem">
          Link your camera vendor cloud accounts. Server syncs cameras + delivers
          streaming URLs to kiosks. Credentials stored encrypted — never leave the server.
        </p>

        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="margin:0 0 1rem; font-size:1.1rem">Add Account</h2>
          <form method="post" action="/admin/cloud-accounts/add" style="display:grid; gap:0.75rem">
            <div class="form-group">
              <label for="vendor">Vendor</label>
              <select id="vendor" name="vendor" class="form-input" required>
                {props.vendors.map((v) => (
                  <option value={v.value}>{v.label}</option>
                ))}
              </select>
            </div>
            <div class="form-group">
              <label for="cloud-name">Account Name</label>
              <input id="cloud-name" name="name" type="text" class="form-input" required placeholder="e.g. Main Office Hik-Connect" />
            </div>
            <div id="cred-fields">
              {props.credentialFields.map((f) => (
                <div data-vendor={f.vendor} style="display:none; margin-bottom:0.5rem" class="form-group">
                  <label>{f.label}{f.required ? " *" : ""}</label>
                  <input name={`cred_${f.name}`} type={f.type} class="form-input" />
                </div>
              ))}
            </div>
            <button type="submit" class="btn btn-primary">Add + Test</button>
          </form>
          <script>{`
            document.querySelector('[name="vendor"]').addEventListener('change', function() {
              var v = this.value;
              document.querySelectorAll('#cred-fields [data-vendor]').forEach(function(el) {
                var match = el.getAttribute('data-vendor') === v;
                el.style.display = match ? '' : 'none';
                el.querySelectorAll('input').forEach(function(inp) {
                  inp.required = match && el.querySelector('label').textContent.includes('*');
                });
              });
            });
            document.querySelector('[name="vendor"]').dispatchEvent(new Event('change'));
          `}</script>
        </div>

        <div class="section-header">
          <h2 class="section-title">Linked Accounts</h2>
        </div>
        {props.accounts.length === 0 ? (
          <p style="color:#999">No cloud accounts linked yet.</p>
        ) : (
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Vendor</th>
                  <th>Cameras</th>
                  <th>Last Sync</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {props.accounts.map((a) => {
                  const vendorLabel = props.vendors.find((v) => v.value === a.vendor)?.label ?? a.vendor;
                  return (
                    <tr>
                      <td><strong>{a.name}</strong></td>
                      <td>{vendorLabel}</td>
                      <td>{String(a.camera_count)}</td>
                      <td style="font-size:0.85rem">
                        {a.last_sync_at ? <LocalTime value={a.last_sync_at} /> : "—"}
                        {a.last_sync_error && (
                          <div style="color:#c00; font-size:0.8rem">{a.last_sync_error}</div>
                        )}
                      </td>
                      <td>
                        <form method="post" action={`/admin/cloud-accounts/${a.id}/sync`} style="display:inline">
                          <button type="submit" class="btn btn-sm btn-primary">Sync</button>
                        </form>
                        <form method="post" action={`/admin/cloud-accounts/${a.id}/delete`} style="display:inline; margin-left:0.25rem"
                          {...{"onsubmit": "return confirm('Delete this cloud account and all its synced cameras?')"}}>
                          <button type="submit" class="btn btn-sm btn-danger">Delete</button>
                        </form>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Layout>
  );
}

export function KioskOsUpdatePanel(props: KioskOsUpdatePanelProps) {
  const k = props.kiosk;
  const updatable = parseKioskLogging(k.logging_json).osOtaEnabled;
  const current = k.os_version ?? "unknown";
  const compatibility = k.os_update_compatibility?.trim() ?? "";
  const matchingReleases = compatibility
    ? props.releases.filter((r) => !r.yanked_at && r.compatibility === compatibility)
    : [];
  const statusLabels = {
    installed: "Installed — awaiting reboot scheduling",
    pending_reboot: "Awaiting reboot and boot confirmation",
    confirmed: "Boot confirmed",
    rolled_back: "Rolled back — update did not pass boot confirmation",
    failed: "Update failed",
  };
  const needsRetry = k.os_update_state === "failed" || k.os_update_state === "rolled_back";
  return (
    <div id={`kiosk-os-${String(k.id)}`} class="card" style="margin-bottom:1.5rem">
      <h3 style="margin:0 0 0.75rem; font-size:1rem">OS</h3>
      <div style="font-size:0.85rem; color:#666; margin-bottom:0.75rem">
        <div>Running: <code>{current}</code></div>
        <div>Status: {k.os_update_last_attempt_version ? statusLabels[k.os_update_state] : "No update attempt reported"}</div>
        <div>Compatibility: {compatibility ? <code>{compatibility}</code> : "unknown, waiting for kiosk check-in"}</div>
        {k.os_update_last_attempt_version && (
          <div>
            Last attempt: <code>{k.os_update_last_attempt_version}</code>
            {k.os_update_last_attempt_at && <span> at <LocalTime value={k.os_update_last_attempt_at} /></span>}
            {k.os_update_last_error && <span style="color:#a00"> — {k.os_update_last_error}</span>}
          </div>
        )}
      </div>
      {!updatable ? (
        <div class="form-hint">OS updates are disabled on this kiosk.</div>
      ) : <form
        {...{
          "hx-post": `/admin/kiosks/${String(k.id)}/os-update`,
          "hx-target": `#kiosk-os-${String(k.id)}`,
          "hx-swap": "outerHTML",
        }}
        style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem"
      >
        <div class="form-group">
          <label for={`os-channel-${String(k.id)}`}>Channel</label>
          <select id={`os-channel-${String(k.id)}`} name="channel" class="form-input">
            {(["stable", "beta", "dev"] as const).map((c) => (
              <option value={c} selected={k.os_update_channel === c}>{c}</option>
            ))}
          </select>
        </div>
        <div class="form-group">
          <label for={`os-target-${String(k.id)}`}>Pin to version</label>
          <select id={`os-target-${String(k.id)}`} name="target_version" class="form-input">
            <option value="">-- follow channel --</option>
            {matchingReleases.map((r) => (
              <option value={r.version} selected={k.os_update_target_version === r.version}>
                {r.version} ({r.channel})
              </option>
            ))}
          </select>
          {!compatibility && <div class="form-hint">Kiosk must check in before an OS version can be pinned.</div>}
          {compatibility && matchingReleases.length === 0 && <div class="form-hint">No OS releases for this compatibility.</div>}
        </div>
        <div style="grid-column:1/-1; display:flex; gap:0.5rem">
          <button type="submit" class="btn btn-primary">Save</button>
          <button
            type="button"
            class="btn"
            {...{
              "hx-post": `/admin/kiosks/${String(k.id)}/os-update/push`,
              "hx-swap": "none",
            }}
          >{needsRetry ? "Retry OS update now" : "Push OS update now"}</button>
        </div>
      </form>}
    </div>
  );
}

// ---- Tenants ----------------------------------------------------------------

interface TenantsPageProps {
  user: string;
  tenants: Tenant[];
  currentTenantSlug: string;
  error?: string;
}

export function TenantsPage(props: TenantsPageProps) {
  return (
    <Layout
      title="Tenants"
      user={props.user}
      activeNav="tenants"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div class="section-header">
        <h2 class="section-title">All Tenants</h2>
      </div>
      <p style="color:#666; margin-bottom:1.25rem">
        Each tenant is an isolated data boundary with its own cameras, kiosks, layouts,
        and displays. The "default" tenant uses the public schema.
      </p>
      <div style="max-width:700px; margin-bottom:1.5rem">
        <div class="card" style="margin-bottom:1rem">
          <h3 class="card-title" style="font-size:1rem">Create Tenant</h3>
          <form method="post" action="/admin/tenants">
            <div class="two-col" style="gap:1rem; margin-bottom:1rem">
              <div class="form-group" style="margin-bottom:0">
                <label>Name</label>
                <input name="name" type="text" class="form-input" placeholder="Acme Corp" required />
              </div>
              <div class="form-group" style="margin-bottom:0">
                <label>Slug</label>
                <input name="slug" type="text" class="form-input" placeholder="acme" required pattern="[a-z0-9][a-z0-9_-]*" />
                <div class="form-hint">Lowercase letters, digits, hyphens, underscores. Used in schema name.</div>
              </div>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:1rem; margin-bottom:1rem">
              <div class="form-group" style="margin-bottom:0">
                <label>Max Kiosks</label>
                <input name="max_kiosks" type="number" class="form-input" placeholder="unlimited" min="1" />
              </div>
              <div class="form-group" style="margin-bottom:0">
                <label>Max Cameras</label>
                <input name="max_cameras" type="number" class="form-input" placeholder="unlimited" min="1" />
              </div>
              <div class="form-group" style="margin-bottom:0">
                <label>Max Users</label>
                <input name="max_users" type="number" class="form-input" placeholder="unlimited" min="1" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary">Create Tenant</button>
          </form>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Slug</th>
              <th>Schema</th>
              <th>Status</th>
              <th>Limits</th>
              <th>Active</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {props.tenants.length === 0 ? (
              <tr><td colspan="7" style="text-align:center; color:#999; padding:2rem">No tenants</td></tr>
            ) : (
              props.tenants.map((t) => (
                <tr>
                  <td><strong>{t.name}</strong></td>
                  <td><code>{t.slug}</code></td>
                  <td><code>{t.schema_name}</code></td>
                  <td>
                    {t.is_active
                      ? <span class="badge badge-green">active</span>
                      : <span class="badge badge-gray">inactive</span>
                    }
                  </td>
                  <td style="font-size:0.8rem; color:#666">
                    {[
                      t.max_kiosks != null ? `K:${String(t.max_kiosks)}` : null,
                      t.max_cameras != null ? `C:${String(t.max_cameras)}` : null,
                      t.max_users != null ? `U:${String(t.max_users)}` : null,
                    ].filter(Boolean).join(" ") || "none"}
                  </td>
                  <td>
                    {t.slug === props.currentTenantSlug
                      ? <span class="badge badge-blue">current</span>
                      : (
                        <form method="post" action="/admin/tenants/switch" style="display:inline">
                          <input type="hidden" name="tenant_slug" value={t.slug} />
                          <button type="submit" class="btn btn-sm btn-ghost">Switch</button>
                        </form>
                      )
                    }
                  </td>
                  <td style="display:flex; gap:0.5rem">
                    <a href={`/admin/tenants/${t.id}`} class="btn btn-sm btn-ghost">Edit</a>
                    {t.slug !== "default" && (
                      <form method="post" action={`/admin/tenants/${t.id}/delete`} style="display:inline">
                        <button type="submit" class="btn btn-sm btn-danger" {...{"onclick": "return confirm('Delete this tenant? The database schema will NOT be dropped.')"}}>Delete</button>
                      </form>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

interface TenantEditPageProps {
  user: string;
  tenant: Tenant;
  error?: string;
}

export function TenantEditPage(props: TenantEditPageProps) {
  const t = props.tenant;
  return (
    <Layout
      title={`Edit Tenant: ${t.name}`}
      user={props.user}
      activeNav="tenants"
      flash={props.error ? { type: "error", message: props.error } : undefined}
    >
      <div style="max-width:600px">
        <a href="/admin/tenants" class="btn btn-ghost btn-sm" style="margin-bottom:1rem">&larr; Back to Tenants</a>
        <div class="card">
          <h2 class="card-title">Edit Tenant</h2>
          <form method="post" action={`/admin/tenants/${t.id}`}>
            <div class="form-group">
              <label>Name</label>
              <input name="name" type="text" class="form-input" value={t.name} required />
            </div>
            <div class="form-group">
              <label>Slug</label>
              <input type="text" class="form-input" value={t.slug} disabled />
              <div class="form-hint">Slug cannot be changed after creation.</div>
            </div>
            <div class="form-group">
              <label>Schema</label>
              <input type="text" class="form-input" value={t.schema_name} disabled />
            </div>
            <div class="form-group">
              <label style="display:flex; align-items:center; gap:0.5rem">
                <input type="checkbox" name="is_active" checked={t.is_active} />
                Active
              </label>
            </div>
            <div class="two-col" style="gap:1rem; margin-bottom:1rem">
              <div class="form-group" style="margin-bottom:0">
                <label>Max Kiosks</label>
                <input name="max_kiosks" type="number" class="form-input" value={t.max_kiosks != null ? String(t.max_kiosks) : ""} placeholder="unlimited" min="1" />
              </div>
              <div class="form-group" style="margin-bottom:0">
                <label>Max Cameras</label>
                <input name="max_cameras" type="number" class="form-input" value={t.max_cameras != null ? String(t.max_cameras) : ""} placeholder="unlimited" min="1" />
              </div>
            </div>
            <div class="form-group">
              <label>Max Users</label>
              <input name="max_users" type="number" class="form-input" value={t.max_users != null ? String(t.max_users) : ""} placeholder="unlimited" min="1" style="max-width:200px" />
            </div>
            <div style="display:flex; gap:0.5rem">
              <button type="submit" class="btn btn-primary">Save</button>
              <a href="/admin/tenants" class="btn btn-ghost">Cancel</a>
            </div>
          </form>
        </div>
      </div>
    </Layout>
  );
}

// ---- Settings Page ----------------------------------------------------------

interface SettingsPageProps {
  layouts?: Array<{ id: string; name: string }>;
  displayDefaults?: { layoutIds: string[]; defaultLayoutId: string | null; autoAssignAll?: true };
  cloudAccounts: any[];
  ablesignAccounts: any[];
  updateSchedule: UpdateSchedule;
  error?: string;
}

export function SettingsPage(props: SettingsPageProps) {
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const savedWindows = props.updateSchedule.mode === "windows" && props.updateSchedule.windows.length > 0
    ? props.updateSchedule.windows
    : [
        { day: 2, start: "00:00", end: "04:00" },
        { day: 4, start: "00:00", end: "04:00" },
      ];
  const windows = [
    ...savedWindows,
    ...Array.from({ length: Math.max(0, 5 - savedWindows.length) }, () => ({ day: 0, start: "", end: "" })),
  ];
  return (
    <Layout title="Settings" activeNav="settings">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Settings</h1>

      {props.error ? <div class="alert alert-error" style="margin-bottom:1rem">{props.error}</div> : ""}

      <div class="card" style="margin-bottom:1.5rem">
        <h2>New display layouts</h2>
        <p>{props.displayDefaults?.autoAssignAll
          ? "New demo displays receive all eligible layouts in this tenant."
          : "Automatically assign these layouts when a display is created. Existing displays keep their assignments."}</p>
        <form method="POST" action="/admin/settings/display-defaults">
          {props.displayDefaults?.autoAssignAll ? "" : (props.layouts ?? []).map(layout => (
            <label style="display:block;margin-bottom:0.5rem">
              <input type="checkbox" name="layout_ids" value={layout.id} checked={props.displayDefaults?.layoutIds.includes(layout.id) ?? false} /> {layout.name}
            </label>
          ))}
          <label>Default active layout
            <select name="default_layout_id" class="form-input">
              <option value="">None</option>
              {(props.layouts ?? []).map(layout => (
                <option value={layout.id} selected={props.displayDefaults?.defaultLayoutId === layout.id}>{layout.name}</option>
              ))}
            </select>
          </label>
          {props.displayDefaults?.autoAssignAll ? "" : <p>Choose a default from the layouts selected above.</p>}
          <button type="submit" class="btn btn-primary btn-sm">Save Display Defaults</button>
        </form>
      </div>
      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1.1rem; margin:0 0 1rem">Automatic Updates</h2>
        <form method="POST" action="/admin/settings/update-schedule">
          <div style="display:flex; gap:1rem; flex-wrap:wrap; margin-bottom:1rem">
            <label style="font-size:0.9rem">
              <input type="radio" name="update_schedule_mode" value="always" checked={props.updateSchedule.mode === "always"} /> Always
            </label>
            <label style="font-size:0.9rem">
              <input type="radio" name="update_schedule_mode" value="windows" checked={props.updateSchedule.mode === "windows"} /> Specific windows
            </label>
          </div>
          <div class="table-wrap" style="margin-bottom:1rem">
            <table>
              <thead><tr><th>Day</th><th>Start</th><th>End</th></tr></thead>
              <tbody>
                {windows.map((window) => (
                  <tr>
                    <td>
                      <select name="update_day" class="form-input">
                        {dayNames.map((day, index) => (
                          <option value={String(index)} selected={window.day === index}>{day}</option>
                        ))}
                      </select>
                    </td>
                    <td><input type="time" name="update_start" class="form-input" value={window.start} /></td>
                    <td><input type="time" name="update_end" class="form-input" value={window.end} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">Save Update Schedule</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1.1rem; margin:0 0 1rem">Digital Signage Account</h2>
        {props.ablesignAccounts.length > 0 ? (
          <div class="table-wrap">
            <table>
              <thead><tr><th>Name</th><th>Screens</th><th>Last Sync</th><th>Actions</th></tr></thead>
              <tbody>
                {props.ablesignAccounts.map((a: any) => (
                  <tr>
                    <td>{a.name}</td>
                    <td>{String(a.screen_count ?? 0)}</td>
                    <td style="font-size:0.85rem">{a.last_sync_at ? <LocalTime value={a.last_sync_at} /> : "Never"}</td>
                    <td>
                      <form method="POST" action={`/admin/ablesign/${String(a.id)}/delete`} style="display:inline">
                        <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00">Remove</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <form method="POST" action="/admin/ablesign/add" style="display:flex; gap:0.5rem; flex-wrap:wrap; align-items:end">
            <label style="font-size:0.85rem">
              {"Name"}<br/>
              <input type="text" name="name" required style="width:10rem" placeholder="My Digital Signage" />
            </label>
            <label style="font-size:0.85rem">
              {"API Key"}<br/>
              <input type="password" name="api_key" required style="width:14rem" placeholder="ak_..." />
            </label>
            <label style="font-size:0.85rem">
              {"Workspace ID"}<br/>
              <input type="text" name="workspace_id" style="width:6rem" />
            </label>
            <button type="submit" class="btn btn-sm">Connect</button>
          </form>
        )}
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1.1rem; margin:0 0 1rem">Cloud Camera Accounts</h2>
        <p style="font-size:0.85rem; color:#999">
          {"Manage cloud camera integrations at "}
          <a href="/admin/cloud-accounts">Cloud Cams</a>.
        </p>
      </div>
    </Layout>
  );
}

// ---- AbleSign Pages ---------------------------------------------------------

interface AbleSignPageProps {
  accounts: any[];
  error?: string;
}

export function AbleSignPage(props: AbleSignPageProps) {
  return (
    <Layout title="Digital Signage" activeNav="ablesign">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Digital Signage Accounts</h1>

      {props.error ? <div class="alert alert-error" style="margin-bottom:1rem">{props.error}</div> : ""}

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1.1rem; margin:0 0 1rem">Add Account</h2>
        <form method="POST" action="/admin/ablesign/add" style="display:flex; gap:0.5rem; flex-wrap:wrap; align-items:end">
          <label style="font-size:0.85rem">
            {"Name"}<br/>
            <input type="text" name="name" required style="width:12rem" placeholder="My Digital Signage" />
          </label>
          <label style="font-size:0.85rem">
            {"API Key"}<br/>
            <input type="password" name="api_key" required style="width:16rem" placeholder="ak_..." />
          </label>
          <label style="font-size:0.85rem">
            {"Workspace ID (optional)"}<br/>
            <input type="text" name="workspace_id" style="width:8rem" />
          </label>
          <button type="submit" class="btn btn-sm">Add</button>
        </form>
      </div>

      {props.accounts.length > 0 ? (
        <div class="card">
          <div class="table-wrap">
            <table>
              <thead><tr>
                <th>Name</th>
                <th>Screens</th>
                <th>Last Sync</th>
                <th>Actions</th>
              </tr></thead>
              <tbody>
                {props.accounts.map((a: any) => (
                  <tr>
                    <td><a href={`/admin/ablesign/${String(a.id)}/screens`}>{a.name}</a></td>
                    <td>{String(a.screen_count ?? 0)}</td>
                    <td style="font-size:0.85rem">
                      {a.last_sync_at ? <LocalTime value={a.last_sync_at} /> : "Never"}
                      {a.last_sync_error && <span style="color:red" title={a.last_sync_error}>{" (error)"}</span>}
                    </td>
                    <td style="display:flex; gap:0.25rem">
                      <a href={`/admin/ablesign/${String(a.id)}/screens`} class="btn btn-sm btn-ghost">Screens</a>
                      <form method="POST" action={`/admin/ablesign/${String(a.id)}/sync`} style="display:inline">
                        <button type="submit" class="btn btn-sm btn-ghost">Sync</button>
                      </form>
                      <form method="POST" action={`/admin/ablesign/${String(a.id)}/delete`} style="display:inline">
                        <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00">Delete</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : ""}
    </Layout>
  );
}

// ---- Digital Signage Screens -------------------------------------------------------

interface AbleSignScreensPageProps {
  screens: any[];
  accountId: string | null;
  error?: string;
}

export function AbleSignScreensPage(props: AbleSignScreensPageProps) {
  const aid = props.accountId;
  return (
    <Layout title="Digital Signage — Screens" activeNav="ablesign-screens">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Digital Signage Screens</h1>

      {props.error ? <div class="alert alert-error" style="margin-bottom:1rem">{props.error}</div> : ""}

      {!aid ? (
        <div class="card" style="margin-bottom:1.5rem">
          <p style="color:#999; font-size:0.85rem">No digital signage account configured. Add one under Account settings first.</p>
        </div>
      ) : (
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="font-size:1rem; margin:0 0 0.75rem">Create Screen</h2>
          <form method="POST" action={`/admin/ablesign/${aid}/screens/add`} style="display:flex; gap:0.5rem; align-items:end">
            <label style="font-size:0.85rem">
              {"Screen Name"}<br/>
              <input type="text" name="title" required style="width:16rem" placeholder="Lobby Display" />
            </label>
            <button type="submit" class="btn btn-sm">{"Create & Pair"}</button>
          </form>
          <p style="font-size:0.8rem; color:#999; margin:0.5rem 0 0">
            Registers a new digital signage screen headlessly and creates a linked entity for use in layouts.
          </p>
        </div>
      )}

      <div class="card" style="margin-bottom:1rem">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem">
          <h2 style="font-size:1rem; margin:0">Screens</h2>
          {aid ? (
            <form method="POST" action={`/admin/ablesign/${aid}/sync`}>
              <button type="submit" class="btn btn-sm btn-ghost">Sync from Digital Signage</button>
            </form>
          ) : ""}
        </div>

        <div id="screens-table" hx-get="/admin/ablesign/screens/fragment" hx-trigger="every 5s" hx-swap="innerHTML">
          {renderScreensTableInner(props)}
        </div>
      </div>
    </Layout>
  );
}

export function renderScreensTable(props: { screens: any[]; accountId: string | null }): string {
  return String(renderScreensTableInner(props));
}

function renderScreensTableInner(props: { screens: any[]; accountId: string | null }) {
  if (props.screens.length === 0) {
    return <p style="color:#999; font-size:0.85rem">No screens yet. Create one above or sync from digital signage.</p>;
  }
  return (
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>Title</th>
          <th>Orientation</th>
          <th>Status</th>
          <th>Source</th>
          <th>Actions</th>
        </tr></thead>
        <tbody>
          {props.screens.map((s: any) => (
            <tr>
              <td><a href={`/admin/ablesign/screens/${String(s.id)}`}>{s.title}</a></td>
              <td style="font-size:0.85rem">{s.orientation}</td>
              <td>
                {s.online
                  ? <span class="badge badge-green">Online</span>
                  : <span class="badge badge-gray">Offline</span>}
              </td>
              <td>
                {s.has_entity
                  ? <span class="badge badge-blue">Internal</span>
                  : <span class="badge badge-gray">External</span>}
              </td>
              <td>
                <form method="POST" action={`/admin/ablesign/screens/${String(s.id)}/delete`} style="display:inline">
                  <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00">Delete</button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- AbleSign Screen Detail -------------------------------------------------

interface AbleSignScreenDetailPageProps {
  screen: any;
  remoteScreen: any | null;
  entity: any | null;
  playlist?: any | null;
}

export function AbleSignScreenDetailPage(props: AbleSignScreenDetailPageProps) {
  const s = props.screen;
  const r = props.remoteScreen;
  const pl = props.playlist;
  return (
    <Layout title={`Digital Signage — ${String(s.title)}`} activeNav="ablesign-screens">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">{s.title}</h1>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Screen Configuration</h2>
        <form method="POST" action={`/admin/ablesign/screens/${String(s.id)}`}>
          <div style="display:flex; gap:1rem; flex-wrap:wrap; margin-bottom:1rem">
            <label style="font-size:0.85rem">
              {"Title"}<br/>
              <input type="text" name="title" value={s.title} style="width:16rem" />
            </label>
            <label style="font-size:0.85rem">
              {"Orientation"}<br/>
              <select name="orientation" style="font-size:0.85rem">
                <option value="landscape" selected={s.orientation === "landscape"}>Landscape</option>
                <option value="portrait" selected={s.orientation === "portrait"}>Portrait</option>
              </select>
            </label>
            <label style="font-size:0.85rem">
              {"Description"}<br/>
              <input type="text" name="description" value={r?.description ?? ""} style="width:20rem" placeholder="Optional" />
            </label>
          </div>
          <button type="submit" class="btn btn-sm">Save</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.5rem">Status</h2>
        <div style="display:flex; gap:1.5rem; flex-wrap:wrap; font-size:0.85rem; color:#666">
          <div>{"Digital Signage ID: "}{String(s.ablesign_screen_id)}</div>
          <div>{"Status: "}{s.online ? "Online" : "Offline"}</div>
          <div>{"Source: "}{props.entity ? "Internal" : "External"}</div>
          {props.entity ? <div>{"Entity: "}<a href={`/admin/entities/${String(props.entity.id)}`}>{escapeText(entityDisplayName(props.entity))}</a></div> : ""}
          {r?.heartbeatTime ? <div>{"Last heartbeat: "}<LocalTime value={r.heartbeatTime} /></div> : ""}
          {r?.timezone ? <div>{"Timezone: "}{String(r.timezone)}</div> : ""}
        </div>
      </div>

      {pl ? (
        <div class="card" style="margin-bottom:1.5rem">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem">
            <h2 style="font-size:1rem; margin:0">Playlist</h2>
            <a href={`/admin/ablesign/screens/${String(s.id)}/playlist`} class="btn btn-sm">Manage Playlist</a>
          </div>
          <p style="font-size:0.85rem; color:#666; margin:0 0 0.5rem">
            {String(pl.items?.length ?? 0)}{" items"}
            {pl.shufflePlay ? " · Shuffle on" : ""}
            {pl.defaultTransition ? ` · Transition: ${String(pl.defaultTransition)}` : ""}
          </p>
          {Array.isArray(pl.items) && pl.items.length > 0 ? (
            <div class="table-wrap">
              <table style="font-size:0.85rem">
                <thead><tr><th>#</th><th>Type</th><th>Duration</th></tr></thead>
                <tbody>
                  {pl.items.slice(0, 5).map((item: any, idx: number) => (
                    <tr>
                      <td>{String(idx + 1)}</td>
                      <td>{item.mediafileId ? "Media" : item.webAppId ? "Website" : "Unknown"}</td>
                      <td>{item.displayDuration ? `${String(item.displayDuration)}s` : "—"}</td>
                    </tr>
                  ))}
                  {pl.items.length > 5 ? <tr><td colspan="3" style="color:#999; font-style:italic">{"... and "}{String(pl.items.length - 5)}{" more"}</td></tr> : ""}
                </tbody>
              </table>
            </div>
          ) : ""}
        </div>
      ) : ""}

      <div style="display:flex; gap:0.5rem">
        <a href="/admin/ablesign/screens" class="btn btn-sm btn-ghost">Back to Screens</a>
      </div>
    </Layout>
  );
}

// ---- AbleSign Playlist Editor -----------------------------------------------

const TRANSITIONS = ["none", "fade", "slide_left", "slide_right", "slide_up", "slide_down", "dissolve"];
const SPEEDS = ["slow", "medium", "fast"];

interface AbleSignPlaylistEditPageProps {
  screen: any;
  playlist: any;
  content: Array<{ id: string; title: string; kind: "media" | "webapp"; fileType?: string }>;
  error?: string;
  isGroup?: boolean;
  accountId?: string;
}

export function AbleSignPlaylistEditPage(props: AbleSignPlaylistEditPageProps) {
  const s = props.screen;
  const pl = props.playlist;
  const isGroup = props.isGroup ?? false;
  const baseUrl = isGroup
    ? `/admin/ablesign/groups/${String(s.id).replace("group-", "")}/playlist`
    : `/admin/ablesign/screens/${String(s.id)}/playlist`;
  const backUrl = isGroup
    ? `/admin/ablesign/groups/${String(s.id).replace("group-", "")}?account_id=${props.accountId ?? ""}`
    : `/admin/ablesign/screens/${String(s.id)}`;
  const hiddenAccountField = isGroup && props.accountId
    ? `<input type="hidden" name="account_id" value="${props.accountId}" />`
    : "";

  return (
    <Layout title={`Playlist — ${String(s.title)}`} activeNav={isGroup ? "ablesign-groups" : "ablesign-screens"}>
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">{"Playlist: "}{s.title}</h1>

      {props.error ? <div class="alert alert-error" style="margin-bottom:1rem">{props.error}</div> : ""}

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Settings</h2>
        <form method="POST" action={`${baseUrl}/settings`} style="display:flex; gap:1rem; flex-wrap:wrap; align-items:end">
          {hiddenAccountField}
          <label style="font-size:0.85rem; display:flex; align-items:center; gap:0.25rem">
            <input type="checkbox" name="shufflePlay" checked={!!pl.shufflePlay} />
            {" Shuffle"}
          </label>
          <label style="font-size:0.85rem; display:flex; align-items:center; gap:0.25rem">
            <input type="checkbox" name="enableImageTransitions" checked={!!pl.enableImageTransitions} />
            {" Image Transitions"}
          </label>
          <label style="font-size:0.85rem">
            {"Transition"}<br/>
            <select name="defaultTransition" style="font-size:0.85rem">
              {TRANSITIONS.map((t) => <option value={t} selected={pl.defaultTransition === t}>{t}</option>)}
            </select>
          </label>
          <label style="font-size:0.85rem">
            {"Speed"}<br/>
            <select name="defaultTransitionSpeedLabel" style="font-size:0.85rem">
              {SPEEDS.map((sp) => <option value={sp} selected={pl.defaultTransitionSpeedLabel === sp}>{sp}</option>)}
            </select>
          </label>
          <button type="submit" class="btn btn-sm">Save Settings</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Items ({String(pl.items?.length ?? 0)})</h2>
        <div id="playlist-items">
          {renderPlaylistItemsInner(String(s.id), pl, baseUrl, hiddenAccountField)}
        </div>
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Add Content</h2>
        {props.content.length === 0
          ? <p style="color:#999; font-size:0.85rem">No content available. Add media or websites in the Content page first.</p>
          : (
            <form method="POST" action={`${baseUrl}/add-items`}>
              {hiddenAccountField}
              <div style="display:flex; gap:1rem; flex-wrap:wrap; margin-bottom:1rem">
                <label style="font-size:0.85rem">
                  {"Duration (s)"}<br/>
                  <input type="number" name="duration" value="10" min="1" style="width:5rem" />
                </label>
                <label style="font-size:0.85rem">
                  {"Position"}<br/>
                  <select name="position" style="font-size:0.85rem">
                    <option value="end">End</option>
                    <option value="start">Start</option>
                  </select>
                </label>
              </div>
              <div class="table-wrap" style="max-height:20rem; overflow-y:auto">
                <table style="font-size:0.85rem">
                  <thead><tr><th style="width:2rem"></th><th>Title</th><th>Type</th></tr></thead>
                  <tbody>
                    {props.content.map((c) => (
                      <tr>
                        <td><input type="checkbox" name="items" value={`${c.kind}:${c.id}`} /></td>
                        <td>{c.title}</td>
                        <td>{c.kind === "media" ? String(c.fileType || "media") : "website"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button type="submit" class="btn btn-sm" style="margin-top:0.75rem">Add Selected</button>
            </form>
          )}
      </div>

      <a href={backUrl} class="btn btn-sm btn-ghost">{isGroup ? "Back to Group" : "Back to Screen"}</a>
    </Layout>
  );
}

export function renderPlaylistItems(screenSid: string, playlist: any): string {
  const isGroup = screenSid.startsWith("group-");
  const baseUrl = isGroup
    ? `/admin/ablesign/groups/${screenSid.replace("group-", "")}/playlist`
    : `/admin/ablesign/screens/${screenSid}/playlist`;
  return String(renderPlaylistItemsInner(screenSid, playlist, baseUrl, ""));
}

function renderPlaylistItemsInner(screenSid: string, playlist: any, baseUrl: string, hiddenAccountField: string) {
  const items: any[] = playlist.items ?? [];
  if (items.length === 0) {
    return <p style="color:#999; font-size:0.85rem">Playlist is empty. Add content below.</p>;
  }
  return (
    <div class="table-wrap">
      <table style="font-size:0.85rem">
        <thead><tr>
          <th>#</th>
          <th>Type</th>
          <th>Duration</th>
          <th>Transition</th>
          <th style="width:10rem">Actions</th>
        </tr></thead>
        <tbody>
          {items.map((item: any, idx: number) => (
            <tr>
              <td>{String(idx + 1)}</td>
              <td>{item.mediafileId ? "Media" : item.webAppId ? "Website" : "Unknown"}</td>
              <td>{item.displayDuration ? `${String(item.displayDuration)}s` : "—"}</td>
              <td style="font-size:0.8rem; color:#666">{item.transition ?? "—"}</td>
              <td style="display:flex; gap:0.25rem; flex-wrap:nowrap">
                {idx > 0 ? (
                  <button class="btn btn-sm btn-ghost" hx-post={`${baseUrl}/reorder`} hx-target="#playlist-items" hx-swap="innerHTML" hx-vals={JSON.stringify({ index: idx, direction: "up" })}>{"↑"}</button>
                ) : ""}
                {idx < items.length - 1 ? (
                  <button class="btn btn-sm btn-ghost" hx-post={`${baseUrl}/reorder`} hx-target="#playlist-items" hx-swap="innerHTML" hx-vals={JSON.stringify({ index: idx, direction: "down" })}>{"↓"}</button>
                ) : ""}
                <button class="btn btn-sm btn-ghost" style="color:#c00" hx-post={`${baseUrl}/remove-item`} hx-target="#playlist-items" hx-swap="innerHTML" hx-vals={JSON.stringify({ index: idx })} hx-confirm="Remove this item?">{"×"}</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- Digital Signage Content Page --------------------------------------------------

interface AbleSignContentPageProps {
  content: any[];
  accounts: any[];
  folders?: any[];
  error?: string;
}

export function AbleSignContentPage(props: AbleSignContentPageProps) {
  const firstAccountId = props.accounts[0]?.id ?? "";
  return (
    <Layout title="Digital Signage — Content" activeNav="ablesign-content">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Digital Signage Content</h1>

      {props.error ? <div class="alert alert-error" style="margin-bottom:1rem">{props.error}</div> : ""}

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Add Content</h2>
        <div style="display:flex; gap:2rem; flex-wrap:wrap">
          <div style="flex:1; min-width:16rem">
            <h3 style="font-size:0.9rem; margin:0 0 0.5rem; color:#666">Website</h3>
            <form method="POST" action="/admin/ablesign/content/websites/add" style="display:flex; flex-direction:column; gap:0.5rem">
              {props.accounts.length > 1 ? (
                <label style="font-size:0.85rem">
                  {"Account"}<br/>
                  <select name="account_id" style="font-size:0.85rem">
                    {props.accounts.map((a: any) => <option value={a.id}>{a.name}</option>)}
                  </select>
                </label>
              ) : <input type="hidden" name="account_id" value={firstAccountId} />}
              <label style="font-size:0.85rem">
                {"Title"}<br/>
                <input type="text" name="title" required placeholder="Dashboard" style="width:100%" />
              </label>
              <label style="font-size:0.85rem">
                {"URL"}<br/>
                <input type="url" name="url" required placeholder="https://example.com" style="width:100%" />
              </label>
              <label style="font-size:0.85rem">
                {"Description (optional)"}<br/>
                <input type="text" name="description" placeholder="" style="width:100%" />
              </label>
              <button type="submit" class="btn btn-sm" style="align-self:flex-start">Create Website</button>
            </form>
          </div>
          <div style="flex:1; min-width:16rem">
            <h3 style="font-size:0.9rem; margin:0 0 0.5rem; color:#666">Upload Media</h3>
            <form method="POST" action="/admin/ablesign/content/media/upload" id="upload-form" style="display:flex; flex-direction:column; gap:0.5rem">
              {props.accounts.length > 1 ? (
                <label style="font-size:0.85rem">
                  {"Account"}<br/>
                  <select name="account_id" style="font-size:0.85rem">
                    {props.accounts.map((a: any) => <option value={a.id}>{a.name}</option>)}
                  </select>
                </label>
              ) : <input type="hidden" name="account_id" value={firstAccountId} />}
              <label style="font-size:0.85rem">
                {"File"}<br/>
                <input type="file" id="upload-file" accept="image/*,video/*" style="font-size:0.85rem" />
              </label>
              <input type="hidden" name="filename" id="upload-filename" />
              <input type="hidden" name="mimeType" id="upload-mimetype" />
              <input type="hidden" name="fileData" id="upload-filedata" />
              {js(`
                document.getElementById('upload-file').addEventListener('change', function(e) {
                  var f = e.target.files[0];
                  if (!f) return;
                  document.getElementById('upload-filename').value = f.name;
                  document.getElementById('upload-mimetype').value = f.type || 'application/octet-stream';
                  var reader = new FileReader();
                  reader.onload = function() {
                    document.getElementById('upload-filedata').value = reader.result.split(',')[1];
                  };
                  reader.readAsDataURL(f);
                });
              `)}
              <button type="submit" class="btn btn-sm" style="align-self:flex-start">Upload</button>
            </form>
          </div>
        </div>
      </div>

      {(props.folders ?? []).length > 0 ? (
        <div class="card" style="margin-bottom:1.5rem">
          <h2 style="font-size:1rem; margin:0 0 0.75rem">Folders</h2>
          <div style="display:flex; gap:0.5rem; flex-wrap:wrap; margin-bottom:0.75rem">
            {(props.folders ?? []).map((f: any) => (
              <span class="badge badge-gray" style="display:inline-flex; align-items:center; gap:0.25rem">
                {f.title}
                <form method="POST" action={`/admin/ablesign/content/folders/${String(f.id)}/delete`} style="display:inline">
                  <input type="hidden" name="account_id" value={f.account_id} />
                  <button type="submit" style="background:none; border:none; color:#c00; cursor:pointer; font-size:0.8rem; padding:0">{"×"}</button>
                </form>
              </span>
            ))}
          </div>
          <form method="POST" action="/admin/ablesign/content/folders/add" style="display:flex; gap:0.5rem; align-items:end">
            <input type="hidden" name="account_id" value={firstAccountId} />
            <label style="font-size:0.85rem">
              {"New Folder"}<br/>
              <input type="text" name="title" required placeholder="Folder name" style="width:12rem" />
            </label>
            <button type="submit" class="btn btn-sm">Create</button>
          </form>
        </div>
      ) : ""}

      <div class="card">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem">
          <h2 style="font-size:1rem; margin:0">Content Library</h2>
          <div style="display:flex; gap:0.25rem">
            <button class="btn btn-sm btn-ghost" id="view-grid" onclick="document.getElementById('content-grid').style.display='grid';document.getElementById('content-list').style.display='none';localStorage.setItem('as-view','grid')">Grid</button>
            <button class="btn btn-sm btn-ghost" id="view-list" onclick="document.getElementById('content-grid').style.display='none';document.getElementById('content-list').style.display='block';localStorage.setItem('as-view','list')">List</button>
          </div>
        </div>
        {renderContentGridInner({ content: props.content })}
        {js(`
          var pref = localStorage.getItem('as-view') || 'grid';
          if (pref === 'list') {
            var g = document.getElementById('content-grid');
            var l = document.getElementById('content-list');
            if (g) g.style.display = 'none';
            if (l) l.style.display = 'block';
          }
        `)}
      </div>
    </Layout>
  );
}

export function renderContentGrid(props: { content: any[] }): string {
  return String(renderContentGridInner(props));
}

function renderContentGridInner(props: { content: any[] }) {
  if (props.content.length === 0) {
    return <p style="color:#999; font-size:0.85rem">No content found.</p>;
  }
  return (
    <div>
      <div id="content-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(180px, 1fr)); gap:1rem">
        {props.content.map((c: any) => (
          <div style="border:1px solid #333; border-radius:6px; overflow:hidden; background:#1a1a1a">
            <div style="height:100px; background:#222; display:flex; align-items:center; justify-content:center; overflow:hidden">
              {c.thumbnailURL
                ? <img src={c.thumbnailURL} alt="" style="width:100%; height:100%; object-fit:cover" />
                : <span style="color:#666; font-size:2rem">{c.kind === "media" ? "🖼" : "🌐"}</span>}
            </div>
            <div style="padding:0.5rem">
              <div style="font-size:0.85rem; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis" title={c.title}>{c.title}</div>
              <div style="font-size:0.75rem; color:#999; margin-top:0.25rem">
                {c.kind === "media" ? String(c.fileType || "media") : "website"}
                {" · "}{c.account_name}
              </div>
              <div style="display:flex; gap:0.25rem; margin-top:0.5rem">
                <div data-edit-target="" style="flex:1">
                  <button class="btn btn-sm btn-ghost" style="font-size:0.75rem; padding:0.15rem 0.35rem"
                    hx-get={c.kind === "webapp" ? `/admin/ablesign/content/websites/${String(c.id)}/edit?account_id=${String(c.account_id)}` : `/admin/ablesign/content/media/${String(c.id)}/edit?account_id=${String(c.account_id)}`}
                    hx-target="closest [data-edit-target]" hx-swap="innerHTML">Edit</button>
                </div>
                <form method="POST" action={c.kind === "webapp" ? `/admin/ablesign/content/websites/${String(c.id)}/delete` : `/admin/ablesign/content/media/${String(c.id)}/delete`} style="display:inline">
                  <input type="hidden" name="account_id" value={c.account_id} />
                  <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00; font-size:0.75rem; padding:0.15rem 0.35rem">{"×"}</button>
                </form>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div id="content-list" style="display:none">
        <div class="table-wrap">
          <table>
            <thead><tr>
              <th style="width:40px"></th>
              <th>Title</th>
              <th>Type</th>
              <th>Account</th>
              <th>Actions</th>
            </tr></thead>
            <tbody>
              {props.content.map((c: any) => (
                <tr>
                  <td style="padding:0.25rem">
                    {c.thumbnailURL
                      ? <img src={c.thumbnailURL} alt="" style="width:40px; height:30px; object-fit:cover; border-radius:3px" />
                      : <span style="font-size:1.2rem">{c.kind === "media" ? "🖼" : "🌐"}</span>}
                  </td>
                  <td>{c.title}</td>
                  <td style="font-size:0.85rem">{c.kind === "media" ? String(c.fileType || "media") : "website"}</td>
                  <td style="font-size:0.85rem; color:#999">{c.account_name}</td>
                  <td style="display:flex; gap:0.25rem">
                    <div data-edit-target="">
                      <button class="btn btn-sm btn-ghost" style="font-size:0.8rem"
                        hx-get={c.kind === "webapp" ? `/admin/ablesign/content/websites/${String(c.id)}/edit?account_id=${String(c.account_id)}` : `/admin/ablesign/content/media/${String(c.id)}/edit?account_id=${String(c.account_id)}`}
                        hx-target="closest [data-edit-target]" hx-swap="innerHTML">Edit</button>
                    </div>
                    <form method="POST" action={c.kind === "webapp" ? `/admin/ablesign/content/websites/${String(c.id)}/delete` : `/admin/ablesign/content/media/${String(c.id)}/delete`} style="display:inline">
                      <input type="hidden" name="account_id" value={c.account_id} />
                      <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00">Delete</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---- Digital Signage Playlists Overview --------------------------------------------

interface AbleSignPlaylistsPageProps { playlists: any[]; }

export function AbleSignPlaylistsPage(props: AbleSignPlaylistsPageProps) {
  return (
    <Layout title="Digital Signage — Playlists" activeNav="ablesign-playlists">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Digital Signage Playlists</h1>
      {props.playlists.length === 0
        ? <div class="card"><p style="color:#999; font-size:0.85rem">No playlists found.</p></div>
        : props.playlists.map((pl: any) =>
            `<div class="card" style="margin-bottom:1rem">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem">
                <h2 style="font-size:1rem; margin:0">${pl.screen_title as string}</h2>
                ${pl.screen_sid ? `<a href="/admin/ablesign/screens/${pl.screen_sid as string}/playlist" class="btn btn-sm">Manage</a>` : ""}
              </div>
              <p style="font-size:0.8rem; color:#999; margin:0 0 0.5rem">
                Account: ${pl.account_name as string} · ${String(pl.items?.length ?? 0)} items${pl.shufflePlay ? " · Shuffle" : ""}
              </p>
              ${Array.isArray(pl.items) && pl.items.length > 0
                ? `<div class="table-wrap"><table style="font-size:0.85rem; width:100%"><thead><tr><th>#</th><th>Type</th><th>Duration</th></tr></thead><tbody>${
                    (pl.items as any[]).map((item: any, idx: number) =>
                      `<tr><td>${String(idx + 1)}</td><td>${item.mediafileId ? "Media" : item.webAppId ? "Website" : "Unknown"}</td><td>${item.displayDuration ? `${String(item.displayDuration)}s` : "—"}</td></tr>`
                    ).join("")
                  }</tbody></table></div>`
                : ""}
            </div>`
          ).join("")}
    </Layout>
  );
}

// ---- AbleSign Groups --------------------------------------------------------

interface AbleSignGroupsPageProps {
  groups: any[];
  accounts: any[];
}

export function AbleSignGroupsPage(props: AbleSignGroupsPageProps) {
  const firstAccountId = props.accounts[0]?.id ?? "";
  return (
    <Layout title="Digital Signage — Groups" activeNav="ablesign-groups">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">Screen Groups</h1>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Create Group</h2>
        <form method="POST" action="/admin/ablesign/groups/add" style="display:flex; gap:0.5rem; flex-wrap:wrap; align-items:end">
          {props.accounts.length > 1 ? (
            <label style="font-size:0.85rem">
              {"Account"}<br/>
              <select name="account_id" style="font-size:0.85rem">
                {props.accounts.map((a: any) => <option value={a.id}>{a.name}</option>)}
              </select>
            </label>
          ) : <input type="hidden" name="account_id" value={firstAccountId} />}
          <label style="font-size:0.85rem">
            {"Title"}<br/>
            <input type="text" name="title" required placeholder="Lobby Screens" style="width:16rem" />
          </label>
          <label style="font-size:0.85rem">
            {"Description"}<br/>
            <input type="text" name="description" placeholder="Optional" style="width:16rem" />
          </label>
          <button type="submit" class="btn btn-sm">Create</button>
        </form>
      </div>

      <div class="card">
        {props.groups.length === 0
          ? <p style="color:#999; font-size:0.85rem">No screen groups yet.</p>
          : (
            <div class="table-wrap">
              <table>
                <thead><tr>
                  <th>Title</th>
                  <th>Description</th>
                  <th>Account</th>
                  <th>Actions</th>
                </tr></thead>
                <tbody>
                  {props.groups.map((g: any) => (
                    <tr>
                      <td><a href={`/admin/ablesign/groups/${String(g.id)}?account_id=${String(g.account_id)}`}>{g.title}</a></td>
                      <td style="font-size:0.85rem; color:#999">{g.description ?? "—"}</td>
                      <td style="font-size:0.85rem">{g.account_name}</td>
                      <td style="display:flex; gap:0.25rem">
                        <a href={`/admin/ablesign/groups/${String(g.id)}?account_id=${String(g.account_id)}`} class="btn btn-sm btn-ghost">Edit</a>
                        <a href={`/admin/ablesign/groups/${String(g.id)}/playlist?account_id=${String(g.account_id)}`} class="btn btn-sm btn-ghost">Playlist</a>
                        <form method="POST" action={`/admin/ablesign/groups/${String(g.id)}/delete`} style="display:inline">
                          <input type="hidden" name="account_id" value={g.account_id} />
                          <button type="submit" class="btn btn-sm btn-ghost" style="color:#c00">Delete</button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </Layout>
  );
}

// ---- AbleSign Group Detail --------------------------------------------------

interface AbleSignGroupDetailPageProps {
  group: any;
  members: any[];
  allScreens: any[];
  accountId: string;
}

export function AbleSignGroupDetailPage(props: AbleSignGroupDetailPageProps) {
  const g = props.group;
  const memberIds = new Set(props.members.map((m: any) => m.id));
  return (
    <Layout title={`Digital Signage — ${String(g.title)}`} activeNav="ablesign-groups">
      <h1 style="font-size:1.5rem; margin:0 0 1.5rem">{g.title}</h1>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Group Settings</h2>
        <form method="POST" action={`/admin/ablesign/groups/${String(g.id)}`} style="display:flex; gap:1rem; flex-wrap:wrap; align-items:end">
          <input type="hidden" name="account_id" value={props.accountId} />
          <label style="font-size:0.85rem">
            {"Title"}<br/>
            <input type="text" name="title" value={g.title} style="width:16rem" />
          </label>
          <label style="font-size:0.85rem">
            {"Description"}<br/>
            <input type="text" name="description" value={g.description ?? ""} style="width:20rem" />
          </label>
          <button type="submit" class="btn btn-sm">Save</button>
        </form>
      </div>

      <div class="card" style="margin-bottom:1.5rem">
        <h2 style="font-size:1rem; margin:0 0 0.75rem">Members ({String(props.members.length)})</h2>
        <form method="POST" action={`/admin/ablesign/groups/${String(g.id)}/members`}>
          <input type="hidden" name="account_id" value={props.accountId} />
          <div class="table-wrap" style="max-height:15rem; overflow-y:auto">
            <table style="font-size:0.85rem">
              <thead><tr><th style="width:2rem"></th><th>Screen</th><th>Status</th></tr></thead>
              <tbody>
                {props.allScreens.map((s: any) => (
                  <tr>
                    <td><input type="checkbox" name="screen_ids" value={String(s.id)} checked={memberIds.has(s.id)} /></td>
                    <td>{s.title}</td>
                    <td>{s.heartbeatTime ? <span class="badge badge-green">Online</span> : <span class="badge badge-gray">Offline</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="submit" class="btn btn-sm" style="margin-top:0.75rem">Save Members</button>
        </form>
      </div>

      <div style="display:flex; gap:0.5rem">
        <a href={`/admin/ablesign/groups/${String(g.id)}/playlist?account_id=${props.accountId}`} class="btn btn-sm">Manage Playlist</a>
        <a href="/admin/ablesign/groups" class="btn btn-sm btn-ghost">Back to Groups</a>
      </div>
    </Layout>
  );
}

import { registerIptvRoutes } from "./routes-iptv.js";
import { webPermissionsForm } from "../../shared/web-permissions.js";
import { registerWebActionRoutes } from "./routes-web-actions.js";
import { parseWebActions, webActionsFormDraft } from "../../shared/web-actions.js";
import { registerSimpleVmsAdminRoutes, simpleVmsManagedPage } from "./routes-simple-vms.js";
import { listSimpleVmsSources } from "../../shared/simple-vms.js";
import { simpleVmsLayoutAllowed } from "../../shared/simple-vms-access.js";
import { registerTrustedCaRoutes } from "./routes-trusted-cas.js";
import { registerHostnameOverrideRoutes } from "./routes-hostname-overrides.js";
import { registerOverlayRoutes } from "./routes-overlays.js";
import { parseSmartUrlForm } from "../../shared/smart-url.js";
import { visibleTenants } from "../../shared/demo.js";
import { kioskDebugEnabled, kioskDebugRequirement } from "../../shared/kiosk-channels.js";
/**
 * Admin page routes — overview, cameras, kiosks, labels, etc.
 */
import { randomUUID } from "node:crypto";
import { type H3, assertBodySize, readBody, getRouterParam, getRequestHeader } from "h3";
import { debugHtmlPage, htmlPage } from "./html-response.js";
import type { AdminDeps } from "./index.js";
import { confirmPairing } from "../../shared/pairing.js";
import { registerIoBoxProvisioning } from "../../shared/iobox-pairing.js";
import { CLUSTER_SECRET_CONTEXT } from "../../shared/secrets.js";
import { getCoordinator } from "../../shared/coordinator-registry.js";
import {
  OverviewPage,
  CamerasPage,
  CameraDeviceEditPage,
  CameraNewPage,
  CameraEditPage,
  CameraDiscoverPage,
  AuditLogPage,
  BackupPage,
  CameraDiscoverResultsPage,
  EntitiesPage,
  EntityNewPage,
  EntityEditPage,
  KiosksPage,
  KioskEditPage,
  KioskDisplaysFragment,
  LabelsPage,
  LayoutsPage,
  LayoutNewPage,
  LayoutEditPage,
  DisplaysPage,
  DisplayEditPage,
  SystemHealthPage,
  NoderedEmbedPage,
  IoBoxesPage,
  IoBoxModelsPage,
  IoBoxModelEditPage,
  IoBoxSerialsPage,
  IoBoxDetailPage,
  renderCellSidebarResponse,
  renderGrid,
  renderCameraLabels,
  renderCameraDeviceLabels,
  renderKioskLabels,
  renderDisplayLayouts,
  renderDefaultLayoutSelect,
  SettingsPage,
} from "../../web-templates/admin-pages.js";
import {
  discover as onvifDiscover,
  authenticatedGet,
  getEventProperties as onvifGetEventProperties,
  performAction as onvifPerformAction,
  OnvifActionException,
  type OnvifActionRequest,
  type DiscoveredCamera,
} from "../../shared/onvif.js";
import { generateBundle } from "../../shared/bundle.js";
import { captureSnapshot } from "../../shared/snapshot.js";
import { stripSecrets } from "../../shared/strip-secrets.js";
import { audit } from "../../shared/audit.js";
import { legacyBackupUnavailable } from "../../shared/backup.js";
import { pickKioskLanIp } from "../../shared/kiosk-lan.js";
import { buildRtspUri, buildRtspUriFromParts, stripRtspCredentials } from "../../shared/rtsp.js";
import {
  DEFAULT_UPDATE_SCHEDULE,
  normalizeUpdateSchedule,
  type UpdateSchedule,
} from "../../shared/update-schedule.js";
import { currentTenantSchema, withDefaultTenant } from "../../shared/default-tenant.js";
import { createOnvifCallbackToken } from "../../shared/onvif-callback-token.js";
import { localTimeHtml } from "../../web-templates/layout.js";
import { withPowerStateLock } from "../../shared/power-state-order.js";
import { isAndroidViewer, supportsAndroidStandby } from "../../shared/android-viewer.js";

interface DiscoverAddStream {
  profile_name: string;
  profile_token: string;
  source_token: string | null;
  encoding: string | null;
  width: number | null;
  height: number | null;
  framerate: number | null;
  stream_uri: string;
  snapshot_uri?: string | null;
  role: "main" | "sub" | "other";
}

export function cameraCapabilitiesFromForm(existing: string[], ptzEnabled: boolean): string[] {
  const capabilities = existing.filter((capability) => capability.toLowerCase() !== "ptz");
  if (ptzEnabled) capabilities.push("ptz");
  return capabilities;
}

interface DiscoveryPreview {
  url: string;
  runner: string;
  username: string;
  password: string;
  expiresAt: number;
  tenantSchema: string | null;
}

const discoveryPreviews = new Map<string, DiscoveryPreview>();

function proxyDiscoverySnapshots(
  cameras: DiscoveredCamera[],
  runner: string,
  username: string,
  password: string,
  tenantSchema: string | null,
): DiscoveredCamera[] {
  const now = Date.now();
  for (const [key, preview] of discoveryPreviews) {
    if (preview.expiresAt <= now) discoveryPreviews.delete(key);
  }
  return cameras.map((camera) => ({
    ...camera,
    profiles: camera.profiles.map((profile) => {
      if (!profile.snapshot_uri) return profile;
      try {
        const parsed = new URL(profile.snapshot_uri);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ...profile, snapshot_uri: null };
      } catch {
        return { ...profile, snapshot_uri: null };
      }
      const token = randomUUID();
      discoveryPreviews.set(token, {
        url: profile.snapshot_uri,
        runner,
        username,
        password,
        expiresAt: now + 5 * 60_000,
        tenantSchema,
      });
      return { ...profile, snapshot_uri: `/admin/cameras/discover/snapshot/${token}` };
    }),
  }));
}

function noderedTenant(event: any): { tenant_slug: string; tenant_name: string | null; tenant_id: string | null } {
  return {
    tenant_slug: event.context.tenant?.slug ?? "default",
    tenant_name: event.context.tenant?.name ?? "Default",
    tenant_id: event.context.tenant?.id ?? event.context.tenant?.slug ?? "default",
  };
}

type FormValue = string | string[] | undefined;

function parseUpdateScheduleForm(body: Record<string, FormValue>): UpdateSchedule {
  if (formValue(body["update_schedule_mode"]) !== "windows") {
    return DEFAULT_UPDATE_SCHEDULE;
  }
  const days = Array.isArray(body["update_day"]) ? body["update_day"] : [body["update_day"]];
  const starts = Array.isArray(body["update_start"]) ? body["update_start"] : [body["update_start"]];
  const ends = Array.isArray(body["update_end"]) ? body["update_end"] : [body["update_end"]];
  const windows = days.map((day, index) => ({
    day: Number(formValue(day)),
    start: formValue(starts[index]),
    end: formValue(ends[index]),
  }));
  return normalizeUpdateSchedule({ mode: "windows", windows });
}

function htmlFragment(markup: unknown): Response {
  return new Response(String(markup), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function jsonResponse(value: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(stripSecrets(value)), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function hostnameFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 63)
    .replace(/^-+|-+$/g, "");
  return slug || "betterframe-kiosk";
}

function isHtmxRequest(event: Parameters<typeof getRequestHeader>[0]): boolean {
  return getRequestHeader(event, "hx-request") === "true";
}

function notifyKiosks(): void {
  try { getCoordinator().notifyBundleChanged(); } catch { /* ignore */ }
}

function sanitizeRtspUrl(raw: string): string {
  const match = raw.match(/^(rtsp:\/\/)([^@]+)@(.+)$/);
  if (!match) return raw;
  const [, scheme, userinfo, rest] = match;
  const colonIdx = userinfo!.indexOf(":");
  if (colonIdx < 0) return raw;
  const user = encodeURIComponent(userinfo!.slice(0, colonIdx));
  const pass = encodeURIComponent(userinfo!.slice(colonIdx + 1));
  return `${scheme}${user}:${pass}@${rest}`;
}

async function uniqueCameraName(deps: AdminDeps, rawName: string): Promise<string> {
  let name = rawName;
  if (await deps.repo.getCameraByName(name)) {
    let i = 2;
    while (await deps.repo.getCameraByName(`${rawName} (${String(i)})`)) i += 1;
    name = `${rawName} (${String(i)})`;
  }
  return name;
}

/** Decode XML entities that ONVIF SOAP responses may embed in URIs. */
function decodeXmlEntities(raw: string): string {
  return raw.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

function resolveCameraRtspAccess(
  cam: { onvif_username: string | null; onvif_password: string | null; rtsp_url: string | null },
  streamUri: string | null,
): { rtspUrl: string | null; cleanRtspUrl: string | null } {
  const cleanRtspUrl = stripRtspCredentials(streamUri ?? cam.rtsp_url);
  const primary = buildRtspUri(cleanRtspUrl, cam.onvif_username, cam.onvif_password);
  if (primary) {
    return { rtspUrl: primary, cleanRtspUrl };
  }
  // Legacy fallback for cameras that still only have credential-bearing URLs.
  return {
    rtspUrl: cam.rtsp_url,
    cleanRtspUrl: stripRtspCredentials(cam.rtsp_url),
  };
}

function formValue(v: FormValue): string {
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

function formValues(v: FormValue): string[] {
  if (Array.isArray(v)) return v;
  return v ? [v] : [];
}

function parseJsonFormField(raw: string, fallback: unknown): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return JSON.parse(trimmed) as unknown;
}

function parseList(raw: string): string[] {
  return raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

function ioBoxCapabilitiesFromForm(body: Record<string, string | undefined>): Record<string, unknown> {
  const caps: Record<string, unknown> = {
    keyboard: body["cap_keyboard"] === "1",
    mouse: body["cap_mouse"] === "1",
    usb_hid: body["cap_usb_hid"] === "1",
    rs485: body["cap_rs485"] === "1",
    joystick: body["cap_joystick"] === "1",
    gpio_inputs: body["cap_gpio_inputs"] === "1",
    gpio_outputs: body["cap_gpio_outputs"] === "1",
    presence: body["cap_presence"] === "1",
    leds: body["cap_leds"] === "1",
    relays: body["cap_relays"] === "1",
    ethernet: body["cap_ethernet"] === "1" || body["hardware_variant"] === "ethernet",
    wifi_provisioning: body["cap_wifi_provisioning"] !== "0",
  };
  const extra = parseJsonFormField(body["extra_capabilities_json"] ?? "", {}) as Record<string, unknown>;
  return { ...caps, ...extra };
}

function ioBoxPortsFromForm(body: Record<string, string | undefined>): unknown[] {
  const rows = parseList(body["ports_text"] ?? "").map((line) => {
    const [id, label, kind, direction] = line.split("|").map((s) => s.trim());
    return id && kind ? { id, label: label || id, kind, direction: direction || "input", enabled: true } : null;
  }).filter(Boolean);
  const extra = parseJsonFormField(body["extra_ports_json"] ?? "", []) as unknown;
  return [...rows, ...(Array.isArray(extra) ? extra : [])];
}

function layoutInputOptions(body: Record<string, string | undefined>): Record<string, unknown> {
  return {
    keyboard_enabled: body["keyboard_enabled"] === "1",
    mouse_enabled: body["mouse_enabled"] === "1",
    joystick_enabled: body["joystick_enabled"] === "1",
    selection_enabled: body["selection_enabled"] === "1",
    selection_border_enabled: body["selection_border_enabled"] === "1",
  };
}

function elementInputOptions(body: Record<string, string | undefined>): Record<string, unknown> {
  const mode = body["keyboard_mode"] === "all" || body["keyboard_mode"] === "alphanumeric" || body["keyboard_mode"] === "custom"
    ? body["keyboard_mode"]
    : "disabled";
  const events: Record<string, unknown> = {};
  for (const kind of ["click", "double_click", "hold"] as const) {
    const action = (body[`${kind}_action`] ?? "").trim();
    const paramsRaw = (body[`${kind}_params_json`] ?? "").trim();
    if (!action) continue;
    events[kind] = { action, params: parseJsonFormField(paramsRaw, {}) };
  }
  return {
    keyboard_mode: mode,
    keyboard_allowlist: parseList(body["keyboard_allowlist"] ?? ""),
    mouse_enabled: body["mouse_enabled"] === "1",
    ptz_enabled: body["ptz_enabled"] === "1",
    events,
  };
}

function kioskOnvifSoapTransport(kioskId: string) {
  return async (url: string, action: string, body: string, timeoutMs: number, username?: string, password?: string): Promise<string> => {
    if (!kioskId) {
      throw new Error("invalid kiosk selected for discovery");
    }
    const response = await getCoordinator().requestKiosk<{
      type?: string;
      request_id?: string;
      status?: number;
      body?: string;
      error?: string;
    }>(kioskId, {
      type: "onvif-soap-request",
      url,
      action,
      body,
      timeout_ms: timeoutMs,
      username,
      password,
    }, timeoutMs + 3000);

    if (response.error) throw new Error(response.error);
    const status = Number(response.status ?? 0);
    const text = response.body ?? "";
    if (status < 200 || status >= 300) {
      throw new Error(`ONVIF ${action} via kiosk ${String(kioskId)} HTTP ${String(status)} response body: ${text.slice(0, 4000)}`);
    }
    return text;
  };
}

function kioskOnvifActionRequest(kioskId: string) {
  return async (cameraId: string, request: OnvifActionRequest, timeoutMs: number) => {
    if (!kioskId) {
      throw new Error("invalid kiosk selected for ONVIF action");
    }
    return getCoordinator().requestKiosk<{
      type?: string;
      ok?: boolean;
      result?: unknown;
      error?: {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
    }>(kioskId, {
      type: "onvif-action-request",
      camera_id: cameraId,
      action: request.action,
      params: request.params ?? {},
      timeout_ms: timeoutMs,
    }, timeoutMs + 3000);
  };
}

function extractOnvifErrorDebug(msg: string): {
  mediaUrl: string;
  deviceName: string | null;
  profileCount: number;
  rawProfilesXml: string;
  rawCapabilitiesXml: string | null;
} | undefined {
  const fallback = {
    mediaUrl: "unknown",
    deviceName: null,
    profileCount: 0,
    rawProfilesXml: msg,
    rawCapabilitiesXml: null,
  };

  if (msg.includes("response preview:")) {
    return {
      mediaUrl: msg.split("mediaUrl=")[1]?.split(" ")[0] ?? "unknown",
      deviceName: null,
      profileCount: 0,
      rawProfilesXml: msg.split("response preview: ")[1] ?? msg,
      rawCapabilitiesXml: null,
    };
  }

  const bodyMarker = "response body:";
  const bodyIndex = msg.indexOf(bodyMarker);
  if (bodyIndex >= 0) {
    const rawBody = msg.slice(bodyIndex + bodyMarker.length).trim();
    const endOfXml = rawBody.indexOf("\n[");
    const xml = endOfXml >= 0 ? rawBody.slice(0, endOfXml).trim() : rawBody;
    if (xml.startsWith("<")) {
      return {
        mediaUrl: "unknown",
        deviceName: null,
        profileCount: 0,
        rawProfilesXml: xml,
        rawCapabilitiesXml: null,
      };
    }
  }

  const firstXml = msg.indexOf("<?xml");
  const firstTag = msg.indexOf("<");
  const start = firstXml >= 0 ? firstXml : firstTag;
  if (start >= 0) {
    const rawXml = msg.slice(start).trim();
    if (rawXml.startsWith("<")) {
      return {
        mediaUrl: "unknown",
        deviceName: null,
        profileCount: 0,
        rawProfilesXml: rawXml,
        rawCapabilitiesXml: null,
      };
    }
  }

  if (msg.includes("failed all auth methods")) {
    return fallback;
  }

  if (msg.includes("SOAP fault") || msg.includes("HTTP 400") || msg.includes("HTTP 401") || msg.includes("HTTP 404")) {
    return fallback;
  }

  return undefined;
}

function parseDiscoveredStreams(raw: string): DiscoverAddStream[] {
  try {
    const parsed = JSON.parse(raw) as DiscoverAddStream[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeCameraProxyPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return `${url.pathname || "/"}${url.search}`;
  } catch {
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }
}

function safeProxyContentType(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || /[\r\n]/.test(raw)) return "application/octet-stream";
  return raw.slice(0, 120);
}

async function importDiscoveredCamera(
  deps: AdminDeps,
  deviceId: string,
  sourceToken: string | null,
  rawName: string,
  onvifHost: string,
  onvifPort: number,
  username: string,
  password: string,
  streams: DiscoverAddStream[],
): Promise<{ id: string; created: boolean } | null> {
  if (streams.length === 0) return null;
  const channelId = sourceToken
    || streams.find((stream) => stream.source_token)?.source_token
    || streams.map((stream) => stream.profile_token).filter(Boolean).sort().join("|");
  const profileTokens = new Set(streams.map((stream) => stream.profile_token).filter(Boolean));
  let cam = (await deps.repo.listCamerasByDevice(deviceId))
    .find((camera) => camera.device_channel_id === channelId) ?? null;
  if (!cam && profileTokens.size > 0) {
    for (const candidate of await deps.repo.listCamerasByDevice(deviceId)) {
      const existingStreams = await deps.repo.listCameraStreams(candidate.id);
      if (existingStreams.some((stream) => stream.profile_token && profileTokens.has(stream.profile_token))) {
        cam = candidate;
        break;
      }
    }
  }

  const created = cam == null;
  if (cam) {
    await deps.repo.updateCamera(cam.id, {
      device_channel_id: channelId || null,
      onvif_host: onvifHost,
      onvif_port: onvifPort,
      onvif_username: username,
      onvif_password: password,
      enabled: true,
    } as any);
    await deps.repo.deleteCameraStreams(cam.id);
  } else {
    const name = await uniqueCameraName(deps, rawName || "ONVIF camera");
    cam = await deps.repo.createCamera({
      device_id: deviceId,
      device_channel_id: channelId || null,
      name,
      type: "onvif",
      rtsp_url: null,
      onvif_host: onvifHost,
      onvif_port: onvifPort,
      onvif_username: username,
      onvif_password: password,
    });
  }
  for (const stream of streams) {
    const width = stream.width == null ? null : Number(stream.width);
    const height = stream.height == null ? null : Number(stream.height);
    const framerate = stream.framerate == null ? null : Number(stream.framerate);

    const cleanUri = decodeXmlEntities(stream.stream_uri);
    const displayUri = stripRtspCredentials(cleanUri) ?? cleanUri;

    await deps.repo.createCameraStream({
      camera_id: cam.id,
      role: stream.role === "main" || stream.role === "sub" ? stream.role : "other",
      name: stream.profile_name || stream.role,
      rtsp_uri: displayUri,
      profile_token: stream.profile_token || null,
      width: Number.isFinite(width) ? width : null,
      height: Number.isFinite(height) ? height : null,
      encoding: stream.encoding || null,
      framerate: Number.isFinite(framerate) ? framerate : null,
      is_discovered: true,
    });
  }
  return { id: cam.id, created };
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function cellsOverlap(
  a: { row: number; col: number; row_span: number; col_span: number },
  b: { row: number; col: number; row_span: number; col_span: number },
): boolean {
  return (
    a.col < b.col + b.col_span &&
    b.col < a.col + a.col_span &&
    a.row < b.row + b.row_span &&
    b.row < a.row + a.row_span
  );
}

interface CellPos {
  id: string;
  row: number;
  col: number;
  row_span: number;
  col_span: number;
}

interface QuickLayoutCell {
  row: number;
  col: number;
  row_span: number;
  col_span: number;
}

function gridQuickLayout(size: number): QuickLayoutCell[] {
  const cells: QuickLayoutCell[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      cells.push({ row, col, row_span: 1, col_span: 1 });
    }
  }
  return cells;
}

export function deviceGridPositions(count: number): Array<{ row: number; col: number }> {
  if (count <= 0) return [];
  const cols = Math.ceil(Math.sqrt(count));
  return Array.from({ length: count }, (_, index) => ({
    row: Math.floor(index / cols),
    col: index % cols,
  }));
}

function quickLayoutCells(preset: string): QuickLayoutCell[] | null {
  if (preset === "single") return [{ row: 0, col: 0, row_span: 1, col_span: 1 }];
  if (preset === "grid-2") return gridQuickLayout(2);
  if (preset === "grid-4") return gridQuickLayout(4);
  if (preset === "grid-8") return gridQuickLayout(8);
  if (preset === "left-focus") {
    return [
      { row: 0, col: 0, row_span: 4, col_span: 3 },
      { row: 0, col: 3, row_span: 1, col_span: 1 },
      { row: 1, col: 3, row_span: 1, col_span: 1 },
      { row: 2, col: 3, row_span: 1, col_span: 1 },
      { row: 3, col: 3, row_span: 1, col_span: 1 },
    ];
  }
  if (preset === "focus-right-bottom") {
    return [
      { row: 0, col: 0, row_span: 3, col_span: 3 },
      { row: 0, col: 3, row_span: 1, col_span: 1 },
      { row: 1, col: 3, row_span: 1, col_span: 1 },
      { row: 2, col: 3, row_span: 1, col_span: 1 },
      { row: 3, col: 0, row_span: 1, col_span: 1 },
      { row: 3, col: 1, row_span: 1, col_span: 1 },
      { row: 3, col: 2, row_span: 1, col_span: 1 },
      { row: 3, col: 3, row_span: 1, col_span: 1 },
    ];
  }
  return null;
}

async function resolveOverlaps(
  deps: AdminDeps,
  layoutId: string,
  anchorId: string,
  pushAxis: "row" | "col",
): Promise<void> {
  const all = await deps.repo.layoutCells(layoutId);
  const positions = new Map<string, CellPos>();
  for (const c of all) {
    positions.set(c.id, { id: c.id, row: c.row, col: c.col, row_span: c.row_span, col_span: c.col_span });
  }

  const maxIter = positions.size * positions.size;
  for (let iter = 0; iter < maxIter; iter++) {
    let moved = false;
    const anchor = positions.get(anchorId);
    if (!anchor) break;

    for (const [id, pos] of positions) {
      if (id === anchorId) continue;
      if (!cellsOverlap(anchor, pos)) continue;

      if (pushAxis === "col") {
        pos.col = anchor.col + anchor.col_span;
      } else {
        pos.row = anchor.row + anchor.row_span;
      }
      moved = true;
    }
    if (!moved) break;

    // Cascade: pushed cells may now overlap each other.
    // Sort by position on push axis so earlier cells push later ones.
    const sorted = [...positions.values()].sort((a, b) =>
      pushAxis === "col" ? a.col - b.col || a.row - b.row : a.row - b.row || a.col - b.col,
    );

    let cascaded = false;
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        if (sorted[i]!.id === sorted[j]!.id) continue;
        if (!cellsOverlap(sorted[i]!, sorted[j]!)) continue;
        if (pushAxis === "col") {
          sorted[j]!.col = sorted[i]!.col + sorted[i]!.col_span;
        } else {
          sorted[j]!.row = sorted[i]!.row + sorted[i]!.row_span;
        }
        cascaded = true;
      }
    }
    if (!cascaded) break;
  }

  for (const pos of positions.values()) {
    const orig = all.find((c) => c.id === pos.id)!;
    if (orig.row !== pos.row || orig.col !== pos.col) {
      await deps.repo.updateLayoutCell(pos.id, { row: pos.row, col: pos.col });
    }
  }
}

async function shiftCellsForExpansion(
  deps: AdminDeps,
  layoutId: string,
  cellId: string,
  direction: "left" | "right" | "above" | "bottom",
): Promise<void> {
  const cell = await deps.repo.getLayoutCellById(cellId);
  if (!cell || cell.layout_id !== layoutId) return;

  if (direction === "right") {
    await deps.repo.updateLayoutCell(cell.id, { col_span: cell.col_span + 1 });
    await resolveOverlaps(deps, layoutId, cell.id, "col");
  } else if (direction === "bottom") {
    await deps.repo.updateLayoutCell(cell.id, { row_span: cell.row_span + 1 });
    await resolveOverlaps(deps, layoutId, cell.id, "row");
  } else if (direction === "left") {
    const newCol = Math.max(0, cell.col - 1);
    await deps.repo.updateLayoutCell(cell.id, { col: newCol, col_span: cell.col_span + 1 });
    await resolveOverlaps(deps, layoutId, cell.id, "col");
  } else if (direction === "above") {
    const newRow = Math.max(0, cell.row - 1);
    await deps.repo.updateLayoutCell(cell.id, { row: newRow, row_span: cell.row_span + 1 });
    await resolveOverlaps(deps, layoutId, cell.id, "row");
  }
}

async function shiftCellsForInsertion(
  deps: AdminDeps,
  layoutId: string,
  axis: "row" | "col",
  fromIndex: number,
  crossStart: number,
  crossEnd: number,
): Promise<void> {
  for (const c of await deps.repo.layoutCells(layoutId)) {
    if (axis === "col") {
      if (c.col >= fromIndex && rangesOverlap(c.row, c.row + c.row_span, crossStart, crossEnd)) {
        await deps.repo.updateLayoutCell(c.id, { col: c.col + 1 });
      }
    } else if (c.row >= fromIndex && rangesOverlap(c.col, c.col + c.col_span, crossStart, crossEnd)) {
      await deps.repo.updateLayoutCell(c.id, { row: c.row + 1 });
    }
  }
}

export function registerAdminRoutes(app: H3, deps: AdminDeps): void {
  registerIptvRoutes(app, deps, notifyKiosks);
  registerWebActionRoutes(app, deps);
  registerOverlayRoutes(app, deps);
  registerSimpleVmsAdminRoutes(app, deps);
  registerTrustedCaRoutes(app, deps);
  registerHostnameOverrideRoutes(app, deps);
  // ---- Overview -------------------------------------------------------------

  app.get("/admin/", async (event) => {
    const user = event.context.user!;
    const cameras = await deps.repo.listCameras();
    const kiosks = await deps.repo.listKiosks();
    const [layouts, events, ioBoxes] = await Promise.all([
      deps.repo.listDisplays(),
      deps.repo.recentEvents(10),
      deps.repo.listIoBoxes(),
    ]);
    const onlineKiosks = kiosks.filter((k) => {
      if (!k.last_seen_at) return false;
      return Date.now() - new Date(k.last_seen_at).getTime() < 5 * 60 * 1000;
    });

    return htmlPage(OverviewPage({
      user: user.username,
      cameraCount: cameras.length,
      kioskCount: kiosks.length,
      onlineKioskCount: onlineKiosks.length,
      layoutCount: layouts.length,
      events,
      cameraNames: new Map(cameras.map((camera) => [camera.id, camera.name])),
      kioskNames: new Map(kiosks.map((kiosk) => [kiosk.id, kiosk.name])),
      ioBoxNames: new Map(ioBoxes.map((box) => [box.id, box.name])),
    }));
  });

  // Redirect /admin to /admin/
  app.get("/admin", async () => {
    return new Response(null, { status: 301, headers: { location: "/admin/" } });
  });

  // ---- ioBOX ---------------------------------------------------------------

  app.get("/admin/iobox", async (event) => {
    const user = event.context.user!;
    const [boxes, models, serials, displays, firmwareReleases] = await Promise.all([
      deps.repo.listIoBoxes(),
      deps.repo.listIoBoxModels(),
      deps.repo.listIoBoxSerials(),
      deps.repo.listDisplays(),
      deps.repo.listIoBoxFirmwareReleases(),
    ]);
    return htmlPage(IoBoxesPage({ user: user.username, boxes, models, serials, displays, firmwareReleases }));
  });

  app.get("/admin/iobox/models", async (event) => {
    const user = event.context.user!;
    const models = await deps.repo.listIoBoxModels();
    return htmlPage(IoBoxModelsPage({ user: user.username, models }));
  });

  app.post("/admin/iobox/models", async (event) => {
    const user = event.context.user!;
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    try {
      await deps.repo.createIoBoxModel({
        id: formValue(body.id).trim(),
        name: formValue(body.name).trim(),
        description: formValue(body.description).trim() || null,
        hardware_variant: formValue(body.hardware_variant) === "wifi" ? "wifi" : "ethernet",
        capabilities_json: ioBoxCapabilitiesFromForm(body),
        ports_json: ioBoxPortsFromForm(body),
      });
    } catch (err) {
      const models = await deps.repo.listIoBoxModels();
      return htmlPage(IoBoxModelsPage({ user: user.username, models, error: (err as Error).message }));
    }
    return new Response(null, { status: 302, headers: { location: "/admin/iobox/models" } });
  });

  app.get("/admin/iobox/models/:id", async (event) => {
    const user = event.context.user!;
    const id = getRouterParam(event, "id") ?? "";
    const model = await deps.repo.getIoBoxModel(id);
    if (!model) return new Response("model not found", { status: 404 });
    return htmlPage(IoBoxModelEditPage({ user: user.username, model }));
  });

  app.post("/admin/iobox/models/:id", async (event) => {
    const user = event.context.user!;
    const id = getRouterParam(event, "id") ?? "";
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    try {
      await deps.repo.updateIoBoxModel(id, {
        name: formValue(body.name).trim(),
        description: formValue(body.description).trim() || null,
        hardware_variant: formValue(body.hardware_variant) === "wifi" ? "wifi" : "ethernet",
        firmware_track: formValue(body.firmware_track).trim() || "stable",
        capabilities_json: ioBoxCapabilitiesFromForm(body),
        ports_json: ioBoxPortsFromForm(body) as any,
      });
    } catch (err) {
      const model = await deps.repo.getIoBoxModel(id);
      if (!model) return new Response("model not found", { status: 404 });
      return htmlPage(IoBoxModelEditPage({ user: user.username, model, error: (err as Error).message }));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/iobox/models/${id}` } });
  });

  app.get("/admin/iobox/serials", async (event) => {
    const user = event.context.user!;
    const [serials, models] = await Promise.all([
      deps.repo.listIoBoxSerials(),
      deps.repo.listIoBoxModels(),
    ]);
    return htmlPage(IoBoxSerialsPage({ user: user.username, serials, models }));
  });

  app.post("/admin/iobox/serials", async (event) => {
    const user = event.context.user!;
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    try {
      await deps.repo.transact(async () => {
        const serial = formValue(body.serial).trim();
        await deps.repo.registerIoBoxSerial({
          serial,
          model_id: formValue(body.model_id).trim(),
          notes: formValue(body.notes).trim() || null,
        });
        await registerIoBoxProvisioning(deps.repo, serial, formValue(body.provisioning_secret).trim());
      });
    } catch (err) {
      const [serials, models] = await Promise.all([
        deps.repo.listIoBoxSerials(),
        deps.repo.listIoBoxModels(),
      ]);
      return htmlPage(IoBoxSerialsPage({ user: user.username, serials, models, error: (err as Error).message }));
    }
    return new Response(null, { status: 302, headers: { location: "/admin/iobox/serials" } });
  });

  app.get("/admin/iobox/:id", async (event) => {
    const user = event.context.user!;
    const id = getRouterParam(event, "id") ?? "";
    const box = await deps.repo.getIoBoxById(id);
    if (!box) return new Response("ioBOX not found", { status: 404 });
    const [model, displays, mappings, firmwareReleases] = await Promise.all([
      deps.repo.getIoBoxModel(box.model_id),
      deps.repo.listDisplays(),
      deps.repo.listIoBoxMappingsForIoBox(box.id),
      deps.repo.listIoBoxFirmwareReleases(),
    ]);
    return htmlPage(IoBoxDetailPage({ user: user.username, box, model, displays, mappings, firmwareReleases }));
  });

  app.post("/admin/iobox/:id", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    const box = await deps.repo.getIoBoxById(id);
    if (!box) return new Response("ioBOX not found", { status: 404 });
    await deps.repo.updateIoBox(id, {
      name: formValue(body.name).trim(),
      assigned_display_id: formValue(body.assigned_display_id).trim() || null,
      enabled: formValue(body.enabled) === "1",
      config_version: box.config_version + 1,
    } as any);
    return new Response(null, { status: 302, headers: { location: `/admin/iobox/${id}` } });
  });

  app.post("/admin/iobox/:id/firmware", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    const channel = formValue(body.channel).trim();
    if (channel !== "stable" && channel !== "beta" && channel !== "dev") {
      return new Response("invalid channel", { status: 400 });
    }
    await deps.repo.updateIoBox(id, {
      firmware_channel: channel,
      firmware_target_version: formValue(body.target_version).trim() || null,
    } as any);
    return new Response(null, { status: 302, headers: { location: `/admin/iobox/${id}` } });
  });

  app.post("/admin/iobox/:id/mappings", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const body = (await readBody<Record<string, string>>(event)) ?? {};
    const box = await deps.repo.getIoBoxById(id);
    if (!box) return new Response("ioBOX not found", { status: 404 });
    await deps.repo.createIoBoxMapping({
      iobox_id: id,
      display_id: box.assigned_display_id,
      source_kind: formValue(body.source_kind).trim(),
      match_json: parseJsonFormField(formValue(body.match_json), {}) as Record<string, unknown>,
      target_kind: formValue(body.target_kind).trim(),
      action: formValue(body.action).trim(),
      params_json: parseJsonFormField(formValue(body.params_json), {}) as Record<string, unknown>,
    });
    await deps.repo.updateIoBox(id, { config_version: box.config_version + 1 } as any);
    return new Response(null, { status: 302, headers: { location: `/admin/iobox/${id}` } });
  });

  app.post("/admin/iobox/:id/mappings/:mappingId/delete", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const mappingId = getRouterParam(event, "mappingId") ?? "";
    await deps.repo.deleteIoBoxMapping(mappingId);
    const box = await deps.repo.getIoBoxById(id);
    if (box) await deps.repo.updateIoBox(id, { config_version: box.config_version + 1 } as any);
    return new Response(null, { status: 302, headers: { location: `/admin/iobox/${id}` } });
  });

  // ---- Backup / restore -----------------------------------------------------

  app.get("/admin/backup", async (event) => {
    const user = event.context.user!;
    return htmlPage(BackupPage({ user: user.username }));
  });

  // The retired SQLite archive cannot preserve the PostgreSQL database.
  // Reject before reading uploads or writing any key material.
  for (const path of ["/admin/backup/download", "/admin/backup/restore"]) {
    app.post(path, () => new Response(legacyBackupUnavailable, { status: 409 }));
  }

  // ---- Audit log ------------------------------------------------------------

  app.get("/admin/audit", async (event) => {
    const user = event.context.user!;
    const url = new URL(event.req.url);
    const filterAction = url.searchParams.get("action")?.trim() || undefined;
    const filterActorType = url.searchParams.get("actor_type")?.trim() || undefined;
    const entries = await deps.repo.listAudit({
      limit: 300,
      action_prefix: filterAction,
      actor_type: filterActorType as any || undefined,
    });
    return htmlPage(AuditLogPage({ user: user.username, entries, filterAction, filterActorType }));
  });

  // ---- System Health --------------------------------------------------------

  app.get("/admin/health", async (event) => {
    const user = event.context.user!;
    const kiosks = await deps.repo.listKiosks();
    const now = Date.now();
    let clusterKey: string | undefined;
    try {
      const enc = await deps.repo.getSetupExtra("cluster_key_encrypted") as string | undefined;
      if (enc) clusterKey = deps.secrets.decryptString(enc, CLUSTER_SECRET_CONTEXT);
    } catch { /* ignore */ }

    const rows = [];
    for (const k of kiosks) {
      const online = k.last_seen_at
        ? now - new Date(k.last_seen_at).getTime() < 5 * 60 * 1000
        : false;
      const displays = await deps.repo.listDisplaysForKiosk(k.id);
      let expectedBundleVersion: string | null = null;
      try {
        const b = await generateBundle(deps.repo, deps.secrets, k.id, clusterKey);
        expectedBundleVersion = b?.version ?? null;
      } catch { /* ignore */ }
      const bundleMismatch =
        expectedBundleVersion != null
        && (online || !!k.last_bundle_version)
        && k.last_bundle_version !== expectedBundleVersion;
      rows.push({
        kiosk: k,
        online,
        bundleMismatch,
        expectedBundleVersion,
        displays,
      });
    }

    return htmlPage(SystemHealthPage({ user: user.username, rows }));
  });

  // ---- Cameras --------------------------------------------------------------

  app.get("/admin/cameras", async (event) => {
    const user = event.context.user!;
    const cameras = await deps.repo.listCameras();
    const streamCounts = new Map<string, number>();
    const activeKiosks = new Map<string, number>(); // camera_id → count of kiosks rendering
    for (const cam of cameras) {
      streamCounts.set(cam.id, (await deps.repo.listCameraStreams(cam.id)).length);
      activeKiosks.set(cam.id, (await deps.repo.listKiosksRenderingCamera(cam.id)).length);
    }
    return htmlPage(CamerasPage({
      user: user.username,
      cameras,
      devices: await deps.repo.listCameraDevices(),
      streamCounts,
      activeKiosks,
    }));
  });

  app.get("/admin/cameras/new", async (event) => {
    const user = event.context.user!;
    return htmlPage(CameraNewPage({ user: user.username }));
  });

  app.post("/admin/cameras/new", async (event) => {
    event.context.obs?.log.info("camera create by {user}", { user: event.context.user?.username ?? "unknown" });
    const user = event.context.user!;
    const body = await readBody<Record<string, string>>(event);
    const name = (body?.["name"] ?? "").trim();
    const errors: string[] = [];

    if (!name || name.length > 128) {
      errors.push("Name required (max 128 chars).");
    } else if (await deps.repo.getCameraByName(name)) {
      errors.push("Camera name already in use.");
    }

    const host = (body?.["rtsp_host"] ?? "").trim();
    const port = (body?.["rtsp_port"] ?? "554").trim();
    const path = (body?.["rtsp_path"] ?? "").trim();
    const username = (body?.["rtsp_username"] ?? "").trim();
    const pass = body?.["rtsp_password"] ?? "";
    let cleanRtspUrl: string | undefined;
    if (!host) {
      errors.push("RTSP host required.");
    } else {
      cleanRtspUrl = buildRtspUriFromParts(host, Number(port || "554"), path || "/");
    }

    if (errors.length > 0) {
      return htmlPage(CameraNewPage({
        user: user.username,
        error: errors.join(" "),
        values: body,
      }));
    }

    const cam = await deps.repo.createCamera({
      name,
      type: "rtsp",
      rtsp_url: null,
      onvif_host: host || null,
      onvif_port: port ? Number(port) : 554,
      onvif_username: username || null,
      onvif_password: pass || null,
    });

    if (cleanRtspUrl) {
      await deps.repo.createCameraStream({
        camera_id: cam.id,
        role: "main",
        name: "Main",
        rtsp_uri: cleanRtspUrl,
      });
    }
    notifyKiosks();
    deps.nodered.forward(
      "camera.changed",
      { camera_id: cam.id, event: "created", source: "server" },
      noderedTenant(event),
    );

    return new Response(null, {
      status: 302,
      headers: { location: "/admin/cameras" },
    });
  });

  // ---- Camera ONVIF discovery ------------------------------------------------

  app.get("/admin/cameras/discover", async (event) => {
    const user = event.context.user!;
    return htmlPage(CameraDiscoverPage({
      user: user.username,
      kiosks: await deps.repo.listKiosks(),
    }));
  });

  app.get("/admin/cameras/discover/snapshot/:token", async (event) => {
    const token = getRouterParam(event, "token") ?? "";
    const preview = discoveryPreviews.get(token);
    if (!preview || preview.expiresAt <= Date.now() || preview.tenantSchema !== currentTenantSchema(event)) {
      discoveryPreviews.delete(token);
      return new Response("Preview expired", { status: 404 });
    }
    try {
      if (preview.runner.startsWith("kiosk:")) {
        const response = await getCoordinator().requestKiosk<{
          status?: number;
          content_type?: string;
          body_b64?: string;
          error?: string;
        }>(preview.runner.slice("kiosk:".length), {
          type: "camera-proxy-request",
          url: preview.url,
          username: preview.username,
          password: preview.password,
          timeout_ms: 8000,
        }, 11000);
        if (response.error || !response.body_b64 || Number(response.status ?? 0) >= 300) {
          throw new Error(response.error || `snapshot HTTP ${String(response.status ?? 0)}`);
        }
        const body = Buffer.from(response.body_b64, "base64");
        return new Response(new Uint8Array(body), {
          headers: { "content-type": safeProxyContentType(response.content_type), "cache-control": "no-store" },
        });
      }
      const response = await authenticatedGet(preview.url, preview.username, preview.password);
      if (!response.ok) throw new Error(`snapshot HTTP ${String(response.status)}`);
      const body = response.body;
      if (body.byteLength > 10 * 1024 * 1024) return new Response("Preview too large", { status: 413 });
      return new Response(body, {
        headers: { "content-type": safeProxyContentType(response.contentType), "cache-control": "no-store" },
      });
    } catch (error) {
      return new Response(`Snapshot unavailable: ${(error as Error).message}`, { status: 502 });
    }
  });

  app.post("/admin/cameras/discover", async (event) => {
    const user = event.context.user!;
    const body = await readBody<Record<string, string>>(event);
    const host = (body?.["host"] ?? "").trim();
    const port = parseInt(body?.["port"] ?? "80", 10) || 80;
    const username = (body?.["username"] ?? "").trim();
    const password = body?.["password"] ?? "";
    const runner = (body?.["discovery_runner"] ?? "server").trim();

    if (!host) {
      return htmlPage(CameraDiscoverPage({
        user: user.username,
        kiosks: await deps.repo.listKiosks(),
        error: "Host required.",
        values: body,
      }));
    }

    try {
      const soapTransport = runner.startsWith("kiosk:")
        ? kioskOnvifSoapTransport(runner.slice("kiosk:".length))
        : undefined;
      const result = await onvifDiscover({ host, port, username, password, soapTransport });
      return htmlPage(CameraDiscoverResultsPage({
        user: user.username,
        host,
        port,
        username,
        password,
        cameras: proxyDiscoverySnapshots(result.cameras, runner, username, password, currentTenantSchema(event)),
        runner,
        debug: result.debug,
      }));
    } catch (err) {
      const msg = (err as Error).message ?? "unknown error";
      return htmlPage(CameraDiscoverResultsPage({
        user: user.username,
        host,
        port,
        username,
        password,
        cameras: [],
        runner,
        error: `Discovery failed: ${msg}`,
        debug: extractOnvifErrorDebug(msg),
      }));
    }
  });

  app.post("/admin/cameras/discover/add", async (event) => {
    const body = await readBody<Record<string, string | string[]>>(event);
    const onvifHost = formValue(body?.["host"]).trim();
    const onvifPort = parseInt(formValue(body?.["port"]) || "80", 10) || 80;
    const username = formValue(body?.["username"]).trim();
    const password = formValue(body?.["password"]);
    const discoveryRunner = formValue(body?.["discovery_runner"]).trim() || "server";
    const deviceName = formValue(body?.["device_name"]).trim() || `${onvifHost}:${String(onvifPort)}`;
    let imported = 0;

    let device = await deps.repo.getCameraDeviceByEndpoint(onvifHost, onvifPort);
    if (device) {
      await deps.repo.updateCameraDevice(device.id, {
        username: username || null,
        password: password || device.password,
        discovery_runner: discoveryRunner,
      });
      device = (await deps.repo.getCameraDeviceById(device.id))!;
    } else {
      device = await deps.repo.createCameraDevice({
        name: deviceName,
        host: onvifHost,
        port: onvifPort,
        username: username || null,
        password: password || null,
        discovery_runner: discoveryRunner,
      });
    }

    const selected = formValues(body?.["selected"]);
    if (selected.length > 0) {
      for (const idx of selected) {
        const rawName = formValue(body?.[`camera_${idx}_name`]).trim() || "ONVIF camera";
        const sourceToken = formValue(body?.[`camera_${idx}_source_token`]).trim() || null;
        const streams = parseDiscoveredStreams(formValue(body?.[`camera_${idx}_streams_json`]));
        if (streams.length === 0) continue;
        const result = await importDiscoveredCamera(deps, device.id, sourceToken, rawName, onvifHost, onvifPort, username, password, streams);
        if (result != null) {
          deps.nodered.forward(
            "camera.changed",
            { camera_id: result.id, event: result.created ? "created" : "updated", source: "server" },
            noderedTenant(event),
          );
          imported += 1;
        }
      }
    } else {
      const rawName = formValue(body?.["name"]).trim() || "ONVIF camera";
      const streams = parseDiscoveredStreams(formValue(body?.["streams_json"]));
      if (streams.length > 0) {
        const result = await importDiscoveredCamera(deps, device.id, null, rawName, onvifHost, onvifPort, username, password, streams);
        if (result != null) {
          deps.nodered.forward(
            "camera.changed",
            { camera_id: result.id, event: result.created ? "created" : "updated", source: "server" },
            noderedTenant(event),
          );
          imported += 1;
        }
      }
    }

    if (imported === 0) {
      return new Response(null, { status: 302, headers: { location: "/admin/cameras/discover" } });
    }
    notifyKiosks();

    return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${device.id}` } });
  });

  app.get("/admin/camera-devices/:id", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const managedPage = await simpleVmsManagedPage(deps.repo, event.context.user?.username, "device", id);
    if (managedPage) return managedPage;
    const device = await deps.repo.getCameraDeviceById(id);
    if (!device) return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });
    const url = new URL(event.req.url, "http://localhost");
    return htmlPage(CameraDeviceEditPage({
      user: event.context.user!.username,
      device,
      cameras: await deps.repo.listCamerasByDevice(id),
      kiosks: await deps.repo.listKiosks(),
      labels: await deps.repo.cameraDeviceLabelIds(id),
      allLabels: await deps.repo.listLabels(),
      success: url.searchParams.get("success") ?? undefined,
      error: url.searchParams.get("error") ?? undefined,
    }));
  });

  app.post("/admin/camera-devices/:id", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const device = await deps.repo.getCameraDeviceById(id);
    if (!device) return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });
    const body = await readBody<Record<string, string>>(event);
    const fit = body?.["fit"] === "contain" || body?.["fit"] === "fill" ? body["fit"] : "cover";
    const streamSelector = body?.["stream_selector"] === "main" || body?.["stream_selector"] === "sub"
      ? body["stream_selector"]
      : "auto";
    const patch: Record<string, unknown> = {
      name: (body?.["name"] ?? device.name).trim(),
      host: (body?.["host"] ?? device.host).trim(),
      port: Math.max(1, Math.min(65535, Number(body?.["port"] ?? device.port) || device.port)),
      username: (body?.["username"] ?? "").trim() || null,
      discovery_runner: (body?.["discovery_runner"] ?? "server").trim() || "server",
      layout_defaults_json: {
        fit,
        stream_selector: streamSelector,
        input_options_json: elementInputOptions(body ?? {}),
      },
    };
    if (body?.["password"]) patch["password"] = body["password"];
    try {
      await deps.repo.updateCameraDevice(id, patch as any);
      notifyKiosks();
      return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${id}?success=Device+saved` } });
    } catch (error) {
      return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${id}?error=${encodeURIComponent((error as Error).message)}` } });
    }
  });

  app.post("/admin/camera-devices/:id/sync", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const device = await deps.repo.getCameraDeviceById(id);
    if (!device) return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });
    try {
      const soapTransport = device.discovery_runner.startsWith("kiosk:")
        ? kioskOnvifSoapTransport(device.discovery_runner.slice("kiosk:".length))
        : undefined;
      const discovered = await onvifDiscover({
        host: device.host,
        port: device.port,
        username: device.username ?? "",
        password: device.password ?? "",
        soapTransport,
      });
      const seen = new Set<string>();
      let added = 0;
      let updated = 0;
      for (const camera of discovered.cameras) {
        const result = await importDiscoveredCamera(
          deps,
          id,
          camera.source_token,
          camera.name,
          device.host,
          device.port,
          device.username ?? "",
          device.password ?? "",
          camera.profiles,
        );
        if (!result) continue;
        seen.add(result.id);
        result.created ? added += 1 : updated += 1;
        deps.nodered.forward(
          "camera.changed",
          { camera_id: result.id, event: result.created ? "created" : "updated", source: "server" },
          noderedTenant(event),
        );
      }
      let disabled = 0;
      for (const camera of await deps.repo.listCamerasByDevice(id)) {
        if (!seen.has(camera.id) && camera.enabled) {
          await deps.repo.updateCamera(camera.id, { enabled: false });
          disabled += 1;
        }
      }
      notifyKiosks();
      const message = encodeURIComponent(`Synced: ${String(added)} added, ${String(updated)} updated, ${String(disabled)} disabled`);
      return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${id}?success=${message}` } });
    } catch (error) {
      return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${id}?error=${encodeURIComponent((error as Error).message)}` } });
    }
  });

  app.post("/admin/camera-devices/:id/labels", async (event) => {
    const deviceId = getRouterParam(event, "id") ?? "";
    const body = await readBody<Record<string, string>>(event);
    const newLabel = (body?.["new_label"] ?? "").trim().toLowerCase();
    let labelId = body?.["label_id"] ? String(body["label_id"]) : null;
    if (newLabel) labelId = (await deps.repo.ensureLabel(newLabel)).id;
    if (labelId) {
      await deps.repo.attachCameraDeviceLabel(deviceId, labelId);
      notifyKiosks();
    }
    if (isHtmxRequest(event)) {
      return htmlFragment(renderCameraDeviceLabels(deviceId, await deps.repo.cameraDeviceLabelIds(deviceId), await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${deviceId}` } });
  });

  app.post("/admin/camera-devices/:id/labels/remove", async (event) => {
    const deviceId = getRouterParam(event, "id") ?? "";
    const body = await readBody<Record<string, string>>(event);
    await deps.repo.detachCameraDeviceLabel(deviceId, String(body?.["label_id"] ?? ""));
    notifyKiosks();
    if (isHtmxRequest(event)) {
      return htmlFragment(renderCameraDeviceLabels(deviceId, await deps.repo.cameraDeviceLabelIds(deviceId), await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/camera-devices/${deviceId}` } });
  });

  app.post("/admin/camera-devices/:id/delete", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    await deps.repo.deleteCameraDevice(id);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });
  });

  // ---- Entities --------------------------------------------------------------

  app.get("/admin/entities", async (event) => {
    const user = event.context.user!;
    const dashboards = await syncDashboardsFromNodered(deps, event.context.tenant?.id ?? "default").catch(() => null);
    return htmlPage(EntitiesPage({
      user: user.username,
      entities: await deps.repo.listEntities(),
      unavailableDashboardIds: dashboards?.unavailableDashboardIds ?? null,
    }));
  });

  app.get("/admin/entities/new", async (event) => {
    const user = event.context.user!;
    return htmlPage(EntityNewPage({
      user: user.username,
      cameras: await deps.repo.listCameras(),
    }));
  });

  app.post("/admin/entities/new", async (event) => {
    const user = event.context.user!;
    const body = await readBody<Record<string, string>>(event);
    const name = (body?.["name"] ?? "").trim();
    const type = body?.["type"] as "camera" | "html" | "web" | undefined;
    const description = (body?.["description"] ?? "").trim() || null;
    const errors: string[] = [];

    if (!name || name.length > 128) {
      errors.push("Name required (max 128 chars).");
    } else if (await deps.repo.getEntityByName(name)) {
      errors.push("Entity name already in use.");
    }
    if (type !== "camera" && type !== "html" && type !== "web") {
      errors.push("Select an entity type.");
    }

    let cameraId: string | null = null;
    let htmlContent: string | null = null;
    let webUrl: string | null = null;
    if (type === "camera") {
      cameraId = body?.["camera_id"] ? String(body["camera_id"] ?? "") : null;
      if (!cameraId) errors.push("Pick a camera.");
    } else if (type === "html") {
      htmlContent = body?.["html_content"] ?? null;
    } else if (type === "web") {
      webUrl = (body?.["web_url"] ?? "").trim() || null;
      if (!webUrl) errors.push("URL required.");
    }

    let smartUrl: import("../../schemas/wire/smart-url.js").SmartUrlConfig | null = null;
    if (type === "web") {
      try { smartUrl = parseSmartUrlForm(body ?? {}); }
      catch (error) { errors.push((error as Error).message); }
    }
    if (errors.length > 0) {
      return htmlPage(EntityNewPage({
        user: user.username,
        cameras: await deps.repo.listCameras(),
        error: errors.join(" "),
        values: body,
      }));
    }

    await deps.repo.createEntity({
      name,
      type: type!,
      description,
      camera_id: cameraId,
      html_content: htmlContent,
      web_url: webUrl,
      smart_url_json: smartUrl,
      web_permissions_json: (type === "web" || type === "html") && body?.["web_permissions_present"] === "1" ? webPermissionsForm(body) : {},
    });
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: "/admin/entities" } });
  });

  app.get("/admin/entities/:id", async (event) => {
    const user = event.context.user!;
    const id = (getRouterParam(event, "id") ?? "");
    const ent = await deps.repo.getEntityById(id);
    if (!ent) return new Response(null, { status: 302, headers: { location: "/admin/entities" } });
    if (ent.type === "camera" && ent.camera_id) {
      const managedPage = await simpleVmsManagedPage(deps.repo, user.username, "camera", ent.camera_id);
      if (managedPage) return managedPage;
    }
    return htmlPage(EntityEditPage({
      user: user.username,
      entity: ent,
      cameras: await deps.repo.listCameras(),
      legacySmartUrls: ent.type === "web" && !ent.smart_url_json ? await deps.repo.legacyEntitySmartUrls(id) : [],
    }));
  });

  app.post("/admin/entities/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const ent = await deps.repo.getEntityById(id);
    if (!ent) return new Response(null, { status: 302, headers: { location: "/admin/entities" } });
    const body = await readBody<Record<string, string>>(event);
    if ((ent as any).managed) {
      if (["web","html","dashboard","ablesign"].includes(ent.type) && body?.["web_permissions_present"] === "1") {
        await deps.repo.updateEntity(id, { web_permissions_json: webPermissionsForm(body) });
        notifyKiosks();
      }
      return new Response(null, { status: 302, headers: { location: `/admin/entities/${String(id)}` } });
    }
    const patch: {
      name?: string;
      description?: string | null;
      camera_id?: string | null;
      html_content?: string | null;
      web_url?: string | null;
      input_options_json?: Record<string, unknown>;
      smart_url_json?: import("../../schemas/wire/smart-url.js").SmartUrlConfig | null;
      web_permissions_json?: import("../../shared/web-permissions.js").WebPermissions;
    } = {
      name: (body?.["name"] ?? ent.name).trim(),
      description: (body?.["description"] ?? "").trim() || null,
      input_options_json: elementInputOptions(body ?? {}),
    };
    if (["web","html","dashboard","ablesign"].includes(ent.type) && body?.["web_permissions_present"] === "1") patch.web_permissions_json = webPermissionsForm(body);
    if (ent.type === "camera") {
      patch.camera_id = body?.["camera_id"] ? String(body["camera_id"] ?? "") : null;
    } else if (ent.type === "html") {
      patch.html_content = body?.["html_content"] ?? null;
    } else if (ent.type === "web") {
      patch.web_url = (body?.["web_url"] ?? "").trim() || null;
      try { patch.smart_url_json = parseSmartUrlForm(body ?? {}); }
      catch (error) {
        return htmlPage(EntityEditPage({ user: event.context.user!.username, entity: ent,
          cameras: await deps.repo.listCameras(), error: (error as Error).message, values: body }));
      }
    }
    await deps.repo.updateEntity(id, patch);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: `/admin/entities/${String(id)}` } });
  });

  app.post("/admin/entities/:id/delete", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    await deps.repo.deleteEntity(id);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: "/admin/entities" } });
  });

  // Camera snapshot — prefer a kiosk already rendering this camera so we don't
  // double the RTSP load on the source. Fall back to server-direct only when
  // no kiosk currently has the camera in its active layout (or every kiosk
  // attempt times out). Used by the EntityEditPage "Test" preview.
  app.get("/admin/entities/:id/snapshot", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const ent = await deps.repo.getEntityById(id);
    if (!ent || ent.type !== "camera" || ent.camera_id == null) {
      return new Response("Not a camera entity", { status: 404 });
    }
    const cameraId = ent.camera_id;

    // 1. Try kiosks that have this camera in ANY layout (bundle-level).
    // Even if the camera isn't on screen right now, the kiosk is on the
    // same LAN and can open a one-shot RTSP connection for the snapshot.
    // Only fall through to server-direct when NO kiosk has it at all.
    const candidates = await deps.repo.listKiosksWithCameraInBundle(cameraId);
    const STALE_MS = 2 * 60 * 1000; // kiosk silent > 2 min → don't bother
    const now = Date.now();
    for (const k of candidates) {
      if (!k.local_port || !k.local_key) continue;
      if (k.last_seen_at && now - new Date(k.last_seen_at).getTime() > STALE_MS) continue;
      const ip = pickKioskLanIp(k);
      if (!ip) continue;

      const url = `http://${ip}:${String(k.local_port)}/local/snapshot/${String(cameraId)}?key=${encodeURIComponent(k.local_key)}`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          return new Response(bytes, {
            status: 200,
            headers: {
              "content-type": res.headers.get("content-type") ?? "image/jpeg",
              "cache-control": "no-store",
              "x-bf-snapshot-source": `kiosk:${String(k.id)}`,
            },
          });
        }
      } catch {
        // Network error / timeout — try next kiosk.
      }
    }

    // 2. Fall back to server-direct RTSP pull (ffmpeg/gst).
    const streams = await deps.repo.listCameraStreams(cameraId);
    const main = streams.find((s) => s.role === "main") ?? streams[0];
    const cam = await deps.repo.getCameraById(cameraId);
    const rtsp = cam ? resolveCameraRtspAccess(cam, main?.rtsp_uri ?? null).rtspUrl : null;
    if (!rtsp) return new Response("No RTSP URL", { status: 404 });

    const jpeg = await captureSnapshot(rtsp, { timeoutMs: 8000 });
    if (!jpeg) {
      return new Response("Snapshot failed (camera unreachable or ffmpeg/gst missing)", { status: 502 });
    }
    return new Response(jpeg, {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        "x-bf-snapshot-source": "server",
      },
    });
  });

  // ---- Kiosks ---------------------------------------------------------------

  app.get("/admin/kiosks", async (event) => {
    const user = event.context.user!;
    const kiosks = await deps.repo.listKiosks();
    const pending = event.context.originTenant?.slug === "default"
      ? await deps.repo.listPendingPairingCodes()
      : [];
    return htmlPage(KiosksPage({ user: user.username, kiosks, pendingCodes: pending }));
  });

  app.post("/admin/kiosks/pair", async (event) => {
    event.context.obs?.log.info("kiosk pair by {user}", { user: event.context.user?.username ?? "unknown" });
    const body = await readBody<Record<string, string>>(event);
    const code = (body?.["code"] ?? "").trim().toUpperCase();
    const nameOverride = (body?.["name_override"] ?? "").trim() || undefined;
    const labelsStr = (body?.["initial_labels"] ?? "").trim();
    const initialLabels = labelsStr ? labelsStr.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const replaceIdRaw = (body?.["replace_kiosk_id"] ?? "").trim();
    const replaceKioskId = replaceIdRaw && replaceIdRaw !== "0" ? replaceIdRaw : undefined;
    const force = body?.["force"] === "1";

    try {
      const result = await confirmPairing(deps.repo, deps.auth, deps.secrets, {
        code,
        nameOverride,
        initialLabels,
        replaceKioskId,
        force,
        tenant: event.context.tenant ? {
          id: event.context.tenant.id,
          slug: event.context.tenant.slug,
          schemaName: event.context.tenant.schema_name,
        } : undefined,
      }, event.context.obs);
      await audit(deps.repo, event as any, replaceKioskId ? "kiosk.replace" : "kiosk.pair", {
        resource_type: "kiosk",
        resource_id: result.kioskId,
        metadata: { name: result.kioskName, code, replaced: !!replaceKioskId },
      });
    } catch (err) {
      const user = event.context.user!;
      const kiosks = await deps.repo.listKiosks();
      const pending = event.context.originTenant?.slug === "default"
        ? await deps.repo.listPendingPairingCodes()
        : [];
      return htmlPage(KiosksPage({
        user: user.username,
        kiosks,
        pendingCodes: pending,
        error: (err as Error).message,
      }));
    }

    return new Response(null, { status: 302, headers: { location: "/admin/kiosks" } });
  });

  // ---- Layouts ---------------------------------------------------------------

  app.get("/admin/layouts", async (event) => {
    const user = event.context.user!;
    const layouts = await deps.repo.listLayouts();
    // For each layout, how many displays use it (for the list view).
    const displayCounts = new Map<string, number>();
    for (const l of layouts) {
      displayCounts.set(l.id, (await deps.repo.listDisplaysForLayout(l.id)).length);
    }
    return htmlPage(LayoutsPage({ user: user.username, layouts, displayCounts }));
  });

  app.get("/admin/layouts/new", async (event) => {
    const user = event.context.user!;
    return htmlPage(LayoutNewPage({ user: user.username }));
  });

  app.post("/admin/layouts/new", async (event) => {
    event.context.obs?.log.info("layout create by {user}", { user: event.context.user?.username ?? "unknown" });
    const user = event.context.user!;
    const body = await readBody<Record<string, string>>(event);
    const name = (body?.["name"] ?? "").trim();
    const priority = body?.["priority"] ?? "normal";
    const description = (body?.["description"] ?? "").trim() || null;
    const idleStr = body?.["idle_timeout_seconds"] ?? "";
    const idleTimeout = idleStr.trim() === "" ? null : Math.max(0, parseInt(idleStr, 10) || 0);
    const resetsIdleTimer = body?.["resets_idle_timer"] === "1";
    const errors: string[] = [];

    if (!name || name.length > 128) errors.push("Name required (max 128 chars).");
    if (priority !== "hot" && priority !== "normal" && priority !== "cold") {
      errors.push("Priority must be hot/normal/cold.");
    }

    if (errors.length > 0) {
      return htmlPage(LayoutNewPage({
        user: user.username,
        error: errors.join(" "),
        values: body,
      }));
    }

    const layout = await deps.repo.createLayout({
      name,
      description,
      priority,
      idle_timeout_seconds: idleTimeout,
      resets_idle_timer: resetsIdleTimer,
    });

    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layout.id}` } });
  });

  app.get("/admin/layouts/:id", async (event) => {
    const user = event.context.user!;
    const id = (getRouterParam(event, "id") ?? "");
    const managedPage = await simpleVmsManagedPage(deps.repo, event.context.user?.username, "layout", id);
    if (managedPage) return managedPage;
    const layout = await deps.repo.getLayoutById(id);
    if (!layout) return new Response(null, { status: 302, headers: { location: "/admin/layouts" } });
    const cells = await deps.repo.layoutCells(id);
    const cameras = await deps.repo.listCameras();
    const entities = await deps.repo.listEntities();
    const displays = await deps.repo.listDisplaysForLayout(id);
    return htmlPage(LayoutEditPage({
      user: user.username,
      layout,
      displays,
      cells,
      cameras,
      entities,
      devices: await deps.repo.listCameraDevices(),
    }));
  });

  app.post("/admin/layouts/:id", async (event) => {
    event.context.obs?.log.info("layout update {id} by {user}", { id: getRouterParam(event, "id") ?? "?", user: event.context.user?.username ?? "unknown" });
    const id = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const coolingStr = body?.["cooling_timeout_seconds"] ?? "";
    const coolingTimeout = coolingStr.trim() === "" ? null : parseInt(coolingStr, 10);
    const idleStr = body?.["idle_timeout_seconds"] ?? "";
    const idleTimeout = idleStr.trim() === "" ? null : Math.max(0, parseInt(idleStr, 10) || 0);
    await deps.repo.updateLayout(id, {
      name: body?.["name"],
      description: body?.["description"] || null,
      priority: (body?.["priority"] ?? "normal") as any,
      cooling_timeout_seconds: coolingTimeout,
      idle_timeout_seconds: idleTimeout,
      resets_idle_timer: body?.["resets_idle_timer"] === "1",
      input_options_json: layoutInputOptions(body ?? {}),
    });
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${id}` } });
  });

  // Create a new 1x1 cell. Two body shapes:
  //   { position: { row, col } }  — explicit position, may shift others.
  //   { after_cell_id, direction } — relative to existing cell (right/below/left/above).
  // For htmx requests (hx-request header), returns the grid fragment; otherwise
  // returns a 302 to the layout edit page.
  app.post("/admin/layouts/:id/cells", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string | number | { row: number; col: number }>>(event);

    let row = 0;
    let col = 0;

    const afterCellIdRaw = body?.["after_cell_id"];
    const direction = typeof body?.["direction"] === "string" ? (body["direction"] as string) : "";

    if (afterCellIdRaw && direction) {
      const afterId = String(afterCellIdRaw);
      const cells = await deps.repo.layoutCells(layoutId);
      const ref = cells.find((c) => c.id === afterId);
      if (!ref) {
        if (isHtmxRequest(event)) {
          const cameras = await deps.repo.listCameras();
          const entities = await deps.repo.listEntities();
          return htmlFragment(renderGrid(layoutId, cells, entities, cameras));
        }
        return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
      }
      if (direction === "right") {
        row = ref.row;
        col = ref.col + ref.col_span;
        await shiftCellsForInsertion(deps, layoutId, "col", col, row, row + 1);
      } else if (direction === "bottom") {
        row = ref.row + ref.row_span;
        col = ref.col;
        await shiftCellsForInsertion(deps, layoutId, "row", row, col, col + 1);
      } else if (direction === "left") {
        row = ref.row;
        col = Math.max(0, ref.col - 1);
        await shiftCellsForInsertion(deps, layoutId, "col", col, row, row + 1);
      } else if (direction === "above") {
        col = ref.col;
        row = Math.max(0, ref.row - 1);
        await shiftCellsForInsertion(deps, layoutId, "row", row, col, col + 1);
      }
    } else {
      // Explicit position — accept top-level row/col or nested position.
      const pos = body?.["position"];
      if (pos && typeof pos === "object" && !Array.isArray(pos)) {
        row = Number((pos as { row: number; col: number }).row) || 0;
        col = Number((pos as { row: number; col: number }).col) || 0;
      } else {
        row = Number(body?.["row"] ?? 0) || 0;
        col = Number(body?.["col"] ?? 0) || 0;
      }
    }

    await deps.repo.createLayoutCell({
      layout_id: layoutId,
      row,
      col,
      row_span: 1,
      col_span: 1,
      entity_id: null,
    });
    notifyKiosks();

    if (isHtmxRequest(event)) {
      const cells = await deps.repo.layoutCells(layoutId);
      const cameras = await deps.repo.listCameras();
      const entities = await deps.repo.listEntities();
      return htmlFragment(renderGrid(layoutId, cells, entities, cameras));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  app.post("/admin/layouts/:id/quick-layout", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const template = quickLayoutCells(String(body?.["preset"] ?? ""));
    if (!template) {
      return new Response("Unknown quick layout", { status: 400 });
    }

    await deps.repo.transact(async () => {
      const existing = await deps.repo.layoutCells(layoutId);
      for (const cell of existing) {
        await deps.repo.deleteLayoutCell(cell.id);
      }
      for (const cell of template) {
        await deps.repo.createLayoutCell({
          layout_id: layoutId,
          row: cell.row,
          col: cell.col,
          row_span: cell.row_span,
          col_span: cell.col_span,
          entity_id: null,
        });
      }
    });
    notifyKiosks();

    const cells = await deps.repo.layoutCells(layoutId);
    const cameras = await deps.repo.listCameras();
    const entities = await deps.repo.listEntities();
    if (isHtmxRequest(event)) {
      return htmlFragment(renderGrid(layoutId, cells, entities, cameras));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  app.post("/admin/layouts/:id/device", async (event) => {
    const layoutId = getRouterParam(event, "id") ?? "";
    const body = await readBody<Record<string, string>>(event);
    const device = await deps.repo.getCameraDeviceById(body?.["device_id"] ?? "");
    if (!device) return new Response("Unknown device", { status: 400 });
    const cameras = (await deps.repo.listCamerasByDevice(device.id)).filter((camera) => camera.enabled);
    const defaults = device.layout_defaults_json ?? {};
    const fit = defaults["fit"] === "contain" || defaults["fit"] === "fill" ? defaults["fit"] : "cover";
    const streamSelector = defaults["stream_selector"] === "main" || defaults["stream_selector"] === "sub"
      ? defaults["stream_selector"]
      : "auto";
    const inputOptions = defaults["input_options_json"] && typeof defaults["input_options_json"] === "object"
      ? defaults["input_options_json"] as Record<string, unknown>
      : {};
    await deps.repo.transact(async () => {
      for (const cell of await deps.repo.layoutCells(layoutId)) await deps.repo.deleteLayoutCell(cell.id);
      const positions = deviceGridPositions(cameras.length);
      for (let index = 0; index < cameras.length; index += 1) {
        const entity = await deps.repo.getEntityForCamera(cameras[index]!.id);
        if (!entity) continue;
        await deps.repo.createLayoutCell({
          layout_id: layoutId,
          row: positions[index]!.row,
          col: positions[index]!.col,
          entity_id: entity.id,
          stream_selector: streamSelector,
          fit,
          input_options_json: inputOptions,
        });
      }
    });
    notifyKiosks();
    const cells = await deps.repo.layoutCells(layoutId);
    const allCameras = await deps.repo.listCameras();
    const entities = await deps.repo.listEntities();
    if (isHtmxRequest(event)) return htmlFragment(renderGrid(layoutId, cells, entities, allCameras));
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  // GET a single cell for the editor sidebar (htmx swap target for cell click).
  app.get("/admin/layouts/:id/cells/:cellId/edit", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const cellId = (getRouterParam(event, "cellId") ?? "");
    const cell = await deps.repo.getLayoutCellById(cellId);
    if (!cell || cell.layout_id !== layoutId) {
      return new Response("Not Found", { status: 404 });
    }
    const cameras = await deps.repo.listCameras();
    const entities = await deps.repo.listEntities();
    const cells = await deps.repo.layoutCells(layoutId);
    return htmlFragment(renderCellSidebarResponse(layoutId, cell.id, cells, entities, cameras));
  });

  // Update a cell's entity binding + dimensions. Legacy content_type/web/html
  // columns are managed by assignCellEntity for bundle compatibility.
  app.post("/admin/layouts/:id/cells/:cellId", async (event) => {
    await assertBodySize(event, 512 * 1024);
    const layoutId = (getRouterParam(event, "id") ?? "");
    const cellId = (getRouterParam(event, "cellId") ?? "");
    const cell = await deps.repo.getLayoutCellById(cellId);
    if (!cell || cell.layout_id !== layoutId) return jsonResponse({ error: "block_not_found" }, 404);
    const body = await readBody<Record<string, string>>(event);
    let webActions;
    try { if (body?.["web_actions_present"] === "1") webActions = parseWebActions(webActionsFormDraft(body)); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : "Invalid web actions" }, 422); }

    const entityIdRaw = body?.["entity_id"];
    const entityId =
      entityIdRaw && String(entityIdRaw).trim() !== "" ? String(entityIdRaw) : null;
    await deps.repo.assignCellEntity(cellId, entityId != null && entityId !== "" ? entityId : null);

    // stream_selector + spans + fit are still settable on the cell.
    const dimsPatch: Record<string, unknown> = {};
    if (body?.["audio_present"] === "1") await deps.repo.updateLayoutCellOption(cellId, "audio", body["audio"] === "1");
    if (webActions !== undefined) await deps.repo.updateLayoutCellOption(cellId, "web_actions", webActions);
    const streamSelector = body?.["stream_selector"];
    if (streamSelector === "auto" || streamSelector === "main" || streamSelector === "sub") {
      dimsPatch["stream_selector"] = streamSelector;
    }
    const fit = body?.["fit"];
    if (fit === "cover" || fit === "contain" || fit === "fill") {
      dimsPatch["fit"] = fit;
    }
    const colSpanRaw = body?.["col_span"];
    const rowSpanRaw = body?.["row_span"];
    if (colSpanRaw != null && String(colSpanRaw).trim() !== "") {
      dimsPatch["col_span"] = Math.max(1, Number(colSpanRaw) || 1);
    }
    if (rowSpanRaw != null && String(rowSpanRaw).trim() !== "") {
      dimsPatch["row_span"] = Math.max(1, Number(rowSpanRaw) || 1);
    }
    dimsPatch["input_options_json"] = elementInputOptions(body ?? {});
    let spansChanged = false;
    if (Object.keys(dimsPatch).length > 0) {
      await deps.repo.updateLayoutCell(cellId, dimsPatch as any);
      if ("col_span" in dimsPatch || "row_span" in dimsPatch) {
        spansChanged = true;
        const axis = "col_span" in dimsPatch ? "col" as const : "row" as const;
        await resolveOverlaps(deps, layoutId, cellId, axis);
      }
    }

    // Authentication is owned by the entity. Ignore stale block editor fields.
    notifyKiosks();

    if (isHtmxRequest(event)) {
      const cameras = await deps.repo.listCameras();
      const entities = await deps.repo.listEntities();
      const cells = await deps.repo.layoutCells(layoutId);
      return htmlFragment(renderCellSidebarResponse(layoutId, cellId, cells, entities, cameras));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  // Resize a cell by ±1 on row_span or col_span. Returns the grid fragment.
  app.post("/admin/layouts/:id/cells/:cellId/resize", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const cellId = (getRouterParam(event, "cellId") ?? "");
    const body = await readBody<Record<string, string | number>>(event);
    const dim = String(body?.["dim"] ?? "");
    const delta = Number(body?.["delta"] ?? 0) || 0;
    const direction = String(body?.["direction"] ?? "");

    const cell = await deps.repo.getLayoutCellById(cellId);
    if (
      cell
      && cell.layout_id === layoutId
      && (direction === "left" || direction === "right" || direction === "above" || direction === "bottom")
    ) {
      await shiftCellsForExpansion(deps, layoutId, cellId, direction);
      notifyKiosks();
    } else if (cell && cell.layout_id === layoutId && (dim === "row_span" || dim === "col_span") && delta !== 0) {
      const current = dim === "row_span" ? cell.row_span : cell.col_span;
      const next = Math.max(1, current + delta);
      if (next !== current) {
        await deps.repo.updateLayoutCell(cellId, { [dim]: next } as any);
        await resolveOverlaps(deps, layoutId, cellId, dim === "col_span" ? "col" : "row");
        notifyKiosks();
      }
    }

    const cells = await deps.repo.layoutCells(layoutId);
    const cameras = await deps.repo.listCameras();
    const entities = await deps.repo.listEntities();
    if (isHtmxRequest(event)) {
      return htmlFragment(renderGrid(layoutId, cells, entities, cameras));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  // Visual editor: drag-to-move a cell to a new grid position.
  app.post("/admin/layouts/:id/cells/:cellId/move", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const cellId = (getRouterParam(event, "cellId") ?? "");
    const body = await readBody<{ row: number; col: number }>(event);
    const row = Number(body?.row ?? 0);
    const col = Number(body?.col ?? 0);
    if (Number.isInteger(row) && Number.isInteger(col) && row >= 0 && col >= 0) {
      await deps.repo.updateLayoutCell(cellId, { row, col } as any);
      notifyKiosks();
    }
    return { ok: true };
  });

  app.post("/admin/layouts/:id/cells/:cellId/delete", async (event) => {
    const layoutId = (getRouterParam(event, "id") ?? "");
    const cellId = (getRouterParam(event, "cellId") ?? "");
    await deps.repo.deleteLayoutCell(cellId);
    notifyKiosks();
    if (isHtmxRequest(event)) {
      const cells = await deps.repo.layoutCells(layoutId);
      const cameras = await deps.repo.listCameras();
      const entities = await deps.repo.listEntities();
      if ((getRequestHeader(event, "hx-target") ?? "") === "layout-cell-sidebar") {
        return htmlFragment(renderCellSidebarResponse(layoutId, null, cells, entities, cameras));
      }
      return htmlFragment(renderGrid(layoutId, cells, entities, cameras));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${layoutId}` } });
  });

  app.post("/admin/layouts/:id/clone", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const clone = await deps.repo.cloneLayout(id);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: `/admin/layouts/${clone.id}` } });
  });

  app.post("/admin/layouts/:id/delete", async (event) => {
    event.context.obs?.log.info("layout delete {id} by {user}", { id: getRouterParam(event, "id") ?? "?", user: event.context.user?.username ?? "unknown" });
    const id = (getRouterParam(event, "id") ?? "");
    await deps.repo.deleteLayout(id);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: "/admin/layouts" } });
  });

  // ---- Displays --------------------------------------------------------------

  app.get("/admin/displays", async (event) => {
    const user = event.context.user!;
    const displays = await deps.repo.listDisplays();
    const kiosks = await deps.repo.listKiosks();
    const kiosksById = new Map(kiosks.map((k) => [k.id, k]));
    const displayRows = displays
      .map((display) => ({
        display,
        kiosk: display.kiosk_id ? (kiosksById.get(display.kiosk_id) ?? null) : null,
      }))
      .sort((a, b) => {
        const kioskA = a.kiosk?.name ?? "\uffff";
        const kioskB = b.kiosk?.name ?? "\uffff";
        const kioskOrder = kioskA.localeCompare(kioskB, undefined, { sensitivity: "base" });
        if (kioskOrder !== 0) return kioskOrder;
        if (a.display.index !== b.display.index) return a.display.index - b.display.index;
        return a.display.name.localeCompare(b.display.name, undefined, { sensitivity: "base" });
      });
    return htmlPage(DisplaysPage({ user: user.username, displays: displayRows }));
  });

  app.get("/admin/displays/:id", async (event) => {
    const user = event.context.user!;
    const id = (getRouterParam(event, "id") ?? "");
    const display = await deps.repo.getDisplayById(id);
    if (!display) return new Response(null, { status: 302, headers: { location: "/admin/displays" } });
    const attachedLayouts = await deps.repo.listLayoutsForDisplay(id);
    const attachedIds = new Set(attachedLayouts.map((l) => l.id));
    const availableLayouts = [];
    for (const layout of await deps.repo.listLayouts()) {
      if (!attachedIds.has(layout.id) && await simpleVmsLayoutAllowed(deps.repo.adapter, layout.id, display.kiosk_id ?? "")) availableLayouts.push(layout);
    }
    const kiosk = display.kiosk_id ? await deps.repo.getKioskById(display.kiosk_id) : null;
    return htmlPage(DisplayEditPage({
      user: user.username,
      display,
      attachedLayouts,
      availableLayouts,
      kioskName: kiosk?.name ?? null,
      kiosk,
      hasDisconnectedSimpleVmsDefault: !!await deps.repo.adapter.get("SELECT 1 FROM simple_vms_display_defaults WHERE display_id = ?", [id]),
    }));
  });

  app.post("/admin/displays/:id/clear-default", async event => {
    const id = getRouterParam(event, "id") ?? "";
    await deps.repo.clearDisplayDefault(id);
    notifyKiosks();
    return new Response(null, { status: 303, headers: { location: `/admin/displays/${id}` } });
  });

  app.post("/admin/displays/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const defaultLayoutIdRaw = body?.["default_layout_id"];
    const defaultLayoutId = defaultLayoutIdRaw ? String(defaultLayoutIdRaw) : null;

    // Validate default_layout_id is actually attached to this display.
    let validatedDefault: string | null = defaultLayoutId;
    if (defaultLayoutId != null) {
      const attached = await deps.repo.listLayoutsForDisplay(id);
      if (!attached.some((l) => l.id === defaultLayoutId)) {
        validatedDefault = null;
      }
    }

    // width/height are no longer admin-editable — they come from the kiosk's
    // hardware report. Just update the editable fields.
    await deps.repo.updateDisplay(id, {
      name: body?.["name"],
      default_layout_id: validatedDefault,
      idle_timeout_seconds: parseInt(body?.["idle_timeout_seconds"] ?? "0", 10),
      sleep_timeout_seconds: parseInt(body?.["sleep_timeout_seconds"] ?? "0", 10),
      is_enabled: body?.["is_enabled"] === "on" || body?.["is_enabled"] === "1" ? 1 : 0,
    } as any);
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: `/admin/displays/${id}` } });
  });

  // Render the attached + available layouts region for a display.
  const renderDisplayLayoutsFragment = async (displayId: string): Promise<Response> => {
    const display = await deps.repo.getDisplayById(displayId);
    const attached = await deps.repo.listLayoutsForDisplay(displayId);
    const attachedIds = new Set(attached.map((l) => l.id));
    const available = [];
    for (const layout of await deps.repo.listLayouts()) {
      if (!attachedIds.has(layout.id) && await simpleVmsLayoutAllowed(deps.repo.adapter, layout.id, display?.kiosk_id ?? "")) available.push(layout);
    }
    return htmlFragment(
      renderDisplayLayouts(displayId, display?.default_layout_id ?? null, attached, available)
      + renderDefaultLayoutSelect(display?.default_layout_id ?? null, attached, true),
    );
  };

  // Attach a layout to a display.
  app.post("/admin/displays/:id/layouts", async (event) => {
    const displayId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const layoutId = body?.["layout_id"] ? String(body["layout_id"]) : null;
    if (layoutId && layoutId) {
      await deps.repo.attachLayoutToDisplay(displayId, layoutId);
      notifyKiosks();
    }
    if (isHtmxRequest(event)) {
      return await renderDisplayLayoutsFragment(displayId);
    }
    return new Response(null, { status: 302, headers: { location: `/admin/displays/${displayId}` } });
  });

  // Detach a layout from a display.
  app.post("/admin/displays/:id/layouts/:layoutId/remove", async (event) => {
    const displayId = (getRouterParam(event, "id") ?? "");
    const layoutId = (getRouterParam(event, "layoutId") ?? "");
    await deps.repo.detachLayoutFromDisplay(displayId, layoutId);
    notifyKiosks();
    if (isHtmxRequest(event)) {
      return await renderDisplayLayoutsFragment(displayId);
    }
    return new Response(null, { status: 302, headers: { location: `/admin/displays/${displayId}` } });
  });

  app.get("/admin/labels", async (event) => {
    const user = event.context.user!;
    return htmlPage(LabelsPage({ user: user.username, labels: await deps.repo.listLabels() }));
  });

  app.post("/admin/labels/new", async (event) => {
    const body = await readBody<Record<string, string>>(event);
    const name = (body?.["name"] ?? "").trim().toLowerCase();
    const color = body?.["color"] ?? null;
    if (!name || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
      return htmlPage(LabelsPage({
        user: event.context.user!.username,
        labels: await deps.repo.listLabels(),
        error: "Label name must start with letter/digit and contain only lowercase, digits, hyphens, underscores.",
      }));
    }
    await deps.repo.createLabel({ name, color });
    return new Response(null, { status: 302, headers: { location: "/admin/labels" } });
  });

  app.post("/admin/labels/:id/delete", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    await deps.repo.deleteLabel(id);
    return new Response(null, { status: 302, headers: { location: "/admin/labels" } });
  });

  // ---- Camera edit/delete/labels --------------------------------------------

  app.get("/admin/cameras/:id", async (event) => {
    const user = event.context.user!;
    const id = (getRouterParam(event, "id") ?? "");
    const managedPage = await simpleVmsManagedPage(deps.repo, event.context.user?.username, "camera", id);
    if (managedPage) return managedPage;
    const camera = await deps.repo.getCameraById(id);
    if (!camera) return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });

    // Build subscription list: which kiosks have this camera in any layout?
    const bundleKiosks = await deps.repo.listKiosksWithCameraInBundle(id);
    const activeKiosks = new Set((await deps.repo.listKiosksRenderingCamera(id)).map((k) => k.id));
    const subscriptions = [];
    for (const k of bundleKiosks) {
      // Find layout names that reference this camera on this kiosk's displays
      const displays = await deps.repo.listDisplaysForKiosk(k.id);
      const layoutNames: string[] = [];
      for (const d of displays) {
        const layouts = await deps.repo.listLayoutsForDisplay(d.id);
        for (const l of layouts) {
          const cells = await deps.repo.listLayoutCells(l.id);
          if (cells.some((c) => c.camera_id === id)) {
            layoutNames.push(l.name);
          }
        }
      }
      subscriptions.push({
        kiosk: k,
        layouts: layoutNames,
        active: activeKiosks.has(k.id),
      });
    }

    const eventSubscriptions = await deps.repo.listEventSubscriptions(id);

    return htmlPage(CameraEditPage({
      user: user.username,
      camera,
      device: camera.device_id ? await deps.repo.getCameraDeviceById(camera.device_id) : null,
      labels: await deps.repo.cameraLabelIds(id),
      allLabels: await deps.repo.listLabels(),
      streams: await deps.repo.listCameraStreams(id),
      subscriptions,
      eventSubscriptions,
    }));
  });

  app.post("/admin/cameras/:id", async (event) => {
    event.context.obs?.log.info("camera update {id} by {user}", { id: getRouterParam(event, "id") ?? "?", user: event.context.user?.username ?? "unknown" });
    const id = (getRouterParam(event, "id") ?? "");
    const cam = await deps.repo.getCameraById(id);
    if (cam?.type === "cloud") {
      return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
    }
    const body = await readBody<Record<string, string>>(event);

    let cleanRtspUrl: string | null = null;
    if (cam?.type === "rtsp") {
      const host = (body?.["rtsp_host"] ?? "").trim();
      const port = (body?.["rtsp_port"] ?? "554").trim();
      const path = (body?.["rtsp_path"] ?? "").trim();
      const user = (body?.["rtsp_username"] ?? "").trim();
      const pass = body?.["rtsp_password"] ?? "";
      if (host) {
        cleanRtspUrl = buildRtspUriFromParts(host, Number(port || "554"), path || "/");
      }
    }

    const patch: Record<string, unknown> = {
      name: body?.["name"],
      camera_number: (body?.["camera_number"] ?? "").trim() || null,
      enabled: body?.["enabled"] === "1",
    };
    if (cam?.type === "onvif") {
      patch["capabilities"] = cameraCapabilitiesFromForm(cam.capabilities, body?.["ptz_enabled"] === "1");
    }
    if (body?.["recording_config_json"] != null) {
      try {
        const parsed = JSON.parse(body["recording_config_json"] || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("recording config must be an object");
        }
        patch["recording_config_json"] = parsed;
      } catch (err) {
        throw new Error(`Invalid recording configuration: ${(err as Error).message}`);
      }
    }
    if (cam?.type === "rtsp") {
      patch["rtsp_url"] = null;
      patch["onvif_host"] = body?.["rtsp_host"] || null;
      patch["onvif_port"] = body?.["rtsp_port"] ? Number(body["rtsp_port"]) : 554;
      patch["onvif_username"] = body?.["rtsp_username"] || null;
      if (body?.["rtsp_password"]) patch["onvif_password"] = body["rtsp_password"];
    } else if (cam?.type === "onvif" && !cam.device_id) {
      patch["onvif_host"] = body?.["onvif_host"] || null;
      patch["onvif_port"] = body?.["onvif_port"] ? Number(body["onvif_port"]) : null;
      patch["onvif_username"] = body?.["onvif_username"] || null;
      if (body?.["onvif_password"]) patch["onvif_password"] = body["onvif_password"];
    }
    // Event routing config
    if (body?.["event_source"] != null) patch["event_source"] = body["event_source"] || "auto";
    if (body?.["event_sink"] != null) patch["event_sink"] = body["event_sink"] || "auto";
    await deps.repo.updateCamera(id, patch as any);

    // Also update main stream URI for RTSP cameras
    if (cam?.type === "rtsp" && cleanRtspUrl) {
      const streams = await deps.repo.listCameraStreams(id);
      const mainStream = streams.find((s) => s.role === "main");
      if (mainStream) {
        await deps.repo.updateCameraStream(mainStream.id, { rtsp_uri: cleanRtspUrl });
      } else {
        await deps.repo.createCameraStream({
          camera_id: id,
          role: "main",
          name: "Main",
          rtsp_uri: cleanRtspUrl,
        });
      }
    }
    // Sync entity name when camera name changes.
    if (patch["name"]) {
      const ent = await deps.repo.getEntityForCamera(id);
      if (ent && ent.name !== patch["name"]) {
        await deps.repo.updateEntity(ent.id, { name: patch["name"] } as any);
      }
    }

    notifyKiosks();
    deps.nodered.forward(
      "camera.changed",
      { camera_id: id, event: "updated", source: "server" },
      noderedTenant(event),
    );

    return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
  });

  app.post("/admin/cameras/:id/labels", async (event) => {
    const camId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const newLabel = (body?.["new_label"] ?? "").trim().toLowerCase();
    let labelId = body?.["label_id"] ? String(body["label_id"] ?? "") : null;

    if (newLabel) {
      const label = await deps.repo.ensureLabel(newLabel);
      labelId = label.id;
    }
    if (labelId) {
      await deps.repo.attachCameraLabel(camId, labelId);
      notifyKiosks();
    }
    if (isHtmxRequest(event)) {
      return htmlFragment(renderCameraLabels(camId, await deps.repo.cameraLabelIds(camId), await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/cameras/${camId}` } });
  });

  app.post("/admin/cameras/:id/labels/remove", async (event) => {
    const camId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const labelId = String(body?.["label_id"] ?? "");
    await deps.repo.detachCameraLabel(camId, labelId);
    notifyKiosks();
    if (isHtmxRequest(event)) {
      return htmlFragment(renderCameraLabels(camId, await deps.repo.cameraLabelIds(camId), await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/cameras/${camId}` } });
  });

  // Refresh supported ONVIF event topics from the camera.
  // MERGE: new topics are added to the existing list, never removed.
  app.post("/admin/cameras/:id/refresh-events", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const cam = await deps.repo.getCameraById(id);
    if (!cam || cam.type !== "onvif" || !cam.onvif_host) {
      return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
    }
    // Determine which kiosk (or server) to run the SOAP call through.
    let runner: string;
    if (cam.event_source === "server") {
      runner = "server";
    } else if (cam.event_source.startsWith("kiosk:")) {
      runner = cam.event_source;
    } else {
      // Auto: pick a kiosk that has this camera in its bundle.
      const kiosks = await deps.repo.listKiosksWithCameraInBundle(id);
      const online = kiosks.find((k) => k.last_seen_at && Date.now() - new Date(k.last_seen_at).getTime() < 120_000);
      runner = online ? `kiosk:${online.id}` : "server";
    }
    const soapTransport = runner.startsWith("kiosk:")
      ? kioskOnvifSoapTransport(runner.slice("kiosk:".length))
      : undefined;
    try {
      const discoveredTopics = await onvifGetEventProperties({
        host: cam.onvif_host,
        port: cam.onvif_port ?? 80,
        username: cam.onvif_username ?? "",
        password: cam.onvif_password ?? "",
        soapTransport,
      });
      // Merge: keep existing topics, add new ones — never remove
      const existingSet = new Set(cam.supported_event_topics);
      for (const t of discoveredTopics) existingSet.add(t);
      const merged = [...existingSet].sort();
      await deps.repo.updateCamera(id, { supported_event_topics: JSON.stringify(merged) } as any);
      // Upsert subscription rows for each discovered topic (additive only)
      for (const topic of discoveredTopics) {
        await deps.repo.upsertEventSubscription({ camera_id: id, topic, status: "inactive" });
      }
    } catch {
      // Camera offline or events not supported — leave existing topics.
    }
    return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
  });

  // Subscribe to all inactive event topics for this camera.
  app.post("/admin/cameras/:id/subscribe-events", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const cam = await deps.repo.getCameraById(id);
    if (!cam) {
      return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
    }
    const callback = createOnvifCallbackToken(deps.secrets, id);
    await deps.repo.setCameraEventCallbackToken(id, callback.nonce, callback.hash);
    await deps.repo.setAllEventSubscriptionsStatus(id, "inactive", "pending");
    notifyKiosks();
    return new Response(null, { status: 302, headers: { location: `/admin/cameras/${id}` } });
  });

  app.post("/admin/cameras/:id/delete", async (event) => {
    event.context.obs?.log.info("camera delete {id} by {user}", { id: getRouterParam(event, "id") ?? "?", user: event.context.user?.username ?? "unknown" });
    const id = (getRouterParam(event, "id") ?? "");
    await deps.repo.deleteCamera(id);
    notifyKiosks();
    deps.nodered.forward(
      "camera.changed",
      { camera_id: id, event: "deleted", source: "server" },
      noderedTenant(event),
    );
    return new Response(null, { status: 302, headers: { location: "/admin/cameras" } });
  });

  // ---- Camera live event feed (htmx fragment, polled every 5s) ---------------
  const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  app.get("/admin/cameras/:id/events", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const { events } = await deps.repo.queryEvents({
      camera_id: id,
      limit: 20,
    });
    if (events.length === 0) {
      return htmlFragment(
        `<div style="color:#999; font-size:0.85rem; padding:1rem 0">No events yet. ONVIF events appear here as the kiosk receives them.</div>`,
      );
    }
    const rows = events.map((e) => {
      let payload = "";
      try { payload = JSON.stringify(e.payload, null, 1); } catch { payload = String(e.payload); }
      return `<tr>
        <td style="font-size:0.8rem; white-space:nowrap">${localTimeHtml(e.received_at, "event")}</td>
        <td><code style="font-size:0.75rem">${escapeHtml(e.topic)}</code></td>
        <td style="font-size:0.75rem">${escapeHtml(e.source_type)}</td>
        <td style="max-width:300px"><pre style="margin:0; font-size:0.7rem; max-height:80px; overflow:auto; white-space:pre-wrap; word-break:break-all; background:#fafafa; padding:2px 4px">${escapeHtml(payload)}</pre></td>
      </tr>`;
    }).join("");
    return htmlFragment(
      `<table><thead><tr><th>Time</th><th>Topic</th><th>Source</th><th>Payload</th></tr></thead><tbody>${rows}</tbody></table>`,
    );
  });

  // ---- Kiosk edit/delete/labels ---------------------------------------------

  const kioskDisplays = async (kiosk: { id: string; display_id: string | null }) => {
    const displays = await deps.repo.listDisplaysForKiosk(kiosk.id);
    if (!displays.length && kiosk.display_id) {
      const legacyDisplay = await deps.repo.getDisplayById(kiosk.display_id);
      if (legacyDisplay) displays.push(legacyDisplay);
    }
    return displays;
  };

  const kioskDisplayLayouts = async (kiosk: { id: string; display_id: string | null }) => {
    const rows = [];
    for (const display of await kioskDisplays(kiosk)) {
      const layouts = display.is_enabled ? await deps.repo.listLayoutsForDisplay(display.id) : [];
      rows.push({ display, layouts });
    }
    return rows;
  };

  app.get("/admin/kiosks/:id/displays/fragment", async (event) => {
    const kiosk = await deps.repo.getKioskById(getRouterParam(event, "id") ?? "");
    if (!kiosk) return new Response(null, { status: 404 });
    return htmlFragment(KioskDisplaysFragment(await kioskDisplayLayouts(kiosk)));
  });

  app.post("/admin/kiosks/:id/identify-displays/:action", async (event) => {
    const kiosk = await deps.repo.getKioskById(getRouterParam(event, "id") ?? "");
    if (!kiosk) return new Response(null, { status: 404 });
    const action = getRouterParam(event, "action");
    if (action !== "show" && action !== "hide") return new Response(null, { status: 400 });
    if (!kiosk.capabilities?.includes("identify-displays-v1")) {
      return htmlFragment("Update this kiosk to use display identification.");
    }

    const command = action === "show" ? {
      action,
      kiosk_name: kiosk.name,
      displays: (await kioskDisplays(kiosk)).map((display) => ({
        name: display.name,
        native_name: display.native_name,
        index: display.index,
      })),
    } : { action };
    try {
      const result = await getCoordinator().requestKiosk<{ visible_displays: number }>(
        kiosk.id, { type: "identify-displays", command }, 5_000,
      );
      if (action === "hide") return htmlFragment("Display identification hidden.");
      const count = result.visible_displays;
      if (!Number.isSafeInteger(count) || count < 0) return htmlFragment("The kiosk did not confirm display identification.");
      if (count === 0) return htmlFragment("No connected displays detected. Identification expires in 5 minutes.");
      return htmlFragment(`Started identification on ${count} ${count === 1 ? "display" : "displays"}. Hides automatically after 5 minutes.`);
    } catch {
      return htmlFragment("The kiosk did not respond. Check its connection and try again.");
    }
  });

  app.get("/admin/kiosks/:id", async (event) => {
    const user = event.context.user!;
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) return new Response(null, { status: 302, headers: { location: "/admin/kiosks" } });
    const kioskLabels = (await deps.repo.listKioskLabels(id)).map((kl) => ({
      label_id: kl.label_id,
      name: kl.name,
      role: kl.role,
    }));
    const displayLayouts = await kioskDisplayLayouts(kiosk);
    const localLayoutIds = [...new Set(displayLayouts.filter(({ display }) => display.is_enabled)
      .flatMap(({ layouts }) => layouts.map((layout) => layout.id)))];
    const localCameras = new Map((await deps.repo.camerasForLayoutIds(localLayoutIds)).map((camera) => [camera.id, camera]));
    for (const camera of await deps.repo.camerasForLabelIds((await deps.repo.bundleScope(id)).operateLabelIds)) {
      localCameras.set(camera.id, camera);
    }
    const gpioBindings = await deps.repo.listGpioBindings(id);
    const [firmwareReleases, osReleases] = await withDefaultTenant(deps.repo, currentTenantSchema(event), async () => Promise.all([
      deps.repo.listFirmwareReleases(),
      deps.repo.listOsUpdateReleases(),
    ]));
    return htmlPage(KioskEditPage({
      user: user.username,
      kiosk,
      labels: kioskLabels,
      allLabels: await deps.repo.listLabels(),
      displayLayouts,
      localCameras: [...localCameras.values()].filter((camera) => camera.type === "onvif"),
      gpioBindings,
      firmwareReleases,
      osReleases,
      simpleVmsSources: await listSimpleVmsSources(deps.repo, id),
    }));
  });

  // ---- GPIO bindings ----------------------------------------------------
  app.post("/admin/kiosks/:id/gpio", async (event) => {
    const kioskId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const pin = Number(body?.["pin"]);
    const direction = (body?.["direction"] ?? "in") === "out" ? "out" : "in";
    const pullRaw = body?.["pull"];
    const pull = pullRaw === "up" || pullRaw === "down" || pullRaw === "none" ? pullRaw : null;
    const edgeRaw = body?.["edge"];
    const edge = edgeRaw === "rising" || edgeRaw === "falling" || edgeRaw === "both" ? edgeRaw : null;
    const chip = (body?.["chip"] ?? "gpiochip0").trim() || "gpiochip0";
    const topic = (body?.["topic"] ?? "").trim();
    if (Number.isFinite(pin) && topic) {
      await deps.repo.createGpioBinding({
        kiosk_id: kioskId,
        chip,
        pin,
        direction,
        pull,
        edge,
        topic,
      });
      notifyKiosks();
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${kioskId}` } });
  });

  app.post("/admin/kiosks/:id/gpio/:bindingId/delete", async (event) => {
    const kioskId = (getRouterParam(event, "id") ?? "");
    const bindingId = (getRouterParam(event, "bindingId") ?? "");
    await deps.repo.deleteGpioBinding(bindingId);
    notifyKiosks();
    if (isHtmxRequest(event)) {
      // Row is swapped via hx-target="closest tr" hx-swap="outerHTML" — empty
      // response collapses the row out of the table.
      return htmlFragment("");
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${kioskId}` } });
  });

  app.post("/admin/kiosks/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const kiosk = await deps.repo.getKioskById(id);
    await deps.repo.updateKiosk(id, {
      name: body?.["name"],
      enabled: body?.["enabled"] === "1",
    } as any);
    if (kiosk?.managed_image && body?.["name"]) {
      const cfg = kiosk.managed_config_json ? JSON.parse(kiosk.managed_config_json) : {};
      const hostname = hostnameFromName(body["name"]);
      if (cfg?.hostname !== hostname) {
        await deps.repo.updateKiosk(id, {
          managed_config_json: JSON.stringify({ ...cfg, hostname }),
          managed_config_version: kiosk.managed_config_version + 1,
          managed_config_error: null,
        } as any);
      }
    }
    getCoordinator().notifyKioskBundleChanged(id);
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/operator-console", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) throw new Error("kiosk not found");
    const body = await readBody<Record<string, string>>(event);
    const enabled = body?.["operator_console_enabled"] === "1";
    const host = (body?.["operator_console_host"] ?? "").trim() || null;
    const port = Number(body?.["operator_console_port"] ?? "18443");
    if (enabled && !host) throw new Error("Operator Console requires a stable hostname or static IP");
    if (port !== 18443) throw new Error("Managed kiosk images expose the Operator Console on port 18443");

    const tools = (body?.["operator_tools"] ?? "").split(/\r?\n/).flatMap((line) => {
      const separator = line.indexOf("|");
      if (separator < 1) return [];
      const label = line.slice(0, separator).trim();
      const url = line.slice(separator + 1).trim();
      if (!label || !/^https?:\/\//i.test(url)) return [];
      return [{ label, url }];
    });

    await deps.repo.updateKiosk(id, {
      operator_console_enabled: enabled,
      operator_console_host: host,
      operator_console_port: port,
      operator_tools_json: JSON.stringify(tools),
    } as any);
    getCoordinator().notifyKioskBundleChanged(id);
    getCoordinator().sendToKiosk(id, { type: "operator-console-restart" });
    await audit(deps.repo, event as any, "kiosk.operator_console.update", {
      resource_type: "kiosk",
      resource_id: id,
      metadata: { enabled },
    });
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/operator-console/enroll", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const body = await readBody<Record<string, string>>(event);
    const name = (body?.["name"] ?? "Operator station").trim().slice(0, 128) || "Operator station";
    try {
      const response = await getCoordinator().requestKiosk<{
        ok?: boolean;
        code?: string;
        expires_at?: number;
        error?: string;
      }>(id, { type: "operator-enrollment-create", name }, 10_000);
      if (!response.ok || !response.code) throw new Error(response.error || "kiosk rejected enrollment");
      return htmlFragment(`<div class="alert alert-success"><strong>Station code:</strong> <code style="font-size:1.3rem;letter-spacing:.15rem">${escapeHtml(response.code)}</code><div style="font-size:.8rem;margin-top:.4rem">Single use; expires in 10 minutes.</div></div>`);
    } catch (err) {
      return htmlFragment(`<div class="alert alert-error">${escapeHtml((err as Error).message)}</div>`);
    }
  });

  const operatorStationsFragment = (kioskId: string, stations: Array<{ id: string; name: string; created_at: number; revoked: boolean }>) => {
    if (!stations.length) return `<div class="form-hint">No enrolled stations.</div>`;
    return stations.map((station) => `<div style="display:flex;align-items:center;gap:.5rem;padding:.45rem 0;border-bottom:1px solid #eee">
      <span style="flex:1"><strong>${escapeHtml(station.name)}</strong><br><small>${localTimeHtml(new Date(station.created_at * 1000).toISOString(), "full")}${station.revoked ? " · revoked" : ""}</small></span>
      ${station.revoked ? "" : `<form hx-post="/admin/kiosks/${encodeURIComponent(kioskId)}/operator-console/stations/${encodeURIComponent(station.id)}/revoke" hx-target="#operator-stations-${encodeURIComponent(kioskId)}" hx-swap="innerHTML"><button class="btn btn-danger" type="submit">Revoke</button></form>`}
    </div>`).join("");
  };

  const fetchOperatorStations = async (kioskId: string) => {
    const response = await getCoordinator().requestKiosk<{
      ok?: boolean;
      stations?: Array<{ id: string; name: string; created_at: number; revoked: boolean }>;
      error?: string;
    }>(kioskId, { type: "operator-stations-list" }, 10_000);
    if (!response.ok) throw new Error(response.error || "kiosk rejected station list");
    return response.stations ?? [];
  };

  app.get("/admin/kiosks/:id/operator-console/stations", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    try {
      return htmlFragment(operatorStationsFragment(id, await fetchOperatorStations(id)));
    } catch (err) {
      return htmlFragment(`<div class="alert alert-error">${escapeHtml((err as Error).message)}</div>`);
    }
  });

  app.post("/admin/kiosks/:id/operator-console/stations/:stationId/revoke", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const stationId = getRouterParam(event, "stationId") ?? "";
    try {
      const response = await getCoordinator().requestKiosk<{ ok?: boolean; error?: string }>(
        id,
        { type: "operator-station-revoke", station_id: stationId },
        10_000,
      );
      if (!response.ok) throw new Error(response.error || "kiosk rejected revocation");
      return htmlFragment(operatorStationsFragment(id, await fetchOperatorStations(id)));
    } catch (err) {
      return htmlFragment(`<div class="alert alert-error">${escapeHtml((err as Error).message)}</div>`);
    }
  });

  // Managed-image device config — admin pushes hostname/timezone/network/wifi
  // for kiosks running our pre-built Pi image. Builds a ManagedConfig object,
  // encrypts the wifi PSK with the cluster key (so it can be stored at rest
  // and delivered as ciphertext that the kiosk decrypts on-device with the
  // cluster key it received at pairing), then bumps managed_config_version
  // so the next heartbeat ships it to the kiosk.
  app.post("/admin/kiosks/:id/managed-config", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) throw new Error("kiosk not found");
    if (!kiosk.managed_image) throw new Error("kiosk is not running a managed image");
    const body = await readBody<Record<string, string>>(event);

    const trim = (v: string | undefined) => (v ?? "").trim();
    const cfg: Record<string, unknown> = {};
    const hostname = trim(body?.["hostname"]) || hostnameFromName(kiosk.name);
    if (hostname) cfg["hostname"] = hostname;
    const timezone = trim(body?.["timezone"]);
    if (timezone) cfg["timezone"] = timezone;

    const netMode = trim(body?.["network_mode"]);
    if (netMode === "dhcp" || netMode === "static") {
      const net: Record<string, unknown> = { mode: netMode };
      const iface = trim(body?.["network_interface"]);
      if (iface) net["interface"] = iface;
      if (netMode === "static") {
        const ipCidr = trim(body?.["network_ip_cidr"]);
        if (ipCidr) net["ip_cidr"] = ipCidr;
        const gw = trim(body?.["network_gateway"]);
        if (gw) net["gateway"] = gw;
        const dnsRaw = trim(body?.["network_dns"]);
        if (dnsRaw) {
          net["dns"] = dnsRaw.split(",").map((s) => s.trim()).filter(Boolean);
        }
      }
      const vlanRaw = trim(body?.["network_vlan_id"]);
      if (vlanRaw) {
        const vlanId = Number(vlanRaw);
        if (Number.isInteger(vlanId) && vlanId >= 1 && vlanId <= 4094) {
          net["vlan_id"] = vlanId;
        }
      }
      cfg["network"] = net;
    }

    // Wifi: load existing first so blank PSK = "keep current". Re-encrypt PSK
    // only when the operator actually typed one.
    const ssid = trim(body?.["wifi_ssid"]);
    const pskPlaintext = body?.["wifi_psk"] ?? "";
    if (ssid) {
      const prev = kiosk.managed_config_json ? JSON.parse(kiosk.managed_config_json) : null;
      let pskCiphertext: string | null = prev?.wifi?.psk_ciphertext ?? null;
      if (pskPlaintext) {
        pskCiphertext = deps.secrets.encryptString(pskPlaintext, CLUSTER_SECRET_CONTEXT);
      }
      if (pskCiphertext) {
        cfg["wifi"] = { ssid, psk_ciphertext: pskCiphertext };
      }
    }

    await deps.repo.updateKiosk(id, {
      managed_config_json: JSON.stringify(cfg),
      managed_config_version: kiosk.managed_config_version + 1,
      managed_config_error: null,
    } as any);

    await audit(deps.repo, event as any, "kiosk.managed_config.update", {
      resource_type: "kiosk",
      resource_id: String(id),
      metadata: { version: kiosk.managed_config_version + 1 },
    });

    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/windows-policy", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) throw new Error("kiosk not found");
    if (!kiosk.capabilities?.includes("windows")) throw new Error("kiosk is not a Windows client");
    const body = await readBody<Record<string, string>>(event);
    let prev: Record<string, unknown> = {};
    if (kiosk.managed_config_json) {
      try { prev = JSON.parse(kiosk.managed_config_json) as Record<string, unknown>; } catch { /* corrupt stored config: rebuild from form */ }
    }
    const selectedNames = parseList(body?.["selected_display_names"] ?? "");
    const cfg = {
      ...prev,
      windows_policy: {
        controls: {
          display_power: body?.["display_power"] === "1",
          host_sleep_wake: body?.["host_sleep_wake"] === "1",
          volume: body?.["volume"] === "1",
          host_reboot: body?.["host_reboot"] === "1",
          app_restart: body?.["app_restart"] === "1",
        },
        displays: {
          mode: body?.["display_mode"] === "selected" ? "selected" : "all",
          selected_display_names: selectedNames,
        },
      },
    };
    await deps.repo.updateKiosk(id, {
      managed_config_json: JSON.stringify(cfg),
      managed_config_version: kiosk.managed_config_version + 1,
      managed_config_error: null,
    });
    await audit(deps.repo, event as any, "kiosk.windows_policy.update", {
      resource_type: "kiosk",
      resource_id: String(id),
      metadata: { version: kiosk.managed_config_version + 1 },
    });
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/labels", async (event) => {
    const kioskId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const newLabel = (body?.["new_label"] ?? "").trim().toLowerCase();
    const role = body?.["role"] === "operate" ? "operate" : "consume";
    let labelId = body?.["label_id"] ? String(body["label_id"] ?? "") : null;

    if (newLabel) {
      const label = await deps.repo.ensureLabel(newLabel);
      labelId = label.id;
    }
    if (labelId) {
      await deps.repo.attachKioskLabel(kioskId, labelId, role);
      notifyKiosks();
    }
    if (isHtmxRequest(event)) {
      const kioskLabels = (await deps.repo.listKioskLabels(kioskId)).map((kl) => ({
        label_id: kl.label_id,
        name: kl.name,
        role: kl.role,
      }));
      return htmlFragment(renderKioskLabels(kioskId, kioskLabels, await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${kioskId}` } });
  });

  app.post("/admin/kiosks/:id/labels/remove", async (event) => {
    const kioskId = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const labelId = String(body?.["label_id"] ?? "");
    const role = body?.["role"] === "operate" ? "operate" : "consume";
    await deps.repo.detachKioskLabel(kioskId, labelId, role);
    notifyKiosks();
    if (isHtmxRequest(event)) {
      const kioskLabels = (await deps.repo.listKioskLabels(kioskId)).map((kl) => ({
        label_id: kl.label_id,
        name: kl.name,
        role: kl.role,
      }));
      return htmlFragment(renderKioskLabels(kioskId, kioskLabels, await deps.repo.listLabels()));
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${kioskId}` } });
  });

  app.post("/admin/kiosks/:id/delete", async (event) => {
    event.context.obs?.log.info("kiosk delete {id} by {user}", { id: getRouterParam(event, "id") ?? "?", user: event.context.user?.username ?? "unknown" });
    const id = (getRouterParam(event, "id") ?? "");
    for (const kioskId of await deps.repo.deleteKiosk(id)) getCoordinator().notifyKioskBundleChanged(kioskId);
    return new Response(null, { status: 302, headers: { location: "/admin/kiosks" } });
  });

  // ---- Kiosk debug (journal + terminal) pages ----------------------------
  // These are simple HTML pages that connect to the admin debug WS at
  // /ws/admin/debug/:kioskId and render output. The WS connection is
  // authenticated via the admin's API key.
  app.get("/admin/kiosks/:id/logs", async (event) => {
    if (!event.context.user?.totp_enabled) {
      return new Response("two-factor authentication is required for remote debug", { status: 403 });
    }
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) return new Response(null, { status: 302, headers: { location: "/admin/kiosks" } });
    if (!kioskDebugEnabled(kiosk)) {
      return htmlPage(`<html><body style="font-family:sans-serif;padding:2rem"><h2>Journal Logs Unavailable</h2><p>${escapeHtml(kioskDebugRequirement(kiosk))}</p><a href="/admin/kiosks/${encodeURIComponent(kiosk.id)}">Back to kiosk</a></body></html>`);
    }
    const user = event.context.user!;
    // Get or create an API key for the WS connection.
    // WS auth: browser sends session cookie automatically on WS upgrade.
    // Coordinator WS endpoint validates via resolveSession.
    return debugHtmlPage(`<html><head><title>Logs: ${escapeHtml(kiosk.name)}</title>
      <style>body{margin:0;background:#111;color:#0f0;font-family:monospace;font-size:13px;padding:1rem}
      pre{white-space:pre-wrap;word-break:break-all}
      .controls{margin-bottom:1rem}
      button{background:#333;color:#fff;border:1px solid #555;padding:4px 12px;cursor:pointer;margin-right:8px}
      </style></head><body>
      <div class="controls">
        <a href="/admin/kiosks/${encodeURIComponent(kiosk.id)}" style="color:#0f0">← ${escapeHtml(kiosk.name)}</a>
        <button id="btn-start">Start streaming</button>
        <button id="btn-stop">Stop</button>
        <button id="btn-clear">Clear</button>
      </div>
      <pre id="log"></pre>
      <script>
      (function(){
        var log=document.getElementById('log');
        var ws;
        function connect(){
          // WS to coordinator — proxied through Angie at /ws/admin/debug/:id
          var proto=location.protocol==='https:'?'wss:':'ws:';
          ws=new WebSocket(proto+'//'+location.host+'/admin/ws/debug/${encodeURIComponent(kiosk.id)}');
          ws.onmessage=function(e){
            try{var m=JSON.parse(e.data);
              if(m.type==='journal-line'){log.textContent+=m.line+'\\n';log.scrollTop=log.scrollHeight;}
            }catch{}
          };
          ws.onclose=function(){setTimeout(connect,3000)};
        }
        document.getElementById('btn-start').onclick=function(){
          if(ws&&ws.readyState===1)ws.send(JSON.stringify({type:'journal-start'}));
        };
        document.getElementById('btn-stop').onclick=function(){
          if(ws&&ws.readyState===1)ws.send(JSON.stringify({type:'journal-stop'}));
        };
        document.getElementById('btn-clear').onclick=function(){log.textContent='';};
        connect();
      })();
      </script></body></html>`);
  });

  app.get("/admin/kiosks/:id/terminal", async (event) => {
    if (!event.context.user?.totp_enabled) {
      return new Response("two-factor authentication is required for remote debug", { status: 403 });
    }
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) return new Response(null, { status: 302, headers: { location: "/admin/kiosks" } });
    if (!kioskDebugEnabled(kiosk)) {
      return htmlPage(`<html><body style="font-family:sans-serif;padding:2rem"><h2>Terminal Unavailable</h2><p>${escapeHtml(kioskDebugRequirement(kiosk))}</p><a href="/admin/kiosks/${encodeURIComponent(kiosk.id)}">Back to kiosk</a></body></html>`);
    }
    // WS auth: browser sends session cookie automatically on WS upgrade.
    // Coordinator WS endpoint validates via resolveSession.
    return debugHtmlPage(`<html><head><title>Terminal: ${escapeHtml(kiosk.name)}</title>
      <style>
        body{margin:0;background:#1a1a1a;color:#e0e0e0;font-family:'Cascadia Code','Fira Code',monospace;font-size:13px;padding:1rem}
        #term{height:calc(100vh - 100px);overflow-y:auto;background:#0d0d0d;padding:12px;border:1px solid #333;border-radius:4px}
        .line{margin:0;white-space:pre-wrap;word-break:break-all;line-height:1.5}
        .prompt{color:#5faf5f}
        .cmd{color:#fff}
        .output{color:#b0b0b0}
        .controls{margin-bottom:0.75rem;display:flex;gap:8px;align-items:center}
        button{background:#333;color:#fff;border:1px solid #555;padding:4px 12px;cursor:pointer;border-radius:3px}
        button:hover{background:#444}
        input{background:#222;color:#fff;border:1px solid #555;padding:4px 8px;font-family:inherit;border-radius:3px}
        #code-input{width:180px}
        .status{color:#666;font-size:11px;margin-left:12px}
        .cmd-line{display:flex;align-items:center;margin-top:4px;background:#0d0d0d;border:1px solid #333;border-radius:4px;padding:4px 8px}
        .cmd-line .prompt-label{color:#5faf5f;margin-right:8px;white-space:nowrap}
        .cmd-line input{flex:1;background:transparent;border:none;color:#fff;outline:none;font-family:inherit;font-size:13px;padding:2px 0}
      </style></head><body>
      <div class="controls">
        <a href="/admin/kiosks/${encodeURIComponent(kiosk.id)}" style="color:#5fafff;text-decoration:none">← ${escapeHtml(kiosk.name)}</a>
        <button id="btn-request">Request Terminal</button>
        <input id="code-input" placeholder="Enter code from screen" style="display:none" />
        <button id="btn-auth" style="display:none">Auth</button>
        <span class="status" id="status">Disconnected</span>
      </div>
      <div id="term"></div>
      <div class="cmd-line" id="cmd-row" style="display:none">
        <span class="prompt-label" id="prompt-label">$</span>
        <input id="cmd-input" placeholder="" autofocus />
      </div>
      <script>
      (function(){
        var term=document.getElementById('term'),status=document.getElementById('status');
        var codeInput=document.getElementById('code-input'),authBtn=document.getElementById('btn-auth');
        var cmdInput=document.getElementById('cmd-input'),cmdRow=document.getElementById('cmd-row');
        var promptLabel=document.getElementById('prompt-label');
        var ws,cwd='~',outputBuf='';

        function appendOutput(){
          if(!outputBuf)return;
          var div=document.createElement('div');
          div.className='line output';
          div.textContent=outputBuf;
          term.appendChild(div);
          outputBuf='';
          term.scrollTop=term.scrollHeight;
        }

        function appendCmd(cmd){
          appendOutput();
          var div=document.createElement('div');
          div.className='line';
          var p=document.createElement('span');
          p.className='prompt';
          p.textContent=cwd+'$ ';
          var c=document.createElement('span');
          c.className='cmd';
          c.textContent=cmd;
          div.appendChild(p);
          div.appendChild(c);
          term.appendChild(div);
          term.scrollTop=term.scrollHeight;
        }

        function connect(){
          var proto=location.protocol==='https:'?'wss:':'ws:';
          ws=new WebSocket(proto+'//'+location.host+'/admin/ws/debug/${encodeURIComponent(kiosk.id)}');
          ws.onopen=function(){status.textContent='Connected';};
          ws.onmessage=function(e){
            try{var m=JSON.parse(e.data);
              if(m.type==='terminal-challenge'){
                codeInput.style.display='';authBtn.style.display='';codeInput.focus();
                var ttl=60;
                status.textContent='Enter code ('+ttl+'s remaining)';
                if(window._authTimer)clearInterval(window._authTimer);
                window._authTimer=setInterval(function(){
                  ttl--;
                  if(ttl<=0){clearInterval(window._authTimer);status.textContent='Code expired';codeInput.style.display='none';authBtn.style.display='none';return;}
                  status.textContent='Enter code ('+ttl+'s remaining)';
                },1000);
              }else if(m.type==='terminal-granted'){
                if(window._authTimer)clearInterval(window._authTimer);
                status.textContent='Terminal active';
                codeInput.style.display='none';authBtn.style.display='none';
                cmdRow.style.display='flex';cmdInput.focus();
                // Get initial pwd
                ws.send(JSON.stringify({type:'terminal-data',data:btoa('pwd\\n')}));
              }else if(m.type==='terminal-denied'){
                if(window._authTimer)clearInterval(window._authTimer);
                status.textContent='Denied: '+(m.reason||'unknown');
              }else if(m.type==='terminal-data'){
                var bytes=atob(m.data);
                outputBuf+=bytes;
                // Try to detect pwd from output (last non-empty line after command)
                var lines=outputBuf.split('\\n');
                for(var i=lines.length-1;i>=0;i--){
                  var l=lines[i].trim();
                  if(l&&l.startsWith('/')){cwd=l.replace(/^\\/home\\/bfkiosk/,'~');break;}
                }
                // Flush to display
                appendOutput();
                promptLabel.textContent=cwd+'$ ';
              }
            }catch{}
          };
          ws.onclose=function(){status.textContent='Disconnected';setTimeout(connect,3000)};
        }
        document.getElementById('btn-request').onclick=function(){
          if(ws&&ws.readyState===1)ws.send(JSON.stringify({type:'terminal-request'}));
          status.textContent='Requesting...';
        };
        authBtn.onclick=function(){
          if(ws&&ws.readyState===1)ws.send(JSON.stringify({type:'terminal-auth',code:codeInput.value.toUpperCase()}));
        };
        codeInput.onkeydown=function(e){
          if(e.key==='Enter')authBtn.click();
        };
        cmdInput.onkeydown=function(e){
          if(e.key==='Enter'&&cmdInput.value){
            var cmd=cmdInput.value;
            appendCmd(cmd);
            ws.send(JSON.stringify({type:'terminal-data',data:btoa(cmd+'\\n')}));
            // After each command, get pwd for prompt update
            setTimeout(function(){
              ws.send(JSON.stringify({type:'terminal-data',data:btoa('pwd\\n')}));
            },200);
            cmdInput.value='';
          }
        };
        connect();
      })();
      </script></body></html>`);
  });

  // ---- Layout switch ----------------------------------------------------
  const emitLayoutChanged = async (event: any, displayId: string | null, kioskId: string | null, layoutId: string) => {
    const layout = await deps.repo.getLayoutById(layoutId);
    deps.nodered.forward(
      "layout.changed",
      {
        display_id: displayId,
        kiosk_id: kioskId,
        layout_id: layoutId,
        layout_name: layout?.name ?? null,
        source: "server",
      },
      noderedTenant(event),
    );
  };

  const displayLayoutSwitch = async (event: any) => {
    const displayId = (getRouterParam(event, "displayId") ?? "");
    let layoutId = getRouterParam(event, "layoutId") ?? "";
    if (!layoutId) {
      const body = await readBody<Record<string, string>>(event);
      layoutId = String(body?.["layout_id"] ?? "");
    }
    if (displayId && layoutId) {
      const display = await deps.repo.getDisplayById(displayId);
      const attached = await deps.repo.listLayoutsForDisplay(displayId);
      const isAttached = attached.some((l) => l.id === layoutId);
      if (display?.kiosk_id && display.is_enabled && isAttached) {
        getCoordinator().sendToKiosk(display.kiosk_id, {
          type: "layout-switch",
          display_id: displayId,
          layout_id: layoutId,
        });
        await emitLayoutChanged(event, displayId, display.kiosk_id, layoutId);
      }
    }
    return new Response(null, { status: 302, headers: { location: `/admin/displays/${displayId}` } });
  };
  app.post("/admin/displays/:displayId/layout", displayLayoutSwitch);
  app.post("/admin/displays/:displayId/layout/:layoutId", displayLayoutSwitch);

  const sendPowerCommand = async (kioskId: string, state: "on" | "standby", displayId?: string) => {
    const kiosk = await deps.repo.getKioskById(kioskId);
    if (!kiosk) return Response.json({ error: "Kiosk not found" }, { status: 404 });
    if (isAndroidViewer(kiosk)) {
      if (!supportsAndroidStandby(kiosk)) return Response.json({ error: "Update the Android viewer to enable standby/wake" }, { status: 409 });
      const displays = (await deps.repo.listDisplaysForKiosk(kioskId)).filter((display) => display.is_enabled);
      if (displays.length !== 1 || (displayId !== undefined && displayId !== displays[0]!.id)) {
        return Response.json({ error: "Power target is not the Android viewer's assigned display" }, { status: 409 });
      }
      displayId = displays[0]!.id;
    }
    if (!kiosk.enabled) return Response.json({ error: "Kiosk is disabled" }, { status: 409 });
    // Carry the command's targets through delivery. Re-reading assignment after
    // the write could report a power change for an untouched replacement display.
    const displayIds = displayId ? [displayId] : (await deps.repo.listDisplaysForKiosk(kioskId)).map((display) => display.id);
    const sent = await getCoordinator().sendPowerToKiosk(kioskId, {
      type: state === "on" ? "wake" : "standby",
      ...(displayId ? { display_id: displayId } : {}),
    });
    if (!sent) return Response.json({ error: "Power command could not be delivered" }, { status: 409 });
    return { displayIds };
  };

  const displayPower = async (event: any, state: "on" | "standby") => {
    const id = (getRouterParam(event, "id") ?? "");
    const display = await deps.repo.getDisplayById(id);
    if (!display) return Response.json({ error: "Display not found" }, { status: 404 });
    if (!display.kiosk_id) return Response.json({ error: "Display has no kiosk" }, { status: 409 });
    return withPowerStateLock(display.kiosk_id, async () => {
    const result = await sendPowerCommand(display.kiosk_id!, state, id);
    if (result instanceof Response) return result;
    await deps.repo.updateDisplay(id, {
      actual_power_state: state === "on" ? "awake" : "standby",
      actual_power_state_at: new Date().toISOString(),
    } as any);
    deps.nodered.forward(
      "display.power.changed",
      {
        display_id: id,
        kiosk_id: display.kiosk_id,
        state,
        source: "server",
      },
      noderedTenant(event),
    );
    return new Response(null, { status: 302, headers: { location: `/admin/displays/${id}` } });
    });
  };
  app.post("/admin/displays/:id/power/standby", (event) => displayPower(event, "standby"));
  app.post("/admin/displays/:id/power/wake", (event) => displayPower(event, "on"));

  // Node-RED embedded page
  app.get("/admin/nodered", async (event) => {
    const user = event.context.user!;
    return htmlPage(NoderedEmbedPage({ user: user.username }));
  });

  // ---- CEC power commands -----------------------------------------------
  const emitDisplayPower = async (event: any, kioskId: string, state: "on" | "standby", displayIds: readonly string[]) => {
    const displayId = displayIds[0] ?? null;
    const actual = state === "on" ? "awake" : "standby";
    const at = new Date().toISOString();
    for (const targetId of displayIds) {
      await deps.repo.updateDisplay(targetId, {
        actual_power_state: actual,
        actual_power_state_at: at,
      } as any);
    }
    deps.nodered.forward(
      "display.power.changed",
      {
        display_id: displayId,
        kiosk_id: kioskId,
        state,
        source: "server",
      },
      noderedTenant(event),
    );
  };

  app.post("/admin/kiosks/:id/power/standby", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    return withPowerStateLock(id, async () => {
    const result = await sendPowerCommand(id, "standby");
    if (result instanceof Response) return result;
    await emitDisplayPower(event, id, "standby", result.displayIds);
    await audit(deps.repo, event as any, "display.standby", { resource_type: "kiosk", resource_id: id });
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
    });
  });

  app.post("/admin/kiosks/:id/power/wake", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    return withPowerStateLock(id, async () => {
    const result = await sendPowerCommand(id, "on");
    if (result instanceof Response) return result;
    await emitDisplayPower(event, id, "on", result.displayIds);
    await audit(deps.repo, event as any, "display.wake", { resource_type: "kiosk", resource_id: id });
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
    });
  });

  app.post("/admin/kiosks/:id/tailscale", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = await readBody<Record<string, string>>(event);
    const authKey = (body?.["auth_key"] ?? "").trim();
    if (authKey) {
      getCoordinator().sendToKiosk(id, { type: "tailscale-auth", auth_key: authKey });
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/reboot", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    if (isAndroidViewer(await deps.repo.getKioskById(id))) {
      return Response.json({ error: "Reboot is not supported by Android viewers" }, { status: 409 });
    }
    getCoordinator().sendToKiosk(id, { type: "reboot" });
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/local-key/rotate", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    try {
      const response = await getCoordinator().requestKiosk<{
        ok?: boolean;
        local_key?: string;
      }>(id, { type: "rotate-local-key" }, 10_000);
      if (response.ok && response.local_key) {
        await deps.repo.updateKiosk(id, { local_key: response.local_key } as any);
      }
    } catch {
      // Kiosk offline or rotation failed; leave the existing key untouched.
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  app.post("/admin/kiosks/:id/volume", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    if (isAndroidViewer(await deps.repo.getKioskById(id))) {
      return Response.json({ error: "Audio control is not supported by Android viewers" }, { status: 409 });
    }
    const body = await readBody<Record<string, string>>(event);
    const action = body?.["action"];
    const vol = Math.max(0, Math.min(100, Number(body?.["volume"]) || 0));
    if (action === "mute") {
      getCoordinator().sendToKiosk(id, { type: "volume-mute", muted: true });
    } else if (action === "unmute") {
      getCoordinator().sendToKiosk(id, { type: "volume-mute", muted: false });
    } else if (action === "output") {
      getCoordinator().sendToKiosk(id, { type: "audio-output", output_id: body?.["output_id"] ?? "" });
    } else if (action === "save_default") {
      await deps.repo.updateKiosk(id, { audio_default_volume_percent: vol } as any);
      getCoordinator().sendToKiosk(id, { type: "volume-set", volume: vol });
    } else {
      getCoordinator().sendToKiosk(id, { type: "volume-set", volume: vol });
    }
    return new Response(null, { status: 302, headers: { location: `/admin/kiosks/${id}` } });
  });

  // ---- Settings page ----------------------------------------------------------

  app.get("/admin/settings", async () => {
    const cloudAccounts = await deps.repo.listCloudAccounts();
    const ablesignAccounts = await deps.repo.listAbleSignAccounts();
    const updateSchedule = normalizeUpdateSchedule(await deps.repo.getSetupExtra("update_schedule"));
    return htmlPage(SettingsPage({ cloudAccounts, ablesignAccounts, updateSchedule, layouts: (await deps.repo.listLayouts()).filter(l => !l.simple_vms_source_id), displayDefaults: await deps.repo.getDisplayDefaults() }));
  });

  app.post("/admin/settings/display-defaults", async (event) => {
    const body = await readBody<Record<string, FormValue>>(event);
    const raw = body?.["layout_ids"];
    const layoutIds = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map(String))];
    const defaultLayoutId = String(body?.["default_layout_id"] ?? "") || null;
    const existing = new Set((await deps.repo.listLayouts()).filter(l => !l.simple_vms_source_id).map(l => l.id));
    const { autoAssignAll } = await deps.repo.getDisplayDefaults();
    const assigned = autoAssignAll ? [...existing] : layoutIds;
    if (assigned.some(id => !existing.has(id)) || (defaultLayoutId && !assigned.includes(defaultLayoutId))) {
      return new Response("Default layout must be selected from the assigned layouts", { status: 400 });
    }
    await deps.repo.setSetupExtra("display_defaults", { layoutIds: assigned, defaultLayoutId, ...(autoAssignAll ? { autoAssignAll } : {}) });
    return new Response(null, { status: 302, headers: { location: "/admin/settings" } });
  });

  app.post("/admin/settings/update-schedule", async (event) => {
    const body = await readBody<Record<string, FormValue>>(event);
    const updateSchedule = parseUpdateScheduleForm(body ?? {});
    await deps.repo.setSetupExtra("update_schedule", updateSchedule);
    return new Response(null, { status: 302, headers: { location: "/admin/settings" } });
  });

  // ---- Tenant switcher fragment (htmx) ----------------------------------------
  app.get("/admin/_tenant_switcher", async (event) => {
    const tenants = await visibleTenants(deps.repo, deps.enableDemoTenant);
    if (tenants.length <= 1) return new Response("", { headers: { "content-type": "text/html" } });
    const current = (event.context as any).tenant?.slug ?? "default";
    const options = tenants.map((t: any) =>
      `<option value="${t.slug as string}"${t.slug === current ? " selected" : ""}>${t.name as string}</option>`
    ).join("");
    const html = `<form method="post" action="/admin/tenants/switch" style="padding:0.5rem 1rem">
      <label style="font-size:0.75rem; color:#888; display:block; margin-bottom:0.25rem">Tenant</label>
      <select name="tenant_slug" style="width:100%; font-size:0.8rem; padding:0.25rem" onchange="this.form.submit()">${options}</select>
    </form>
    <script>
      document.querySelectorAll('[data-core-only="true"]').forEach(function (el) {
        el.style.display = ${JSON.stringify(current === "default" ? "" : "none")};
      });
    </script>`;
    return new Response(html, { headers: { "content-type": "text/html" } });
  });

  // ---- JSON API (admin scope) — used by Node-RED bf-* nodes ---------------
  //
  // All payloads run through `stripSecrets` so credential-bearing fields
  // (key_hash, onvif_password, totp_secret_encrypted, etc.) never leak to
  // automation clients. List shapes are kept thin (id/name/type/enabled +
  // labels where useful); detail shapes return the full row minus secrets.

  app.get("/api/admin/cameras", async (_event) => {
    const cameras = await deps.repo.listCameras();
    const payload = [];
    for (const c of cameras) {
      payload.push({
        id: c.id,
        name: c.name,
        type: c.type,
        enabled: c.enabled,
        labels: await deps.repo.cameraLabelNames(c.id),
      });
    }
    return jsonResponse({ cameras: payload });
  });

  app.get("/api/admin/cameras/:id/proxy", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const cam = await deps.repo.getCameraById(id);
    if (!cam) return jsonResponse({ error: "not_found" }, 404);
    const url = new URL(event.req.url, "http://localhost");
    const path = normalizeCameraProxyPath(url.searchParams.get("path") ?? "");
    if (!path) return jsonResponse({ error: "path_required" }, 400);

    const requestedKioskId = url.searchParams.get("kiosk_id")?.trim() || "";
    const candidates = requestedKioskId
      ? (await deps.repo.listKiosksWithCameraInBundle(id)).filter((k) => k.id === requestedKioskId)
      : await deps.repo.listKiosksWithCameraInBundle(id);
    const STALE_MS = 2 * 60 * 1000;
    const now = Date.now();
    let lastError = "no connected kiosk has this camera";
    for (const k of candidates) {
      if (k.last_seen_at && now - new Date(k.last_seen_at).getTime() > STALE_MS) continue;
      try {
        const response = await getCoordinator().requestKiosk<{
          type?: string;
          request_id?: string;
          status?: number;
          content_type?: string;
          body_b64?: string;
          error?: string;
        }>(k.id, {
          type: "camera-proxy-request",
          camera_id: id,
          path,
          timeout_ms: 8000,
        }, 11000);
        const status = Number(response.status ?? 0);
        if (response.error) {
          lastError = response.error;
          continue;
        }
        if (status < 200 || status >= 300 || !response.body_b64) {
          lastError = `camera proxy HTTP ${String(status || 0)}`;
          continue;
        }
        const body = Buffer.from(response.body_b64, "base64");
        return new Response(new Uint8Array(body), {
          status,
          headers: {
            "content-type": safeProxyContentType(response.content_type),
            "cache-control": "no-store",
            "x-bf-camera-proxy-source": `kiosk:${String(k.id)}`,
          },
        });
      } catch (err) {
        lastError = (err as Error).message || lastError;
      }
    }
    return jsonResponse({ error: "proxy_failed", message: lastError }, 502);
  });

  app.get("/api/admin/cameras/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const cam = await deps.repo.getCameraById(id);
    if (!cam) return jsonResponse({ error: "not_found" }, 404);
    const streams = await deps.repo.listCameraStreams(id);
    return jsonResponse({
      camera: { ...cam, labels: await deps.repo.cameraLabelNames(id), streams },
    });
  });

  app.get("/api/admin/displays", async (_event) => {
    const displays = await deps.repo.listDisplays();
    return jsonResponse({ displays });
  });

  app.get("/api/admin/displays/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const display = await deps.repo.getDisplayById(id);
    if (!display) return jsonResponse({ error: "not_found" }, 404);
    const attachedLayouts = await deps.repo.listLayoutsForDisplay(id);
    return jsonResponse({ display: { ...display, attached_layouts: attachedLayouts } });
  });

  app.post("/api/displays/:id/focus", async (event) => {
    const id = getRouterParam(event, "id") ?? "";
    const display = await deps.repo.getDisplayById(id);
    if (!display?.kiosk_id) return jsonResponse({ error: "display_not_found" }, 404);
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const cameraId = String(body["camera_id"] ?? "").trim();
    const stream = String(body["stream"] ?? "auto");
    const duration = body["duration_seconds"] == null ? null : Number(body["duration_seconds"]);
    const target = body["target"] && typeof body["target"] === "object"
      ? body["target"] as Record<string, unknown>
      : {};
    if (!cameraId || !["main", "sub", "auto"].includes(stream)) {
      return jsonResponse({ error: "invalid_focus" }, 400);
    }
    if (duration != null && ![30, 60, 120].includes(duration)) {
      return jsonResponse({ error: "invalid_duration" }, 400);
    }
    const sent = getCoordinator().sendToKiosk(display.kiosk_id, {
      type: "operator-focus",
      display_id: id,
      camera_id: cameraId,
      stream,
      fullscreen: target["kind"] === "fullscreen",
      cell_id: target["cell_id"] ?? null,
      duration_seconds: duration,
    }, false);
    return sent ? jsonResponse({ ok: true }, 202) : jsonResponse({ error: "kiosk_offline" }, 503);
  });

  for (const [path, type] of [["clear", "operator-clear"], ["restore", "operator-restore"]] as const) {
    app.post(`/api/displays/:id/${path}`, async (event) => {
      const id = getRouterParam(event, "id") ?? "";
      const display = await deps.repo.getDisplayById(id);
      if (!display?.kiosk_id) return jsonResponse({ error: "display_not_found" }, 404);
      const sent = getCoordinator().sendToKiosk(display.kiosk_id, { type, display_id: id }, false);
      return sent ? jsonResponse({ ok: true }, 202) : jsonResponse({ error: "kiosk_offline" }, 503);
    });
  }

  app.get("/api/admin/kiosks", async (_event) => {
    const kiosks = await deps.repo.listKiosks();
    const now = Date.now();
    const payload = kiosks.map((k) => ({
      id: k.id,
      name: k.name,
      enabled: k.enabled,
      hardware_model: k.hardware_model,
      last_seen_at: k.last_seen_at,
      online: k.last_seen_at
        ? now - new Date(k.last_seen_at).getTime() < 5 * 60 * 1000
        : false,
      cpu_temp_c: k.cpu_temp_c,
      fan_rpm: k.fan_rpm,
      fan_pwm: k.fan_pwm,
    }));
    return jsonResponse({ kiosks: payload });
  });

  app.get("/api/admin/kiosks/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) return jsonResponse({ error: "not_found" }, 404);
    const displays = await deps.repo.listDisplaysForKiosk(id);
    const labels = (await deps.repo.listKioskLabels(id)).map((kl) => ({
      label_id: kl.label_id,
      name: kl.name,
      role: kl.role,
    }));
    return jsonResponse({ kiosk: { ...kiosk, displays, labels } });
  });

  app.get("/api/admin/layouts", async (_event) => {
    const layouts = await deps.repo.listLayouts();
    return jsonResponse({ layouts });
  });

  app.get("/api/admin/layouts/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const layout = await deps.repo.getLayoutById(id);
    if (!layout) return jsonResponse({ error: "not_found" }, 404);
    const cells = await deps.repo.layoutCells(id);
    const displays = await deps.repo.listDisplaysForLayout(id);
    return jsonResponse({ layout: { ...layout, cells, displays } });
  });

  app.get("/api/admin/entities", async (_event) => {
    const entities = await deps.repo.listEntities();
    return jsonResponse({ entities });
  });

  app.get("/api/admin/entities/:id", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const entity = await deps.repo.getEntityById(id);
    if (!entity) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse({ entity });
  });

  // ---- JSON mutation API — used by Node-RED bf-config-set node ------------
  //
  // Body shape: { value: <new value> } — keeps the wire format uniform
  // across all set ops. Returns the post-mutation entity.

  app.post("/api/admin/displays/:id/default-layout", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const raw = body["value"] ?? body["default_layout_id"];
    const layoutId = raw == null || raw === "" ? null : String(raw);
    if (raw != null && raw !== "" && !layoutId) {
      return jsonResponse({ error: "invalid_value" }, 400);
    }
    if (layoutId != null) {
      const attached = await deps.repo.listLayoutsForDisplay(id);
      if (!attached.some((l) => l.id === layoutId)) {
        return jsonResponse({ error: "layout_not_attached" }, 400);
      }
    }
    await deps.repo.updateDisplay(id, { default_layout_id: layoutId } as any);
    notifyKiosks();
    const display = await deps.repo.getDisplayById(id);
    return jsonResponse({ display });
  });

  app.post("/api/admin/kiosks/:id/enabled", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const enabled = Boolean(body["value"] ?? body["enabled"]);
    await deps.repo.updateKiosk(id, { enabled } as any);
    const kiosk = await deps.repo.getKioskById(id);
    if (!kiosk) return jsonResponse({ error: "not_found" }, 404);
    getCoordinator().notifyKioskBundleChanged(id);
    return jsonResponse({ kiosk });
  });

  app.post("/api/admin/cameras/:id/enabled", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const enabled = Boolean(body["value"] ?? body["enabled"]);
    await deps.repo.updateCamera(id, { enabled } as any);
    notifyKiosks();
    deps.nodered.forward(
      "camera.changed",
      { camera_id: id, event: "updated", source: "server" },
      noderedTenant(event),
    );
    const camera = await deps.repo.getCameraById(id);
    if (!camera) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse({ camera });
  });

  app.post("/api/admin/cameras/:id/onvif", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const camera = await deps.repo.getCameraById(id);
    if (!camera) {
      return jsonResponse({ ok: false, error: { code: "not_found", message: "camera not found" } }, 404);
    }
    if (!camera.onvif_host) {
      return jsonResponse({
        ok: false,
        error: { code: "invalid_camera", message: "camera does not have ONVIF connection details" },
      }, 400);
    }

    const bodyRaw = (await readBody<Record<string, unknown>>(event)) ?? {};
    const body = bodyRaw as Partial<OnvifActionRequest>;
    const action = typeof body.action === "string" ? body.action : null;
    if (!action) {
      return jsonResponse({ ok: false, error: { code: "invalid_params", message: "action is required" } }, 400);
    }

    const ownerKioskId = (await deps.repo.getActiveOnvifOwners()).get(id) ?? null;
    const executor = ownerKioskId ? { kind: "kiosk", id: ownerKioskId } : { kind: "server" };

    try {
      const result = ownerKioskId
        ? await (async () => {
          const response = await kioskOnvifActionRequest(ownerKioskId)(id, {
            action: action as any,
            params: body.params ?? {},
          }, 8000);
          if (!response.ok) {
            return jsonResponse({
              ok: false,
              error: {
                code: response.error?.code ?? "executor_unavailable",
                message: response.error?.message ?? "kiosk ONVIF action failed",
                details: {
                  executorTried: `kiosk:${ownerKioskId}`,
                  ...(response.error?.details ?? {}),
                },
              },
            }, response.error?.code === "invalid_params" || response.error?.code === "unsupported_action" || response.error?.code === "unsupported_capability" ? 400 : 502);
          }
          return response.result;
        })()
        : await onvifPerformAction({
          host: camera.onvif_host,
          port: camera.onvif_port ?? 80,
          username: camera.onvif_username ?? "",
          password: camera.onvif_password ?? "",
          action: action as any,
          params: body.params ?? {},
        });

      if (result instanceof Response) return result;
      return jsonResponse({ ok: true, executor, action, result });
    } catch (err) {
      if (err instanceof OnvifActionException) {
        return jsonResponse({
          ok: false,
          error: {
            ...err.error,
            details: {
              executorTried: ownerKioskId ? `kiosk:${ownerKioskId}` : "server",
              ...(err.error.details ?? {}),
            },
          },
        }, err.error.code === "invalid_params" || err.error.code === "unsupported_action" || err.error.code === "unsupported_capability" ? 400 : 502);
      }
      return jsonResponse({
        ok: false,
        error: {
          code: ownerKioskId ? "executor_unavailable" : "camera_unreachable",
          message: err instanceof Error ? err.message : String(err),
          details: {
            executorTried: ownerKioskId ? `kiosk:${ownerKioskId}` : "server",
          },
        },
      }, 502);
    }
  });

  app.post("/api/admin/layouts/:id/priority", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const value = String(body["value"] ?? body["priority"] ?? "").toLowerCase();
    if (value !== "hot" && value !== "normal" && value !== "cold") {
      return jsonResponse({ error: "invalid_priority" }, 400);
    }
    await deps.repo.updateLayout(id, { priority: value } as any);
    notifyKiosks();
    const layout = await deps.repo.getLayoutById(id);
    if (!layout) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse({ layout });
  });

  app.post("/api/admin/entities/:id/name", async (event) => {
    const id = (getRouterParam(event, "id") ?? "");
    const body = (await readBody<Record<string, unknown>>(event)) ?? {};
    const name = String(body["value"] ?? body["name"] ?? "").trim();
    if (!name || name.length > 128) {
      return jsonResponse({ error: "invalid_name" }, 400);
    }
    const existing = await deps.repo.getEntityByName(name);
    if (existing && existing.id !== id) {
      return jsonResponse({ error: "name_in_use" }, 400);
    }
    await deps.repo.updateEntity(id, { name });
    notifyKiosks();
    const entity = await deps.repo.getEntityById(id);
    if (!entity) return jsonResponse({ error: "not_found" }, 404);
    return jsonResponse({ entity });
  });

  // ---- Dashboard entity sync — pull tabs from Node-RED, mirror as entities --
  app.post("/admin/entities/sync-dashboards", async (event) => {
    const result = await syncDashboardsFromNodered(deps, event.context.tenant?.id ?? "default");
    if (isHtmxRequest(event)) {
      return htmlFragment(
        `<div class="flash flash-success">Synced: +${String(result.added)} added, ${String(result.updated)} updated, ${String(result.total)} total, ${String(result.unavailable)} unavailable.</div>`,
      );
    }
    return new Response(null, { status: 302, headers: { location: "/admin/entities" } });
  });
}

/**
 * Pull dashboard tabs from the Node-RED runtime and mirror them as `dashboard`
 * entities. Idempotent: existing entities matched by dashboard_id get name
 * updates, new tabs get inserted. Tabs that no longer exist are NOT auto-
 * deleted — admins might still be using a stale layout cell that points to one,
 * and dashboards are cheap to leave around.
 */
export async function syncDashboardsFromNodered(
  deps: AdminDeps,
  tenantId: string,
): Promise<{ added: number; updated: number; total: number; unavailable: number; unavailableDashboardIds: string[] }> {
  const tabs = await deps.nodered.listDashboards(tenantId);
  let added = 0;
  let updated = 0;
  let unavailable = 0;
  const unavailableDashboardIds: string[] = [];
  for (const tab of tabs) {
    const existing = await deps.repo.getEntityForDashboard(tab.id);
    if (existing) {
      if (existing.name !== tab.name) {
        // Avoid name collisions with non-dashboard entities of the same name.
        const collision = await deps.repo.getEntityByName(tab.name);
        const safeName = collision && collision.id !== existing.id
          ? `${tab.name} (dash ${tab.id.slice(0, 6)})`
          : tab.name;
        await deps.repo.updateEntity(existing.id, { name: safeName });
        updated += 1;
      }
      continue;
    }
    // New dashboard tab — insert.
    let name = tab.name || `Dashboard ${tab.id.slice(0, 6)}`;
    if (await deps.repo.getEntityByName(name)) {
      name = `${name} (dash ${tab.id.slice(0, 6)})`;
    }
    await deps.repo.createEntity({
      name,
      type: "dashboard",
      dashboard_id: tab.id,
      description: tab.hidden ? "hidden tab" : null,
    });
    added += 1;
  }
  const liveIds = new Set(tabs.map((tab) => tab.id));
  for (const entity of await deps.repo.listEntities()) {
    if (entity.type !== "dashboard" || liveIds.has(entity.dashboard_id ?? "")) continue;
    unavailable += 1;
    unavailableDashboardIds.push(entity.dashboard_id ?? "");
  }
  if (added > 0 || updated > 0) {
    try { getCoordinator().notifyBundleChanged(); } catch { /* ignore */ }
  }
  return { added, updated, total: tabs.length, unavailable, unavailableDashboardIds };
}

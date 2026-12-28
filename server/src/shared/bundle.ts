import { kioskCatalogMetadata, type CatalogMetadata } from "./kiosk-catalog.js";
import { resolveWebPermissions, type WebPermissions } from "./web-permissions.js";
import { bundleWebActions, type BundleWebActions } from "./web-actions.js";
import { simpleVmsViewerCredentials, reconcileSimpleVmsAssignments, simpleVmsCamerasForKiosk } from "./simple-vms.js";
import { simpleVmsStreamUri } from "./simple-vms-schema.js";
import { simpleVmsLayoutAllowed } from "./simple-vms-access.js";
import { blockOverlay, createOverlayBatchRenderer, overlayPlaybackDocument } from "./overlays.js";
/**
 * Bundle generation — display-chain routing.
 *
 * kiosk → enabled displays → layouts/cells plus operate-label cameras.
 */
import { trustedCaPolicy, type BundleTrustedCa } from "./trusted-cas.js";
import { createHash, createHmac } from "node:crypto";
import type { Observable } from "@bsb/base";
import type { Repository } from "./db/repository.js";
import type { SecretsApi } from "./secrets.js";
import type { Camera, CameraStream, CellContentType, Entity } from "./types.js";
import { parseRtspUri, stripRtspCredentials } from "./rtsp.js";
import { isAndroidViewer } from "./android-viewer.js";
import { createOnvifCallbackToken } from "./onvif-callback-token.js";

function resolvePlaybackCredentials(
  cam: Camera,
  streams: Array<Pick<CameraStream, "rtsp_uri">>,
): { username: string | null; password: string | null } {
  if (cam.onvif_username || cam.onvif_password) {
    return {
      username: cam.onvif_username ?? null,
      password: cam.onvif_password ?? null,
    };
  }

  const candidates = [
    cam.rtsp_url,
    ...streams.map((s) => s.rtsp_uri),
  ];
  for (const raw of candidates) {
    const parsed = parseRtspUri(raw);
    if (parsed.username || parsed.password) {
      return {
        username: parsed.username,
        password: parsed.password,
      };
    }
  }
  return { username: null, password: null };
}

export interface BundleCamera {
  local_short_key?: string;
  id: string;
  device_id: string | null;
  device_name: string | null;
  name: string;
  camera_number: string | null;
  labels: string[];
  capabilities: string[];
  enabled: boolean;
  last_seen_at: string | null;
  simple_vms_managed: boolean;
  simple_vms_http_url?: string | null;
  recording_config: Record<string, unknown>;
  type: string;
  onvif_host: string | null;
  onvif_port: number | null;
  onvif_username: string | null;
  onvif_password_encrypted: string | null;
  playback_username: string | null;
  playback_password_encrypted: string | null;
  event_source: string;
  event_sink: string;
  event_callback_token: string;
  stream_policy: string;
  streams: Array<{
    id: string;
    role: string;
    name: string;
    profile_token: string | null;
    /** Final playable RTSP URL with properly encoded credentials. */
    rtsp_uri: string;
    width: number | null;
    height: number | null;
    encoding: string | null;
    framerate: number | null;
  }>;
}

export interface BundleCell {
  audio_enabled?: boolean;
  web_actions?: BundleWebActions;
  web_permissions?: WebPermissions;
  overlay_html?: string;
  view_id: string;
  entity_id: string | null;
  row: number;
  col: number;
  row_span: number;
  col_span: number;
  content_type: string;
  camera_id: string | null;
  stream_selector: string | null;
  web_url: string | null;
  html_content: string | null;
  cooling_timeout_seconds: number | null;
  fit: "cover" | "contain" | "fill";
  /** Smart URL action steps — automated login/navigation sequence. */
  smart_url?: {
    steps: Array<{
      type: string;
      url?: string;
      selector?: string;
      value?: string;
      value_encrypted?: string;
      delay_ms?: number;
      timeout_ms?: number;
      script?: string;
    }>;
    login_detect_url?: string;
    session_check_interval_ms?: number;
  };
  /** Key→value pairs injected into WebView localStorage before page load. */
  local_storage?: Record<string, string>;
  input_options?: Record<string, unknown>;
}

export interface BundleLayout {
  local_short_key?: string;
  id: string;
  name: string;
  /** Computed from cells: max(col + col_span). 1 if no cells. */
  grid_cols: number;
  /** Computed from cells: max(row + row_span). 1 if no cells. */
  grid_rows: number;
  priority: string;
  cooling_timeout_seconds: number | null;
  idle_timeout_seconds: number | null;
  preload_camera_ids: string[];
  resets_idle_timer: boolean;
  /** True if the kiosk's display has this layout as its default_layout_id. */
  is_default: boolean;
  cells: BundleCell[];
  input_options?: Record<string, unknown>;
}

export interface BundleDisplay {
  id: string;
  name: string;
  width_px: number;
  height_px: number;
  idle_timeout_seconds: number;
  sleep_timeout_seconds: number;
  default_layout_id: string | null;
}

export interface BundleDisplayWithLayouts extends BundleDisplay {
  physical_index?: number;
  native_name?: string;
  layouts: BundleLayout[];
}

export interface BundleGpioBinding {
  id: string;
  chip: string;
  pin: number;
  direction: "in" | "out";
  pull: "up" | "down" | "none" | null;
  edge: "rising" | "falling" | "both" | null;
  topic: string;
}

export interface KioskBundle {
  trusted_cas?: BundleTrustedCa[];
  catalog_metadata?: CatalogMetadata;
  kiosk_id: string;
  kiosk_name: string;
  tenant_slug: string;
  /**
   * @deprecated Use `displays` (array). Kept for backward compat with older
   * kiosk builds that consume a single display. Mirrors `displays[0]`.
   */
  display: BundleDisplay | null;
  /**
   * @deprecated Use `displays[N].layouts`. Mirrors `displays[0].layouts` for
   * older kiosk builds.
   */
  layouts: BundleLayout[];
  /** All physical displays driven by this kiosk. New (multi-display) shape. */
  displays: BundleDisplayWithLayouts[];
  cameras: BundleCamera[];
  gpio_bindings: BundleGpioBinding[];
  operator_console: {
    enabled: boolean;
    host: string | null;
    port: number;
    tools: Array<{ label: string; url: string }>;
    simple_vms: {
      enabled: boolean;
      storage_path: string | null;
      settings: Record<string, unknown>;
    };
  };
  version: string;
}

export class BundleGenerationError extends Error {
  readonly code: string;

  constructor(readonly phase: string, cause: Error) {
    super(`bundle generation failed during ${phase}`, { cause });
    this.code = typeof (cause as Error & { code?: unknown }).code === "string"
      ? String((cause as Error & { code: string }).code)
      : cause.name;
  }
}

export async function generateBundle(
  repo: Repository,
  secrets: SecretsApi,
  kioskId: string,
  clusterKey: string | undefined,
  obs?: Observable,
): Promise<KioskBundle | null> {
  const span = obs?.startSpan("generateBundle", { "kiosk.id": kioskId });
  let phase = "load-kiosk";
  try {
  const kiosk = await repo.getKioskById(kioskId);
  if (!kiosk) {
    span?.log.info("bundle: kiosk {id} not found", { id: String(kioskId) });
    span?.end();
    return null;
  }

  const viewer = isAndroidViewer(kiosk);

  // Per-kiosk encryption key (preferred) — decrypt from server storage.
  let kioskEncryptKey: string | undefined;
  if (kiosk.encrypt_key_encrypted) {
    try {
      kioskEncryptKey = secrets.decryptString(kiosk.encrypt_key_encrypted, "kiosk-encrypt");
    } catch {
      // Decrypt failed — fall back to cluster key.
    }
  }

  await reconcileSimpleVmsAssignments(repo);
  const vmsCameras = new Map((await simpleVmsCamerasForKiosk(repo, kioskId)).map(c => [c.camera_id, c]));
  const managedCameraIds = new Set((await repo.adapter.all<{ camera_id: string }>("SELECT camera_id FROM simple_vms_cameras")).map(c => c.camera_id));
  phase = "load-displays";
  // Find all displays for this kiosk (displays now point to kiosks via kiosk_id)
  const kioskDisplays = await repo.listDisplaysForKiosk(kioskId);
  // Fall back to legacy kiosk.display_id if no displays point to this kiosk yet
  const allDisplays = kioskDisplays.length > 0
    ? kioskDisplays
    : (kiosk.display_id ? [await repo.getDisplayById(kiosk.display_id)].filter((d): d is NonNullable<typeof d> => d != null) : []);

  // Admin can disable a display — kiosk must never open a window on it.
  const enabledDisplays = kiosk.enabled !== false ? allDisplays.filter((d) => d.is_enabled) : [];
  const displays = viewer ? enabledDisplays.slice(0, 1) : enabledDisplays;
  if (displays.length === 0) {
    span?.log.info("bundle: kiosk {id} has no enabled displays", { id: String(kioskId) });
    span?.end();
    const empty: KioskBundle = {
      trusted_cas: trustedCaPolicy(await repo.listActiveTrustedCas()),
      kiosk_id: kioskId, kiosk_name: kiosk.name, tenant_slug: "default",
      display: null, layouts: [], displays: [], cameras: [], gpio_bindings: [],
      operator_console: { enabled: false, host: null, port: 0, tools: [],
        simple_vms: { enabled: false, storage_path: null, settings: {} } },
      version: "",
    };
    empty.version = createHash("sha256").update(JSON.stringify(empty)).digest("hex");
    return empty;
  }

  if (viewer && !kioskEncryptKey) {
    throw new Error("Android viewer requires a readable per-device encryption key; pair again");
  }

  phase = "load-scope";
  // Collect camera IDs across ALL displays' layouts (de-duped).
  const allLayoutIds = new Set<string>();
  for (const d of displays) {
    for (const l of await repo.layoutsForDisplayId(d.id)) allLayoutIds.add(l.id);
  }
  const layoutCameras = viewer ? [] : await repo.camerasForLayoutIds([...allLayoutIds]);
  const operateCameras = viewer ? [] : await repo.camerasForLabelIds((await repo.bundleScope(kioskId)).operateLabelIds);
  const operateCameraIds = new Set(operateCameras.map((camera) => camera.id));
  const cameraById = new Map(layoutCameras.map((camera) => [camera.id, camera]));
  for (const camera of operateCameras) cameraById.set(camera.id, camera);
  let cameras = [...cameraById.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const cameraId of vmsCameras.keys()) {
    if (!cameraById.has(cameraId)) {
      const camera = await repo.getCameraById(cameraId);
      if (camera?.enabled) cameraById.set(cameraId, camera);
    }
  }
  cameras = [...cameraById.values()].filter(c => !managedCameraIds.has(c.id) || vmsCameras.has(c.id))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const deviceNames = new Map((await repo.listCameraDevices()).map((device) => [device.id, device.name]));
  const stableEncryptedValues = new Map<string, string>();
  const renderBundleOverlay = createOverlayBatchRenderer();

  function encryptForBundle(plaintext: string, key: string, stableContext: string): string {
    const ciphertext = secrets.encryptForCluster(plaintext, key);
    stableEncryptedValues.set(ciphertext, stableSecretFingerprint(secrets.deriveKey("bundle:secret-fingerprint:v1"), stableContext, plaintext));
    return ciphertext;
  }

  function entitySmartUrl(ent: Entity): BundleCell["smart_url"] {
    const raw = ent.type === "web" ? ent.smart_url_json : null;
    if (!raw?.steps.length || viewer) return undefined;
    return {
      ...raw,
      steps: raw.steps.map((source) => {
        const step = { ...source };
        const key = kioskEncryptKey ?? clusterKey;
        if (step.value != null && step.type === "fill") {
          if (key) step.value_encrypted = encryptForBundle(step.value, key, `smart-url:entity:${ent.id}:${String(step.selector ?? "")}`);
          delete step.value;
        }
        return step;
      }),
    };
  }

  function cellWebActions(cell: import("./types.js").LayoutCell, entity: Entity | null): BundleWebActions | undefined {
    if (viewer) return undefined;
    const config = bundleWebActions(cell, entity, secrets);
    if (!config) return undefined;
    const key = kioskEncryptKey ?? clusterKey;
    const encryptSteps = (steps: typeof config.on_load) => steps.map(source => {
      const step = { ...source };
      if (step.type === "fill" && step.value != null) {
        if (key) step.value_encrypted = encryptForBundle(step.value, key, `web-action:${cell.id}:${step.selector ?? ""}`);
        delete step.value;
      }
      return step;
    });
    return { revision: config.revision, on_load: encryptSteps(config.on_load),
      groups: Object.fromEntries(Object.entries(config.groups).map(([name,steps]) => [name,encryptSteps(steps)])) };
  }

  // Reuse the native video tile and its decoder budget. Only selected channels
  // resolved for this kiosk are materialised, never the source catalogue.
  const channels = new Map<string, BundleCamera>();
  async function resolveEntityContent(ent: Entity): Promise<{
    contentType: CellContentType;
    cameraId: string | null;
    webUrl: string | null;
    htmlContent: string | null;
    localStorage?: Record<string, string>;
  }> {
    let localStorage: Record<string, string> | undefined;
    if (ent.type === "iptv") {
      const id = ent.id;
      if (!ent.iptv_url_encrypted) return { contentType: "none", cameraId: null, webUrl: null, htmlContent: null };
      if (!channels.has(id)) channels.set(id, {
        id, type: "iptv", name: ent.name, device_id: null, device_name: null, camera_number: null,
        labels: [], capabilities: [], enabled: true, last_seen_at: null, simple_vms_managed: false,
        recording_config: {}, onvif_host: null, onvif_port: null, onvif_username: null,
        onvif_password_encrypted: null, playback_username: null, playback_password_encrypted: null,
        event_source: "none", event_sink: "none", event_callback_token: "", stream_policy: "main",
        streams: [{ id, name: "Live", role: "main", profile_token: null, width: null, height: null,
          framerate: null, encoding: null, rtsp_uri: secrets.decryptString(ent.iptv_url_encrypted, "iptv-channel") }],
      });
      return { contentType: "camera", cameraId: id, webUrl: null, htmlContent: null };
    }
    if (ent.type === "ablesign" && ent.ablesign_screen_id) {
      const screen = await repo.getAbleSignScreen(ent.ablesign_screen_id);
      if (screen) {
        localStorage = { screenId: screen.ablesign_screen_id };
        if (screen.ablesign_screen_token_encrypted) {
          try {
            localStorage["screenToken"] = secrets.decryptString(
              screen.ablesign_screen_token_encrypted,
              "ablesign-token",
            );
          } catch { /* player will show pairing */ }
        }
      }
    }
    return {
      contentType: ent.type === "dashboard" || ent.type === "ablesign" ? "web" : ent.type,
      cameraId: ent.type === "camera" ? ent.camera_id : null,
      webUrl:
        ent.type === "web" || ent.type === "ablesign" ? ent.web_url :
        ent.type === "dashboard" && ent.dashboard_id ? `/dash/${ent.dashboard_id}` :
        null,
      htmlContent: ent.type === "html" ? ent.html_content : null,
      localStorage,
    };
  }

  const operatorContent = !viewer && kiosk.operator_console_enabled
    ? (await repo.listEntities()).filter((entity) => entity.type !== "camera" && entity.type !== "iptv")
    : [];

  async function buildLayouts(displayId: string, defaultLayoutId: string | null): Promise<BundleLayout[]> {
    const layouts = await repo.layoutsForDisplayId(displayId);
    const result: BundleLayout[] = [];
    const virtualLayouts = new Map<string, BundleLayout>();
    for (const l of layouts) {
      if (!await simpleVmsLayoutAllowed(repo.adapter, l.id, kioskId)) continue;
      const cells = await repo.layoutCells(l.id);
      let gridCols = 1;
      let gridRows = 1;
      for (const c of cells) {
        const right = c.col + c.col_span;
        const bottom = c.row + c.row_span;
        if (right > gridCols) gridCols = right;
        if (bottom > gridRows) gridRows = bottom;
      }
      const bundleCells: BundleCell[] = [];
      for (const c of cells) {
        // If the cell has an entity, prefer its current content so admin
        // edits to the entity propagate without forcing a cell-touch. The
        // bundle still ships the legacy camera_id/web_url/html_content shape
        // so the existing Rust kiosk consumes it unchanged.
        let contentType = c.content_type;
        let cellLocalStorage: Record<string, string> | undefined;
        let cellInputOptions: Record<string, unknown> | undefined = c.input_options_json;
        let cellSmartUrl: BundleCell["smart_url"];
        let actionEntity: Entity | null = null;
        let cameraId = c.camera_id;
        let webUrl = c.web_url;
        let htmlContent = c.html_content;
        if (c.entity_id != null) {
          const ent = await repo.getEntityById(c.entity_id);
          if (ent) {
            actionEntity = ent;
            const resolved = await resolveEntityContent(ent);
            contentType = resolved.contentType;
            cameraId = resolved.cameraId;
            webUrl = resolved.webUrl;
            htmlContent = resolved.htmlContent;
            cellLocalStorage = resolved.localStorage;
            cellSmartUrl = entitySmartUrl(ent);
            cellInputOptions = Object.keys(ent.input_options_json ?? {}).length > 0
              ? ent.input_options_json
              : cellInputOptions;
          }
        }
        if (contentType === "camera" && cameraId && managedCameraIds.has(cameraId) && !vmsCameras.has(cameraId)) continue;
        let overlayHtml: string | undefined;
        try {
          const overlay = blockOverlay(c.options);
          const template = overlay ? await repo.getOverlayTemplate(overlay.template_id) : null;
          if (template && overlay) overlayHtml = overlayPlaybackDocument(renderBundleOverlay(template.html, overlay.data));
        } catch (cause) {
          span?.log.warn("overlay unavailable for block {id}: {message}", {
            id: c.id, message: cause instanceof Error ? cause.message : String(cause),
          });
        }
        const bundleCell: BundleCell = {
          ...(overlayHtml ? { overlay_html: overlayHtml } : {}),
          view_id: c.id,
          entity_id: c.entity_id,
          row: c.row,
          col: c.col,
          row_span: c.row_span,
          col_span: c.col_span,
          content_type: contentType,
          camera_id: cameraId,
          stream_selector: c.stream_selector,
          web_url: webUrl,
          html_content: htmlContent,
          cooling_timeout_seconds: c.cooling_timeout_seconds,
          fit: c.fit,
          audio_enabled: c.options?.["audio"] === true && (contentType === "camera" ||
            resolveWebPermissions(actionEntity?.web_permissions_json).audio),
          // Blocks cannot override entity authentication.
          smart_url: cellSmartUrl,
          web_actions: cellWebActions(c, actionEntity),
          ...(!viewer && ["web","html"].includes(contentType) ? { web_permissions: resolveWebPermissions(actionEntity?.web_permissions_json) } : {}),
          local_storage: cellLocalStorage,
          input_options: cellInputOptions,
        };
        bundleCells.push(bundleCell);
        if (c.entity_id != null && !virtualLayouts.has(c.entity_id)) {
          const ent = await repo.getEntityById(c.entity_id);
          if (ent) {
            // Entity fullscreen views have no originating block. Keep block data
            // and click/hold actions out of their reusable virtual cells.
            const { overlay_html: _blockOverlay, web_actions: _blockActions, ...entityCell } = bundleCell;
            const { events: _cellEvents, ...fullscreenInputOptions } =
              (bundleCell.input_options ?? {}) as Record<string, unknown>;
            virtualLayouts.set(c.entity_id, {
              id: ent.id,
              name: `Full Screen: ${ent.name}`,
              grid_cols: 1,
              grid_rows: 1,
              priority: "normal",
              cooling_timeout_seconds: l.cooling_timeout_seconds,
              idle_timeout_seconds: l.idle_timeout_seconds,
              preload_camera_ids: [],
              resets_idle_timer: true,
              is_default: false,
              cells: [{
                ...entityCell,
                // Shared fullscreen layouts have no originating block.
                audio_enabled: false,
                view_id: `virtual:${ent.id}`,
                row: 0,
                col: 0,
                row_span: 1,
                col_span: 1,
                input_options: fullscreenInputOptions,
              }],
              input_options: viewer ? undefined : ent.input_options_json,
            });
          }
        }
      }
      result.push({
        id: l.id,
        local_short_key: l.local_short_key,
        name: l.name,
        grid_cols: gridCols,
        grid_rows: gridRows,
        priority: l.priority,
        cooling_timeout_seconds: l.cooling_timeout_seconds,
        idle_timeout_seconds: l.idle_timeout_seconds,
        preload_camera_ids: viewer ? [] : l.preload_camera_ids.filter(id => !managedCameraIds.has(id) || vmsCameras.has(id)),
        resets_idle_timer: l.resets_idle_timer,
        is_default: defaultLayoutId === l.id,
        cells: bundleCells,
        input_options: viewer ? undefined : l.input_options_json,
      });
    }
    for (const ent of operatorContent) {
      if (virtualLayouts.has(ent.id)) continue;
      const resolved = await resolveEntityContent(ent);
      virtualLayouts.set(ent.id, {
        id: ent.id,
        name: `Full Screen: ${ent.name}`,
        grid_cols: 1,
        grid_rows: 1,
        priority: "normal",
        cooling_timeout_seconds: null,
        idle_timeout_seconds: null,
        preload_camera_ids: [],
        resets_idle_timer: true,
        is_default: false,
        cells: [{
          view_id: `operator:${ent.id}`,
          entity_id: ent.id,
          row: 0,
          col: 0,
          row_span: 1,
          col_span: 1,
          content_type: resolved.contentType,
          camera_id: resolved.cameraId,
          stream_selector: null,
          web_url: resolved.webUrl,
          html_content: resolved.htmlContent,
          cooling_timeout_seconds: null,
          fit: "contain",
          smart_url: entitySmartUrl(ent),
          web_permissions: resolveWebPermissions(ent.web_permissions_json),
          local_storage: resolved.localStorage,
          input_options: viewer ? undefined : ent.input_options_json,
        }],
        input_options: viewer ? undefined : ent.input_options_json,
      });
    }
    const realLayoutIds = new Set(result.map((layout) => layout.id));
    for (const [entityId, layout] of virtualLayouts) {
      if (!realLayoutIds.has(entityId)) result.push(layout);
    }
    if (viewer) {
      const allowedIds = new Set(result.map((layout) => layout.id));
      for (const layout of result) {
        layout.input_options = undefined;
        for (const cell of layout.cells) cell.input_options = viewerInputOptions(cell.input_options, allowedIds);
      }
    }
    return result;
  }

  phase = "build-displays";
  const bundleDisplays: BundleDisplayWithLayouts[] = [];
  for (const display of displays) {
    bundleDisplays.push({
      physical_index: display.index,
      native_name: display.native_name ?? undefined,
      id: display.id,
      name: stripDisplayKioskPrefix(display.name, kiosk.name),
      width_px: display.width_px,
      height_px: display.height_px,
      idle_timeout_seconds: display.idle_timeout_seconds,
      sleep_timeout_seconds: display.sleep_timeout_seconds,
      default_layout_id: display.default_layout_id,
      layouts: await buildLayouts(display.id, display.default_layout_id),
    });
  }

  if (viewer) {
    const assignedIds = new Set(bundleDisplays.flatMap((display) => display.layouts.flatMap((layout) => layout.cells.flatMap((cell) => cell.content_type === "camera" && cell.camera_id ? [cell.camera_id] : []))));
    cameras = [];
    for (const id of assignedIds) {
      if (channels.has(id)) continue;
      const camera = await repo.getCameraById(id);
      if (camera?.enabled) cameras.push(camera);
    }
    cameras = cameras.filter(c => !managedCameraIds.has(c.id) || vmsCameras.has(c.id));
    cameras.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  phase = "event-ownership";
  // Release stale ONVIF event ownership: if the owning kiosk hasn't been
  // seen in 24h, revert to "auto" so this (or another) kiosk can claim it.
  if (!viewer) await repo.releaseStaleEventOwnership(24);

  // ONVIF event ownership: for "auto" cameras, first kiosk to fetch bundle
  // claims ownership in the bundle output so the kiosk knows to subscribe.
  // We do NOT persist this to the cameras table — the DB stays "auto".
  const callbackTokens = new Map<string, string>();
  for (const cam of viewer ? [] : cameras) {
    const callback = createOnvifCallbackToken(
      secrets,
      cam.id,
      cam.event_callback_nonce ?? undefined,
    );
    if (cam.event_callback_nonce !== callback.nonce || cam.event_callback_token_hash !== callback.hash) {
      await repo.setCameraEventCallbackToken(cam.id, callback.nonce, callback.hash);
    }
    callbackTokens.set(cam.id, callback.token);
    if (cam.type === "onvif" && cam.event_source === "auto") {
      cam.event_source = `kiosk:${kioskId}`;
    }
  }

  phase = "build-cameras";
  const bundleCameras: BundleCamera[] = [...channels.values()];
  for (const cam of cameras) {
    phase = `build-camera-streams:${cam.id}`;
    const streams = await repo.listCameraStreams(cam.id);
    let effectiveStreams: Array<Pick<import("./types.js").CameraStream, "id" | "role" | "name" | "profile_token" | "rtsp_uri" | "width" | "height" | "encoding" | "framerate">> = streams.length > 0 ? streams : (
      cam.type === "rtsp" && cam.rtsp_url
        ? [{
          id: "",
          role: "main" as const,
          name: "Main",
          profile_token: null as string | null,
          rtsp_uri: stripRtspCredentials(cam.rtsp_url) ?? cam.rtsp_url,
          width: null,
          height: null,
          encoding: null,
          framerate: null,
        }]
        : []
    );
    phase = `build-camera-credentials:${cam.id}`;
    const vms = vmsCameras.get(cam.id);
    if (managedCameraIds.has(cam.id) && !vms) continue;
    if (vms) {
      const address = vms.use_local_address ? vms.local_address : vms.external_address;
      if (!address) continue;
      effectiveStreams = effectiveStreams.map(stream => ({ ...stream,
        rtsp_uri: simpleVmsStreamUri(address, vms.external_id, stream.profile_token ?? "") }));
    }
    const playbackCreds = vms ? simpleVmsViewerCredentials(vms.viewer_username, secrets.decryptString(vms.viewer_password_encrypted, "simple-vms-viewer"), kioskId, vms.external_id) : resolvePlaybackCredentials(cam, effectiveStreams);
    // Encrypt camera password with per-kiosk key if available (stronger
    // isolation — compromised SD only exposes this kiosk's cameras). Falls
    // back to shared cluster_key for kiosks that paired before per-kiosk
    // keys were introduced.
    let onvifPwEncrypted: string | null = null;
    const encryptKey = kioskEncryptKey ?? clusterKey;
    if (!viewer && cam.onvif_password && encryptKey) {
      onvifPwEncrypted = encryptForBundle(cam.onvif_password, encryptKey, `onvif:${cam.id}`);
    }
    let playbackPwEncrypted: string | null = null;
    if (playbackCreds.password && encryptKey) {
      playbackPwEncrypted = encryptForBundle(playbackCreds.password, encryptKey, `playback:${cam.id}`);
    }
    phase = `build-camera-labels:${cam.id}`;
    const labels = await repo.cameraLabelNames(cam.id);
    phase = `build-camera:${cam.id}`;
    bundleCameras.push({
      id: cam.id,
      local_short_key: cam.local_short_key,
      device_id: cam.device_id,
      device_name: cam.device_id ? deviceNames.get(cam.device_id) ?? null : null,
      name: cam.name,
      camera_number: cam.camera_number,
      labels,
      capabilities: viewer ? [] : cam.capabilities,
      enabled: cam.enabled,
      last_seen_at: cam.last_seen_at,
      simple_vms_managed: !!vms || operateCameraIds.has(cam.id),
      simple_vms_http_url: vms ? (vms.use_local_address ? vms.local_http_address : vms.external_http_address) : null,
      recording_config: viewer ? {} : cam.recording_config_json,
      type: cam.type,
      onvif_host: viewer ? null : cam.onvif_host,
      onvif_port: viewer ? null : cam.onvif_port,
      onvif_username: viewer ? null : cam.onvif_username,
      onvif_password_encrypted: onvifPwEncrypted,
      playback_username: playbackCreds.username,
      playback_password_encrypted: playbackPwEncrypted,
      event_source: viewer ? "disabled" : cam.event_source,
      event_sink: viewer ? "none" : cam.event_sink,
      event_callback_token: callbackTokens.get(cam.id) ?? "",
      stream_policy: cam.stream_policy,
      streams: effectiveStreams.map((s) => ({
        id: s.id,
        role: s.role,
        name: s.name,
        profile_token: viewer ? null : s.profile_token ?? null,
        // Bundle ships credential-free RTSP endpoints; kiosk injects
        // playback credentials locally when starting the pipeline.
        rtsp_uri: stripRtspCredentials(s.rtsp_uri) ?? s.rtsp_uri,
        width: s.width,
        height: s.height,
        encoding: s.encoding,
        framerate: s.framerate,
      })),
    });
  }

  phase = "load-gpio";
  const gpioBindings: BundleGpioBinding[] = (viewer ? [] : await repo.listGpioBindings(kioskId)).map((g) => ({
    id: g.id,
    chip: g.chip,
    pin: g.pin,
    direction: g.direction,
    pull: g.pull,
    edge: g.edge,
    topic: g.topic,
  }));

  // Mirror first display into the legacy top-level `display` + `layouts` so
  // older kiosk builds keep working unchanged. New builds should read
  // `displays`.
  const primary = bundleDisplays[0]!;
  const catalogMetadata = await kioskCatalogMetadata(repo, bundleCameras, bundleDisplays, [...vmsCameras.values()].map(c => c.source_id));
  const bundle: KioskBundle = {
    catalog_metadata: catalogMetadata,
    trusted_cas: trustedCaPolicy(await repo.listActiveTrustedCas()),
    kiosk_id: kioskId,
    kiosk_name: kiosk.name,
    tenant_slug: "default",
    display: {
      id: primary.id,
      name: primary.name,
      width_px: primary.width_px,
      height_px: primary.height_px,
      idle_timeout_seconds: primary.idle_timeout_seconds,
      sleep_timeout_seconds: primary.sleep_timeout_seconds,
      default_layout_id: primary.default_layout_id,
    },
    layouts: primary.layouts,
    displays: bundleDisplays,
    cameras: bundleCameras,
    gpio_bindings: gpioBindings,
    operator_console: {
      enabled: !viewer && kiosk.operator_console_enabled,
      host: viewer ? null : kiosk.operator_console_host,
      port: kiosk.operator_console_port,
      tools: viewer ? [] : parseOperatorTools(kiosk.operator_tools_json),
      simple_vms: {
        enabled: !viewer && [...vmsCameras.values()].some(source => source.use_local_address ? !!source.local_http_address : !!source.external_http_address),
        storage_path: viewer ? null : kiosk.simple_vms_storage_path,
        settings: viewer ? {} : parseJsonObject(kiosk.simple_vms_settings_json),
      },
    },
    version: "",
  };

  phase = "serialize";
  bundle.version = createHash("sha256")
    .update(JSON.stringify(stableBundleForVersion(bundle, stableEncryptedValues)))
    .digest("hex");

  span?.log.info("bundle generated for kiosk {id} version {ver}", {
    id: String(kioskId),
    ver: bundle.version.slice(0, 12),
  });
  span?.end({
    status: "ok",
    "bundle.displays": bundleDisplays.length,
    "bundle.cameras": bundleCameras.length,
  });
  return bundle;
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    span?.log.error("bundle generation failed for kiosk {id} during {phase}: {message}", {
      id: String(kioskId),
      phase,
      message: error.message,
    });
    span?.error(error, { "bundle.phase": phase });
    span?.end({ status: "error", "bundle.phase": phase });
    throw new BundleGenerationError(phase, error);
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value != null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseOperatorTools(raw: string | null): Array<{ label: string; url: string }> {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const label = String((item as Record<string, unknown>)["label"] ?? "").trim();
      const url = String((item as Record<string, unknown>)["url"] ?? "").trim();
      return label && /^https?:\/\//i.test(url) ? [{ label, url }] : [];
    });
  } catch {
    return [];
  }
}

function stripDisplayKioskPrefix(displayName: string, kioskName: string): string {
  const prefix = `${kioskName}: `;
  return displayName.startsWith(prefix) ? displayName.slice(prefix.length) : displayName;
}

function stableSecretFingerprint(key: Buffer, context: string, plaintext: string): string {
  return `secret:${createHmac("sha256", key).update(context).update("\0").update(plaintext).digest("hex")}`;
}

function stableBundleForVersion(value: unknown, encryptedValues: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableBundleForVersion(item, encryptedValues));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (key === "version") {
      out[key] = "";
    } else if (typeof raw === "string" && key.endsWith("_encrypted")) {
      out[key] = encryptedValues.get(raw) ?? raw;
    } else {
      out[key] = stableBundleForVersion(raw, encryptedValues);
    }
  }
  return out;
}

/** Retain only local viewer click actions; never distribute script parameters. */
function viewerInputOptions(options: Record<string, unknown> | undefined, layoutIds: Set<string>): Record<string, unknown> | undefined {
  const click = (options?.["events"] as Record<string, unknown> | undefined)?.["click"] as Record<string, unknown> | undefined;
  if (!click) return undefined;
  const action = String(click["action"] ?? "");
  if (["expand", "view.expand", "restore", "view.restore"].includes(action)) return { events: { click: { action, params: {} } } };
  const id = (click["params"] as Record<string, unknown> | undefined)?.["layout_id"];
  if (action === "layout.switch" && (typeof id === "string" || typeof id === "number") && layoutIds.has(String(id))) return { events: { click: { action, params: { layout_id: String(id) } } } };
  return { events: { click: { action: "unsupported", params: {} } } };
}

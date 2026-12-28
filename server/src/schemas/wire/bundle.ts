import { webPermissionsSchema } from "../../shared/web-permissions.js";
import * as av from "anyvali";

const id = av.string().minLength(1).maxLength(128);
const streamRole = av.enum_(["main", "sub", "other"] as const);
const streamSelector = av.enum_(["auto", "main", "sub"] as const);
const layoutPriority = av.enum_(["hot", "normal", "cold"] as const);
const cellContentType = av.enum_(["none", "camera", "web", "html", "ablesign"] as const);

const cameraStream = av.object(
  {
    id,
    role: streamRole,
    name: av.string().minLength(1).maxLength(512),
    rtsp_uri: av.string().minLength(1),
    width: av.nullable(av.int().min(1).max(8192)),
    height: av.nullable(av.int().min(1).max(8192)),
    encoding: av.nullable(av.string().maxLength(64)),
    framerate: av.nullable(av.number().min(0)),
  },
  { unknownKeys: "reject" },
);

const bundleCamera = av.object(
  {
    id,
    local_short_key: av.optional(av.string().minLength(6).maxLength(6)),
    device_id: av.optional(av.nullable(id)),
    device_name: av.optional(av.nullable(av.string().maxLength(255))),
    name: av.string().minLength(1).maxLength(1024),
    camera_number: av.nullable(av.string().maxLength(128)),
    labels: av.array(av.string().maxLength(128)),
    capabilities: av.array(av.string().maxLength(128)),
    enabled: av.bool(),
    last_seen_at: av.nullable(av.string().maxLength(64)),
    simple_vms_managed: av.bool(),
    simple_vms_http_url: av.optional(av.nullable(av.string().maxLength(2048))),
    recording_config: av.record(av.any()),
    type: av.string().minLength(1).maxLength(32),
    onvif_host: av.nullable(av.string().maxLength(255)),
    onvif_port: av.nullable(av.int().min(1).max(65535)),
    onvif_username: av.nullable(av.string().maxLength(128)),
    onvif_password_encrypted: av.nullable(av.string()),
    playback_username: av.nullable(av.string().maxLength(128)),
    playback_password_encrypted: av.nullable(av.string()),
    event_source: av.string().minLength(1).maxLength(128),
    event_sink: av.string().minLength(1).maxLength(128),
    event_callback_token: av.union([av.literal(""), av.string().minLength(32).maxLength(128)]),
    stream_policy: av.string().minLength(1).maxLength(32),
    streams: av.array(cameraStream),
  },
  { unknownKeys: "reject" },
);

const smartUrlStep = av.object(
  {
    type: av.string().minLength(1).maxLength(32),
    url: av.optional(av.string()),
    selector: av.optional(av.string()),
    value: av.optional(av.string()),
    value_encrypted: av.optional(av.string()),
    delay_ms: av.optional(av.int().min(0)),
    timeout_ms: av.optional(av.int().min(0)),
    script: av.optional(av.string()),
  },
  { unknownKeys: "reject" },
);

const smartUrl = av.object(
  {
    steps: av.array(smartUrlStep),
    login_detect_url: av.optional(av.string()),
    session_check_interval_ms: av.optional(av.int().min(0)),
  },
  { unknownKeys: "reject" },
);

const bundleCell = av.object(
  {
    view_id: id,
    overlay_html: av.optional(av.string().maxLength(4 * 1024 * 1024)),
    entity_id: av.nullable(id),
    row: av.int().min(0).max(63),
    col: av.int().min(0).max(63),
    row_span: av.int().min(1).max(64),
    col_span: av.int().min(1).max(64),
    content_type: cellContentType,
    camera_id: av.nullable(id),
    stream_selector: av.nullable(streamSelector),
    web_url: av.nullable(av.string()),
    html_content: av.nullable(av.string()),
    cooling_timeout_seconds: av.nullable(av.int().min(0)),
    fit: av.enum_(["cover", "contain", "fill"] as const),
    smart_url: av.optional(smartUrl),
    audio_enabled: av.optional(av.bool()),
    web_permissions: av.optional(webPermissionsSchema),
    web_actions: av.optional(av.object({ revision: av.string(), on_load: av.array(smartUrlStep), groups: av.record(av.array(smartUrlStep)) }, { unknownKeys: "reject" })),
    local_storage: av.optional(av.record(av.string())),
    input_options: av.optional(av.record(av.any())),
  },
  { unknownKeys: "reject" },
);

const bundleLayout = av.object(
  {
    id,
    local_short_key: av.optional(av.string().minLength(6).maxLength(6)),
    name: av.string().minLength(1).maxLength(1024),
    grid_cols: av.int().min(1).max(64),
    grid_rows: av.int().min(1).max(64),
    priority: layoutPriority,
    cooling_timeout_seconds: av.nullable(av.int().min(0)),
    idle_timeout_seconds: av.nullable(av.int().min(0)),
    preload_camera_ids: av.array(id),
    resets_idle_timer: av.bool(),
    is_default: av.bool(),
    cells: av.array(bundleCell),
    input_options: av.optional(av.record(av.any())),
  },
  { unknownKeys: "reject" },
);

const bundleDisplay = av.object(
  {
    id,
    name: av.string().minLength(1).maxLength(512),
    width_px: av.int().min(1),
    height_px: av.int().min(1),
    idle_timeout_seconds: av.int().min(0),
    sleep_timeout_seconds: av.int().min(0),
    default_layout_id: av.nullable(id),
  },
  { unknownKeys: "reject" },
);

const bundleDisplayWithLayouts = av.object(
  {
    id,
    physical_index: av.optional(av.int().min(0)),
    native_name: av.optional(av.string().minLength(1).maxLength(512)),
    name: av.string().minLength(1).maxLength(512),
    width_px: av.int().min(1),
    height_px: av.int().min(1),
    idle_timeout_seconds: av.int().min(0),
    sleep_timeout_seconds: av.int().min(0),
    default_layout_id: av.nullable(id),
    layouts: av.array(bundleLayout),
  },
  { unknownKeys: "reject" },
);

const gpioBinding = av.object(
  {
    id,
    chip: av.string().minLength(1).maxLength(128),
    pin: av.int().min(0),
    direction: av.enum_(["in", "out"] as const),
    pull: av.nullable(av.enum_(["up", "down", "none"] as const)),
    edge: av.nullable(av.enum_(["rising", "falling", "both"] as const)),
    topic: av.string().minLength(1).maxLength(256),
  },
  { unknownKeys: "reject" },
);

const operatorTool = av.object(
  {
    label: av.string().minLength(1).maxLength(128),
    url: av.string().minLength(1).maxLength(2048),
  },
  { unknownKeys: "reject" },
);

const operatorConsole = av.object(
  {
    enabled: av.bool(),
    host: av.nullable(av.string().maxLength(255)),
    // Zero represents the disabled console in an empty desktop assignment.
    port: av.int().min(0).max(65535),
    tools: av.array(operatorTool),
    simple_vms: av.object({
      enabled: av.bool(),
      storage_path: av.nullable(av.string().maxLength(1024)),
      settings: av.record(av.any()),
    }, { unknownKeys: "reject" }),
  },
  { unknownKeys: "reject" },
);

const catalogOrigin = av.object({
  provider: av.string(), source_id: id, instance_id: av.string(), external_id: av.string(),
}, { unknownKeys: "reject" });
const catalogMetadata = av.object({
  camera_origins: av.record(catalogOrigin),
  groups: av.array(av.object({ id: av.string(), name: av.string(), layout_id: id,
    camera_ids: av.array(id), origin: catalogOrigin }, { unknownKeys: "reject" })),
}, { unknownKeys: "reject" });

export const kioskBundle = av.object(
  {
    trusted_cas: av.optional(av.array(av.object({ pem: av.string().maxLength(16384), fingerprint_sha256: av.string().minLength(64).maxLength(64) }, { unknownKeys: "reject" })).maxItems(32)),
    catalog_metadata: av.optional(catalogMetadata),
    kiosk_id: id,
    kiosk_name: av.string().minLength(1).maxLength(512),
    tenant_slug: av.optional(id),
    display: av.nullable(bundleDisplay),
    layouts: av.array(bundleLayout),
    displays: av.array(bundleDisplayWithLayouts),
    cameras: av.array(bundleCamera),
    gpio_bindings: av.array(gpioBinding),
    operator_console: operatorConsole,
    version: av.string().minLength(1).maxLength(128),
  },
  { unknownKeys: "reject" },
);

export type KioskBundle = av.Infer<typeof kioskBundle>;

/**
 * Wire schemas for the kiosk pairing flow.
 *
 * Cross-language: imported by the Rust kiosk (`av::import_schema`) and the
 * Node-RED TypeScript custom nodes. Authored here in TypeScript and exported
 * as canonical JSON to /schemas/wire.pair_*.av.json.
 */
import * as av from "anyvali";

/** Capability strings a kiosk reports. Keep this list in sync with the Rust enum. */
export const KIOSK_CAPABILITIES = [
  "display",
  "cec",
  "gpio",
  "onvif_discovery",
  "hw_decode",
] as const;

/**
 * Step 1: kiosk → server. The unpaired kiosk introduces itself and asks for a
 * pairing code. Untrusted; rate-limit at the proxy.
 */
export const pairInitiateRequest = av.object(
  {
    proposed_name: av.string().minLength(1).maxLength(128),
    hardware_model: av.optional(av.string().maxLength(128)),
    firmware_target: av.optional(av.string().maxLength(128)),
    capabilities: av.array(av.enum_(KIOSK_CAPABILITIES)),
    os_version: av.optional(av.string().maxLength(128)),
    kiosk_app_version: av.optional(av.string().maxLength(64)),
    // True iff the kiosk runs our pre-built Pi OS image and ships the
    // betterframe-apply-config helper. Gates the admin Managed Config UI.
    managed_image: av.optional(av.bool()),
    // Accepted for older clients; the server always requires a polling secret.
    secure_claim: av.optional(av.bool()),
  },
  { unknownKeys: "reject" },
);

/**
 * Step 1 response: server → kiosk. Server allocated an 8-character code that
 * the kiosk should display on its screen for the admin to enter.
 */
export const pairInitiateResponse = av.object(
  {
    code: av.string().pattern("^[A-HJ-NP-Z2-9]{8}$"), // 0/O/1/I excluded
    expires_at: av.string().format("date-time"),
    allowDemo: av.optional(av.bool()),
    expires_in_seconds: av.optional(av.int().min(0)),
    poll_after_ms: av.optional(av.int().min(0)),
    polling_secret: av.string().minLength(32),
  },
  { unknownKeys: "reject" },
);

/**
 * Step 3: poll with the code and the negotiated session secret.
 * Pending responses use 202; completed/expired/acknowledged responses use 200.
 * Temporary delivery failures use 503 and preserve the current session.
 */
export const pairClaimRequest = av.object(
  {
    code: av.string().pattern("^[A-HJ-NP-Z2-9]{8}$"),
    polling_secret: av.string().minLength(32),
  },
  { unknownKeys: "reject" },
);

/**
 * Step 3 successful response. The kiosk persists `kiosk_key` 0600 and uses it
 * as the Bearer token for all subsequent requests. `encrypt_key` is the
 * per-device symmetric key for camera-password decryption. `cluster_key` is
 * retained in the schema for older server responses; new adoption omits it.
 */
export const pairClaimResponse = av.object(
  {
    status: av.literal("claimed"),
    demo: av.optional(av.bool()),
    kiosk_id: av.string().minLength(1),
    kiosk_name: av.string().minLength(1).maxLength(128),
    encrypt_key: av.optional(av.string().minLength(32)),
    expires_in_seconds: av.optional(av.int().min(0)),
    kiosk_key: av.string().minLength(32),
    cluster_key: av.optional(av.string().minLength(32)),
    bundle_url: av.string().minLength(1),
  },
  { unknownKeys: "reject" },
);

export type PairInitiateRequest = av.Infer<typeof pairInitiateRequest>;
export type PairInitiateResponse = av.Infer<typeof pairInitiateResponse>;
export type PairClaimRequest = av.Infer<typeof pairClaimRequest>;
export type PairClaimResponse = av.Infer<typeof pairClaimResponse>;

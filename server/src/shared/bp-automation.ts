import * as av from "anyvali";
import { createError } from "h3";
import type { DbAdapter } from "./db/db-adapter.js";
import { quotedSchema } from "./db/platform-admin.js";

export const AUTOMATION_EVENT = "frame.activity";
export const AUTOMATION_VIEW = "frame.automation";
export const AUTOMATION_PERMISSION = "automation.read";
export const ActivityDetailsSchema = av.object(
  {
    kioskId: av.optional(av.string()),
    cameraId: av.optional(av.string()),
    ioBoxId: av.optional(av.string()),
    displayId: av.optional(av.string()),
    layoutId: av.optional(av.string()),
    sourceType: av.optional(av.string()),
    kind: av.optional(av.string()),
    action: av.optional(av.string()),
    state: av.optional(av.string()),
    code: av.optional(av.string()),
    value: av.optional(av.union([av.number(), av.bool()])),
    eventTopic: av.optional(av.string().maxLength(256)),
    motion: av.optional(av.bool()),
  },
  { unknownKeys: "strip" },
);
export const ActivitySchema = av.object(
  {
    id: av.string(),
    sequence: av.string(),
    occurredAt: av.string(),
    topic: av.string(),
    resourceType: av.string(),
    resourceId: av.string(),
    operation: av.enum_(["create", "update", "delete", "event"] as const),
    details: ActivityDetailsSchema,
  },
  { unknownKeys: "strip" },
);
export type Activity = av.Infer<typeof ActivitySchema>;

// Hot heartbeat/diagnostic fields are intentionally excluded from UPDATE capture.
export const AUTOMATION_TABLES: Readonly<Record<string, readonly string[]>> = {
  cameras: [
    "name",
    "device_id",
    "enabled",
    "rtsp_url",
    "onvif_host",
    "onvif_port",
    "event_source",
    "event_sink",
    "stream_policy",
    "recording_config_json",
  ],
  camera_devices: ["name", "host", "port", "type", "enabled"],
  kiosks: ["name", "enabled", "is_online", "status", "machine_id"],
  displays: [
    "name",
    "native_name",
    "kiosk_id",
    "is_enabled",
    "is_available",
    "actual_power_state",
    "desired_power_state",
    "active_layout_id",
    "default_layout_id",
    "cec_enabled",
    "sleep_timeout_seconds",
    "idle_timeout_seconds",
  ],
  layouts: [
    "name",
    "description",
    "priority",
    "is_enabled",
    "simple_vms_source_id",
  ],
  layout_cells: [
    "layout_id",
    "entity_id",
    "row",
    "col",
    "row_span",
    "col_span",
    "content_type",
    "camera_id",
    "web_url",
    "html_content",
    "options",
    "fit",
    "input_options_json",
  ],
  entities: [
    "name",
    "type",
    "camera_id",
    "dashboard_id",
    "web_url",
    "html_content",
    "smart_url_json",
    "web_permissions_json",
  ],
  labels: ["name", "role"],
  ioboxes: ["name", "enabled", "assigned_display_id", "route_mode"],
  simple_vms_sources: ["name", "enabled", "status"],
};

/** Installed in the same migration transaction as each tenant's core schema. */
export function automationMigrationSql(schema: string): string {
  const q = quotedSchema(schema);
  return `CREATE TABLE ${q}.bp_automation_events (
    sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    topic TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK(operation IN ('create','update','delete','event')),
    details JSONB NOT NULL DEFAULT '{}',
    accepted_at TIMESTAMPTZ, attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    dead_letter BOOLEAN NOT NULL DEFAULT false,
    failure_reason TEXT CHECK(failure_reason IN ('expired','enqueue_failed'))
  );
  CREATE INDEX bp_automation_pending ON ${q}.bp_automation_events(next_attempt_at, sequence)
    WHERE accepted_at IS NULL AND NOT dead_letter;
  CREATE INDEX bp_automation_occurred ON ${q}.bp_automation_events(occurred_at);
  CREATE INDEX bp_automation_accepted ON ${q}.bp_automation_events(accepted_at) WHERE accepted_at IS NOT NULL;
  CREATE FUNCTION ${q}.capture_bp_activity() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE row_data JSONB; old_data JSONB; details JSONB := '{}'; topic TEXT; op TEXT;
  BEGIN
    row_data := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
    IF TG_OP='UPDATE' THEN
      old_data := to_jsonb(OLD);
      IF NOT EXISTS (SELECT 1 FROM unnest(string_to_array(TG_ARGV[0],',')) k WHERE row_data->k IS DISTINCT FROM old_data->k)
        THEN RETURN NULL; END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenants t JOIN public.bp_tenant_bindings b ON b.frame_tenant_id=t.id
      WHERE t.schema_name=TG_TABLE_SCHEMA AND t.is_active AND b.state='ready') THEN RETURN NULL; END IF;
    op := CASE TG_OP WHEN 'INSERT' THEN 'create' WHEN 'UPDATE' THEN 'update' ELSE 'delete' END;
    topic := TG_TABLE_NAME || '.' || op;
    IF TG_TABLE_NAME='event_log' THEN
      op := 'event'; topic := CASE WHEN row_data->>'source_type'='io' THEN 'io.event' ELSE 'camera.event' END;
      details := jsonb_strip_nulls(jsonb_build_object('kioskId',row_data->'source_kiosk_id',
        'cameraId',row_data->'source_camera_id','ioBoxId',row_data->'source_iobox_id','sourceType',row_data->'source_type'));
      IF length(row_data->>'topic') <= 256 AND (row_data->>'topic') ~ '^[A-Za-z0-9_/:. -]+$' THEN details := details || jsonb_build_object('eventTopic',row_data->>'topic'); END IF;
      IF lower(row_data->'payload'->'data'->>'IsMotion') IN ('true','false') THEN
        details := details || jsonb_build_object('motion',(row_data->'payload'->'data'->>'IsMotion')::boolean);
      END IF;
      IF jsonb_typeof(row_data->'payload'->'value') IN ('number','boolean') THEN
        details := details || jsonb_build_object('value',row_data->'payload'->'value');
      END IF;
      IF (row_data->'payload'->>'kind') ~ '^[A-Za-z0-9_.:-]{1,64}$' THEN details := details || jsonb_build_object('kind',row_data->'payload'->>'kind'); END IF;
      IF (row_data->'payload'->>'action') ~ '^[A-Za-z0-9_.:-]{1,64}$' THEN details := details || jsonb_build_object('action',row_data->'payload'->>'action'); END IF;
      IF (row_data->'payload'->>'code') ~ '^[A-Za-z0-9_.:-]{1,64}$' THEN details := details || jsonb_build_object('code',row_data->'payload'->>'code'); END IF;
    END IF;
    EXECUTE format('INSERT INTO %I.bp_automation_events(topic,resource_type,resource_id,operation,details) VALUES($1,$2,$3,$4,$5)', TG_TABLE_SCHEMA)
      USING topic,TG_TABLE_NAME,row_data->>'id',op,details;
    RETURN NULL;
  END $$;
  ${Object.entries(AUTOMATION_TABLES)
    .map(
      ([
        table,
        fields,
      ]) => `CREATE TRIGGER ${table}_bp_activity AFTER INSERT OR UPDATE OR DELETE ON ${q}."${table}"
    FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_activity('${fields.join(",")}');`,
    )
    .join("\n")}
  CREATE TRIGGER event_log_bp_activity AFTER INSERT ON ${q}.event_log FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_activity('');`;
}

export async function readyBinding(
  db: DbAdapter,
  installation: string,
  bpTenant: string,
) {
  return db.get<{ id: string; schema_name: string }>(
    `SELECT t.id,t.schema_name FROM public.bp_tenant_bindings b
    JOIN public.tenants t ON t.id=b.frame_tenant_id WHERE b.installation_id=? AND b.bp_tenant_id=?
    AND b.state='ready' AND t.is_active`,
    [installation, bpTenant],
  );
}

/** No provisioning or caller-supplied schema selection on the automation boundary. */
export async function requireAutomationBinding(
  db: DbAdapter,
  installation: string,
  bpTenant: string,
) {
  const binding = await readyBinding(db, installation, bpTenant);
  if (!binding)
    throw createError({
      statusCode: 403,
      statusMessage: "Active Frame automation binding required",
    });
  return binding;
}

export async function recordActivity(
  db: DbAdapter,
  topic: string,
  resourceType: string,
  resourceId: string,
  details: Activity["details"],
) {
  const safe = ActivityDetailsSchema.parse(details);
  // Called within the already validated BP tenant transaction. The exact current schema determines scope.
  await db.run(
    `INSERT INTO bp_automation_events(topic,resource_type,resource_id,operation,details)
    SELECT ?,?,?,'event',?::jsonb WHERE EXISTS (SELECT 1 FROM public.tenants t JOIN public.bp_tenant_bindings b
      ON b.frame_tenant_id=t.id WHERE t.schema_name=current_schema() AND t.is_active AND b.state='ready')`,
    [topic, resourceType, resourceId, JSON.stringify(safe)],
  );
}

function activity(row: Record<string, unknown>): Activity {
  return ActivitySchema.parse({
    id: row.id,
    sequence: String(row.sequence),
    occurredAt: new Date(row.occurred_at as string).toISOString(),
    topic: row.topic,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    operation: row.operation,
    details: row.details,
  });
}

// A separate migration updates installations that already applied the original outbox DDL.
export function automationCellStreamMigrationSql(schema: string): string {
  const q = quotedSchema(schema);
  const fields = [...AUTOMATION_TABLES.layout_cells!, "stream_selector"].join(",");
  return `DROP TRIGGER layout_cells_bp_activity ON ${q}.layout_cells;
    CREATE TRIGGER layout_cells_bp_activity AFTER INSERT OR UPDATE OR DELETE ON ${q}.layout_cells
    FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_activity('${fields}');`;
}

export function automationLayoutTimeoutMigrationSql(schema: string): string {
  const q = quotedSchema(schema);
  const fields = [...AUTOMATION_TABLES.layouts!, "idle_timeout_seconds", "cooling_timeout_seconds"].join(",");
  return `DROP TRIGGER layouts_bp_activity ON ${q}.layouts;
    CREATE TRIGGER layouts_bp_activity AFTER INSERT OR UPDATE OR DELETE ON ${q}.layouts
    FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_activity('${fields}');`;
}

export function automationEditableMetadataMigrationSql(schema: string): string {
  const q = quotedSchema(schema);
  const additions = { labels: ["description", "color"], kiosks: ["description"], entities: ["description"] };
  return Object.entries(additions).map(([table, extra]) => {
    const fields = [...AUTOMATION_TABLES[table]!, ...extra].join(",");
    return `DROP TRIGGER ${table}_bp_activity ON ${q}."${table}";
      CREATE TRIGGER ${table}_bp_activity AFTER INSERT OR UPDATE OR DELETE ON ${q}."${table}"
      FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_activity('${fields}');`;
  }).join("\n");
}

// Joins refresh the resource whose configuration exposes the relationship.
export const AUTOMATION_RELATIONSHIPS = {
  display_layouts: ["displays", "display_id"],
  camera_labels: ["cameras", "camera_id"],
  device_labels: ["camera_devices", "device_id"],
  kiosk_labels: ["kiosks", "kiosk_id"],
  layout_labels: ["layouts", "layout_id"],
} as const;

export function automationRelationshipMigrationSql(schema: string): string {
  const q = quotedSchema(schema);
  return `CREATE FUNCTION ${q}.capture_bp_relationship_activity() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE old_data JSONB; new_data JSONB; parent_id TEXT; parent_exists BOOLEAN;
  BEGIN
    IF TG_OP <> 'INSERT' THEN old_data := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN new_data := to_jsonb(NEW); END IF;
    IF TG_OP='UPDATE' AND old_data IS NOT DISTINCT FROM new_data THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenants t JOIN public.bp_tenant_bindings b ON b.frame_tenant_id=t.id
      WHERE t.schema_name=TG_TABLE_SCHEMA AND t.is_active AND b.state='ready') THEN RETURN NULL; END IF;
    FOR parent_id IN SELECT DISTINCT value FROM unnest(ARRAY[old_data->>TG_ARGV[1],new_data->>TG_ARGV[1]]) ids(value)
      WHERE value IS NOT NULL LOOP
      -- A raw FK cascade must not refresh the parent that is already deleted.
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I WHERE id=$1)', TG_TABLE_SCHEMA, TG_ARGV[0])
        INTO parent_exists USING parent_id;
      IF parent_exists THEN
        EXECUTE format('INSERT INTO %I.bp_automation_events(topic,resource_type,resource_id,operation,details) VALUES($1,$2,$3,$4,$5)', TG_TABLE_SCHEMA)
          USING TG_ARGV[0] || '.update', TG_ARGV[0], parent_id, 'update', '{}'::jsonb;
      END IF;
    END LOOP;
    RETURN NULL;
  END $$;
  ${Object.entries(AUTOMATION_RELATIONSHIPS).map(([table, [parent, key]]) =>
    `CREATE TRIGGER ${table}_bp_relation_activity AFTER INSERT OR UPDATE OR DELETE ON ${q}."${table}"
      FOR EACH ROW EXECUTE FUNCTION ${q}.capture_bp_relationship_activity('${parent}','${key}');`,
  ).join("\n")}`;
}

export async function readActivities(db: DbAdapter, schema: string) {
  return db.withSearchPath(schema, async () => {
    // This is a recent snapshot, not a cursor: concurrent transactions may commit out of sequence.
    const rows = await db.all(
      `SELECT * FROM bp_automation_events ORDER BY sequence DESC LIMIT 200`,
    );
    return rows.map(activity);
  });
}

export interface AutomationPublisher {
  publish(tenantId: string, event: Activity): Promise<void>;
  active(tenantId: string): boolean;
}

/** Each pending row is selected independently: out-of-order commits cannot be skipped. */
export async function relayActivities(
  db: DbAdapter,
  installation: string,
  publisher: AutomationPublisher,
): Promise<number> {
  let count = 0;
  const bindings = await db.all<{ bp_tenant_id: string; schema_name: string }>(
    `SELECT b.bp_tenant_id,t.schema_name FROM public.bp_tenant_bindings b
    JOIN public.tenants t ON t.id=b.frame_tenant_id WHERE b.installation_id=?`,
    [installation],
  );
  for (const binding of bindings) {
    await db.withSearchPath(binding.schema_name, async () => {
      // Expiry applies even when BP or the local binding has been disabled.
      await db.run(
        "UPDATE bp_automation_events SET dead_letter=true,failure_reason='expired' WHERE accepted_at IS NULL AND NOT dead_letter AND occurred_at < now()-interval '7 days'",
      );
      await db.run(
        "DELETE FROM bp_automation_events WHERE accepted_at < now()-interval '7 days' OR (dead_letter AND occurred_at < now()-interval '30 days')",
      );
      if (!publisher.active(binding.bp_tenant_id)) return;
      // SKIP LOCKED is also the lease. A crash releases locks; the same UUID is retried.
      await db.transaction(async () => {
        const rows =
          await db.all(`SELECT * FROM bp_automation_events WHERE accepted_at IS NULL AND NOT dead_letter
          AND next_attempt_at <= now() ORDER BY sequence FOR UPDATE SKIP LOCKED LIMIT 50`);
        for (const row of rows) {
          if (
            !publisher.active(binding.bp_tenant_id) ||
            !(await readyBinding(db, installation, binding.bp_tenant_id))
          )
            break;
          try {
            await publisher.publish(binding.bp_tenant_id, activity(row));
            await db.run(
              "UPDATE bp_automation_events SET accepted_at=now() WHERE id=?",
              [String(row.id)],
            );
            count++;
          } catch {
            await db.run(
              `UPDATE bp_automation_events SET attempts=attempts+1,
              next_attempt_at=now()+least(300,power(2,least(attempts,8))) * interval '1 second',
              dead_letter=(attempts >= 19), failure_reason=CASE WHEN attempts >= 19 THEN 'enqueue_failed' ELSE NULL END WHERE id=?`,
              [String(row.id)],
            );
          }
        }
      });
    });
  }
  return count;
}

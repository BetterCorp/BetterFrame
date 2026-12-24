import type { DbAdapter } from "./db-adapter.js";
import { PUBLIC_MIGRATIONS } from "./migrations-pg.js";
import { automationMigrationSql, automationCellStreamMigrationSql, automationLayoutTimeoutMigrationSql, automationEditableMetadataMigrationSql, automationRelationshipMigrationSql } from "../bp-automation.js";
import { OWNED_RESOURCE_TABLES } from "./resource-ownership.js";

// BP extensions deliberately use stable IDs independently of core migration positions.
const ownershipSql: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS bp_resource_owners (\n    resource_type TEXT NOT NULL,\n    resource_id TEXT NOT NULL,\n    owner_issuer TEXT NOT NULL,\n    owner_subject TEXT NOT NULL,\n    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),\n    PRIMARY KEY (resource_type, resource_id)\n  )",
  "CREATE INDEX IF NOT EXISTS bp_resource_owners_principal ON bp_resource_owners(owner_issuer, owner_subject, resource_type, resource_id)",
  "CREATE OR REPLACE FUNCTION delete_bp_resource_owner() RETURNS trigger LANGUAGE plpgsql AS $$\n    BEGIN\n      EXECUTE format('DELETE FROM %I.bp_resource_owners WHERE resource_type = $1 AND resource_id = $2', TG_TABLE_SCHEMA)\n        USING TG_TABLE_NAME, OLD.id::text;\n      RETURN OLD;\n    END\n  $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'cameras'::regclass AND tgname = 'cameras_bp_owner_cleanup') THEN\n          CREATE TRIGGER cameras_bp_owner_cleanup AFTER DELETE ON cameras FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'camera_devices'::regclass AND tgname = 'camera_devices_bp_owner_cleanup') THEN\n          CREATE TRIGGER camera_devices_bp_owner_cleanup AFTER DELETE ON camera_devices FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'kiosks'::regclass AND tgname = 'kiosks_bp_owner_cleanup') THEN\n          CREATE TRIGGER kiosks_bp_owner_cleanup AFTER DELETE ON kiosks FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'displays'::regclass AND tgname = 'displays_bp_owner_cleanup') THEN\n          CREATE TRIGGER displays_bp_owner_cleanup AFTER DELETE ON displays FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'layouts'::regclass AND tgname = 'layouts_bp_owner_cleanup') THEN\n          CREATE TRIGGER layouts_bp_owner_cleanup AFTER DELETE ON layouts FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'entities'::regclass AND tgname = 'entities_bp_owner_cleanup') THEN\n          CREATE TRIGGER entities_bp_owner_cleanup AFTER DELETE ON entities FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'labels'::regclass AND tgname = 'labels_bp_owner_cleanup') THEN\n          CREATE TRIGGER labels_bp_owner_cleanup AFTER DELETE ON labels FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'ioboxes'::regclass AND tgname = 'ioboxes_bp_owner_cleanup') THEN\n          CREATE TRIGGER ioboxes_bp_owner_cleanup AFTER DELETE ON ioboxes FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'cloud_accounts'::regclass AND tgname = 'cloud_accounts_bp_owner_cleanup') THEN\n          CREATE TRIGGER cloud_accounts_bp_owner_cleanup AFTER DELETE ON cloud_accounts FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'firmware_releases'::regclass AND tgname = 'firmware_releases_bp_owner_cleanup') THEN\n          CREATE TRIGGER firmware_releases_bp_owner_cleanup AFTER DELETE ON firmware_releases FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'os_update_releases'::regclass AND tgname = 'os_update_releases_bp_owner_cleanup') THEN\n          CREATE TRIGGER os_update_releases_bp_owner_cleanup AFTER DELETE ON os_update_releases FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "DO $$ BEGIN\n        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'ablesign_accounts'::regclass AND tgname = 'ablesign_accounts_bp_owner_cleanup') THEN\n          CREATE TRIGGER ablesign_accounts_bp_owner_cleanup AFTER DELETE ON ablesign_accounts FOR EACH ROW EXECUTE FUNCTION delete_bp_resource_owner();\n        END IF;\n      END $$",
  "CREATE TABLE IF NOT EXISTS bp_owner_bootstraps (migration_id TEXT PRIMARY KEY, owner_issuer TEXT NOT NULL, owner_subject TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
];
const bindingSql =
  "CREATE TABLE IF NOT EXISTS public.bp_tenant_bindings (\n    installation_id TEXT NOT NULL,\n    bp_tenant_id TEXT NOT NULL,\n    frame_tenant_id UUID NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE RESTRICT,\n    state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('provisioning', 'ready', 'suspended', 'archived')),\n    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),\n    PRIMARY KEY (installation_id, bp_tenant_id)\n  )";

async function ledgers(db: DbAdapter): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS public.bp_schema_migrations (
   schema_name TEXT NOT NULL, migration_id TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY(schema_name,migration_id));
 CREATE TABLE IF NOT EXISTS public.bp_legacy_migration_history (
   schema_name TEXT NOT NULL, source_lineage TEXT NOT NULL, version INTEGER NOT NULL,
   applied_at TIMESTAMPTZ NOT NULL, archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY(schema_name,source_lineage,version))`);
}
async function applied(
  db: DbAdapter,
  schema: string,
  id: string,
): Promise<boolean> {
  return !!(await db.get(
    "SELECT 1 FROM public.bp_schema_migrations WHERE schema_name = ? AND migration_id = ?",
    [schema, id],
  ));
}
async function step(
  db: DbAdapter,
  schema: string,
  id: string,
  sql: string,
): Promise<void> {
  if (await applied(db, schema, id)) return;
  await db.exec(sql);
  await db.run(
    "INSERT INTO public.bp_schema_migrations(schema_name,migration_id) VALUES(?,?)",
    [schema, id],
  );
}
async function versions(db: DbAdapter, schema: string): Promise<number[]> {
  return (
    await db.all<{ version: number }>(
      "SELECT version FROM public.schema_migrations WHERE schema_name = ? ORDER BY version",
      [schema],
    )
  ).map((row) => row.version);
}
function contiguous(rows: number[], last: number): boolean {
  return rows.length === last && rows.every((n, i) => n === i + 1);
}
async function table(
  db: DbAdapter,
  schema: string,
  name: string,
): Promise<boolean> {
  return !!(await db.get(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
    [schema, name],
  ));
}
async function columns(
  db: DbAdapter,
  schema: string,
  name: string,
): Promise<string[]> {
  return (
    await db.all<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
      [schema, name],
    )
  ).map((row) => row.column_name);
}
async function archive(
  db: DbAdapter,
  schema: string,
  lineage: string,
  watermark: number,
): Promise<void> {
  // INSERT SELECT preserves PostgreSQL's full timestamp precision and original versions.
  await db.run(
    `INSERT INTO public.bp_legacy_migration_history(schema_name,source_lineage,version,applied_at)
   SELECT schema_name,?,version,applied_at FROM public.schema_migrations WHERE schema_name = ? AND version > ?`,
    [lineage, schema, watermark],
  );
  await db.run(
    "DELETE FROM public.schema_migrations WHERE schema_name = ? AND version > ?",
    [schema, watermark],
  );
}
function unsupported(schema: string): never {
  throw new Error(
    `Unrecognized historical BP migration state in ${schema}; original history was retained`,
  );
}

/** Runs under initDb's outer transaction and advisory lock, before core public migrations. */
export async function initializeBpMigrations(db: DbAdapter): Promise<void> {
  await ledgers(db);
  if (await applied(db, "public_global", "tenant-bindings.v1")) return;
  const rows = await versions(db, "public_global");
  const exists = await table(db, "public", "bp_tenant_bindings");
  if (!exists && rows.some((n) => n > 13)) {
    // Canonical public14 adds pairing authorization; historical BP public14
    // created bindings instead. Identify the former positively before trusting
    // its overlapping version, and reject any stranded BP ownership artifacts.
    const canonicalAuthorization = await db.get(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name='iobox_pairing_claims'
         AND column_name='authorized_at' AND data_type='timestamp with time zone'
         AND is_nullable='YES'`,
    );
    const strandedOwnership = await db.get(
      `SELECT 1 FROM information_schema.tables
       WHERE table_name IN ('bp_resource_owners','bp_owner_bootstraps') LIMIT 1`,
    );
    const strandedHistory = await db.get(
      "SELECT 1 FROM public.bp_legacy_migration_history LIMIT 1",
    );
    const last = rows.at(-1)!;
    if (
      !contiguous(rows, last) ||
      last > PUBLIC_MIGRATIONS.length ||
      !canonicalAuthorization ||
      strandedOwnership ||
      strandedHistory
    )
      unsupported("public_global");
  }
  if (exists) {
    if (!contiguous(rows, 14)) unsupported("public_global");
    if (
      (await columns(db, "public", "iobox_pairing_claims")).includes("authorized_at")
    )
      unsupported("public_global");
    const names = await columns(db, "public", "bp_tenant_bindings");
    if (
      names.join(",") !==
      "installation_id,bp_tenant_id,frame_tenant_id,state,created_at"
    )
      unsupported("public_global");
    const constraints = await db.all<{
      contype: string;
      conkey: string;
      confdeltype: string;
      target: string;
    }>(`SELECT contype,conkey::text,confdeltype,confrelid::regclass::text AS target
     FROM pg_constraint WHERE conrelid='public.bp_tenant_bindings'::regclass`);
    if (
      !constraints.some((c) => c.contype === "p" && c.conkey === "{1,2}") ||
      !constraints.some((c) => c.contype === "u" && c.conkey === "{3}") ||
      !constraints.some(
        (c) =>
          c.contype === "f" &&
          c.conkey === "{3}" &&
          c.confdeltype === "r" &&
          ["tenants", "public.tenants"].includes(c.target),
      )
    )
      unsupported("public_global");
    await archive(db, "public_global", "bp-public-14", 13);
  }
}
/** Applied after core public tables exist. */
export async function applyBpPublicMigrations(db: DbAdapter): Promise<void> {
  await step(db, "public_global", "tenant-bindings.v1", bindingSql);
}

/** Only the two complete historical test lineages are eligible for reconciliation. */
export async function reconcileLegacyBpTenant(
  db: DbAdapter,
  schema: string,
): Promise<void> {
  if (await applied(db, schema, "resource-ownership.v1")) return;
  if (!(await table(db, schema, "bp_resource_owners"))) {
    const priorVersions = await versions(db, schema);
    const historicalBp = await db.get(
      "SELECT 1 FROM public.bp_legacy_migration_history WHERE schema_name='public_global' AND source_lineage='bp-public-14'",
    );
    if (
      (await table(db, schema, "bp_owner_bootstraps")) ||
      (historicalBp && priorVersions.length > 0)
    )
      unsupported(schema);
    return;
  }
  const rows = await versions(db, schema),
    version = rows.at(-1);
  if ((version !== 166 && version !== 170) || !contiguous(rows, version))
    unsupported(schema);
  const ownerNames = await columns(db, schema, "bp_resource_owners");
  const markerNames = await columns(db, schema, "bp_owner_bootstraps");
  if (
    ownerNames.join(",") !==
      "resource_type,resource_id,owner_issuer,owner_subject,created_at" ||
    markerNames.join(",") !==
      "migration_id,owner_issuer,owner_subject,applied_at"
  )
    unsupported(schema);
  const types = await db.all<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    "SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema = ? AND table_name IN ('bp_resource_owners','bp_owner_bootstraps')",
    [schema],
  );
  if (
    types.some(
      (c) =>
        c.is_nullable !== "NO" ||
        c.data_type !==
          (c.column_name.endsWith("_at") ? "timestamp with time zone" : "text"),
    )
  )
    unsupported(schema);
  const constraints = await db.all<{ table_name: string; definition: string }>(
    `SELECT c.relname AS table_name, pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname = ? AND c.relname IN ('bp_resource_owners','bp_owner_bootstraps') AND k.contype='p'`,
    [schema],
  );
  if (
    !constraints.some(
      (c) =>
        c.table_name === "bp_resource_owners" &&
        c.definition === "PRIMARY KEY (resource_type, resource_id)",
    ) ||
    !constraints.some(
      (c) =>
        c.table_name === "bp_owner_bootstraps" &&
        c.definition === "PRIMARY KEY (migration_id)",
    )
  )
    unsupported(schema);
  for (const name of OWNED_RESOURCE_TABLES) {
    const trigger = await db.get<{
      body: string;
      tgtype: number;
      tgenabled: string;
      tgnargs: number;
      conditional: boolean;
      function_schema: string;
    }>(
      `SELECT p.prosrc AS body,t.tgtype,t.tgenabled,t.tgnargs,(t.tgqual IS NOT NULL) AS conditional,fn.nspname AS function_schema FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace fn ON fn.oid=p.pronamespace WHERE n.nspname = ? AND c.relname = ? AND t.tgname = ?`,
      [schema, name, name + "_bp_owner_cleanup"],
    );
    const expected =
      "BEGIN EXECUTE format('DELETE FROM %I.bp_resource_owners WHERE resource_type = $1 AND resource_id = $2', TG_TABLE_SCHEMA) USING TG_TABLE_NAME, OLD.id::text; RETURN OLD; END";
    if (
      !trigger ||
      trigger.body.replace(/\s+/g, " ").trim() !== expected ||
      trigger.tgtype !== 9 ||
      trigger.tgenabled !== "O" ||
      trigger.tgnargs !== 0 ||
      trigger.conditional ||
      trigger.function_schema !== schema
    )
      unsupported(schema);
  }
  const entityColumns = await columns(db, schema, "entities");
  const web = entityColumns.includes("smart_url_json"),
    overlay = await table(db, schema, "overlay_templates");
  if (
    web !== (version === 170) ||
    overlay !== (version === 170) ||
    entityColumns.includes("web_permissions_json")
  )
    unsupported(schema);
  for (const name of [
    "trusted_cas",
    "simple_vms_sources",
    "hostname_overrides",
  ])
    if (await table(db, schema, name)) unsupported(schema);
  if ((await columns(db, schema, "displays")).includes("native_name"))
    unsupported(schema);
  await archive(
    db,
    schema,
    `bp-tenant-${version}`,
    version === 166 ? 150 : 153,
  );
  // The complete historical ownership schema is already present; the stable step
  // will verify its idempotent DDL after canonical core upgrades have completed.
}
export async function applyBpTenantMigrations(
  db: DbAdapter,
  schema: string,
): Promise<void> {
  await ledgers(db);
  await step(db, schema, "resource-ownership.v1", ownershipSql.join(";\n"));
  await step(
    db,
    schema,
    "automation-outbox.v1",
    automationMigrationSql(schema),
  );
  await step(
    db, schema, "automation-cell-stream.v1", automationCellStreamMigrationSql(schema),
  );
  await step(
    db, schema, "automation-layout-timeouts.v1", automationLayoutTimeoutMigrationSql(schema),
  );
  await step(
    db, schema, "automation-editable-metadata.v1", automationEditableMetadataMigrationSql(schema),
  );
  await step(
    db, schema, "automation-relationships.v1", automationRelationshipMigrationSql(schema),
  );
}

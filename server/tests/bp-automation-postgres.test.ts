import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { PgAdapter } from "../src/shared/db/pg-adapter.js";
import { initDb, createTenantSchema } from "../src/shared/db/init.js";
import {
  TENANT_MIGRATIONS,
  PUBLIC_MIGRATIONS,
} from "../src/shared/db/migrations-pg.js";
import {
  AUTOMATION_TABLES,
  readActivities,
  relayActivities,
  type Activity,
} from "../src/shared/bp-automation.js";
import { bindExistingBpTenant } from "../src/shared/admin/bp-tenants.js";
import { uuidv7 } from "uuidv7";
import { legacyTenantSchemaName } from "../src/shared/db/tenant-schema.js";

const pg = process.env.BF_TEST_PG_URL;
const log = { info() {}, warn() {} };
const frozen = JSON.parse(
  readFileSync(
    new URL("./fixtures/bp-migrations-2026-11.json", import.meta.url),
    "utf8",
  ),
) as {
  public: string[];
  core: string[];
  ownership166: string[];
  ownership170: string[];
  checkpoint: string;
};
// Frozen from PR39 b1d242c (170) and deployed 257523f (166). Do not build old schemas using current DDL.
async function fixture(
  run: (db: PgAdapter, config: Parameters<typeof initDb>[0]) => Promise<void>,
) {
  const admin = new PgAdapter(pg!);
  const name = "bf_auto_" + randomBytes(8).toString("hex");
  await admin.exec(`CREATE DATABASE "${name}"`);
  const url = new URL(pg!);
  url.pathname = "/" + name;
  const config = {
    url: url.toString(),
    host: "",
    port: 5432,
    user: "",
    password: "",
    database: name,
    poolMax: 8,
  };
  const db = new PgAdapter(config.url);
  try {
    await run(db, config);
  } finally {
    await db.close();
    await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.close();
  }
}
async function historical(
  db: PgAdapter,
  version: 166 | 170 | 180,
  publicVersion = PUBLIC_MIGRATIONS.length,
) {
  await db.exec(
    `CREATE TABLE public.schema_migrations(schema_name TEXT NOT NULL,version INTEGER NOT NULL,applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(schema_name,version))`,
  );
  const publicSql = version === 180 ? PUBLIC_MIGRATIONS.slice(0, publicVersion) : frozen.public;
  for (let i = 0; i < publicSql.length; i++) {
    await db.exec(publicSql[i]!);
    await db.run(
      "INSERT INTO public.schema_migrations(schema_name,version,applied_at) VALUES('public_global',?,'2026-11-01T01:02:03.123456Z')",
      [i + 1],
    );
  }
  await db.exec("CREATE SCHEMA tenant_fixture");
  await db.exec(
    "INSERT INTO public.tenants(name,slug,schema_name,is_active) VALUES('Default','default','public',true),('Fixture','fixture','tenant_fixture',true)",
  );
  const sql =
    version === 180
      ? TENANT_MIGRATIONS
      : version === 166
        ? [...frozen.core.slice(0, 150), ...frozen.ownership166]
        : [...frozen.core, ...frozen.ownership170, frozen.checkpoint];
  for (const schema of ["public", "tenant_fixture"])
    await db.withSearchPath(schema, async () => {
      for (let i = 0; i < sql.length; i++) {
        await db.exec(sql[i]!);
        await db.run(
          "INSERT INTO public.schema_migrations(schema_name,version,applied_at) VALUES(?,?,'2026-11-01T01:02:03.123456Z')",
          [schema, i + 1],
        );
      }
      await db.exec(
        "INSERT INTO layouts(id,name) VALUES('existing-layout','Preserved')",
      );
      await db.exec(
        "INSERT INTO entities(id,name,type,web_url) VALUES('existing-entity','Existing web','web','https://content.test')",
      );
      await db.run(
        `INSERT INTO layout_cells(id,layout_id,content_type,entity_id,options) VALUES('existing-cell','existing-layout','web','existing-entity',?::jsonb)`,
        [
          JSON.stringify({
            smart_url: {
              login_detect_url: "/legacy",
              steps: [{ type: "click", selector: "#legacy" }],
            },
          }),
        ],
      );
      if (version !== 166)
        await db.run(
          "UPDATE entities SET smart_url_json=?::jsonb WHERE id='existing-entity'",
          [
            JSON.stringify({
              login_detect_url: "/configured",
              steps: [{ type: "click", selector: "#configured" }],
            }),
          ],
        );
      if (version !== 180)
        await db.exec(
          "INSERT INTO bp_resource_owners(resource_type,resource_id,owner_issuer,owner_subject) VALUES('layouts','existing-layout','https://auth.test','existing-owner')",
        );
    });
}
for (const { version, publicVersion } of [
  { version: 166, publicVersion: 14 },
  { version: 170, publicVersion: 14 },
  { version: 180, publicVersion: 13 },
  { version: 180, publicVersion: 14 },
  { version: 180, publicVersion: PUBLIC_MIGRATIONS.length },
] as const)
  test(
    `frozen tenant${version}/public${publicVersion} database upgrades atomically to canonical master plus independent BP migrations`,
    { skip: !pg },
    () =>
      fixture(async (db, config) => {
        await historical(db, version, publicVersion);
        // Await both initializers even on failure: dropping the fixture while a
        // sibling is still running masks the original error with a disconnect.
        const results = await Promise.allSettled([
          initDb(config, log),
          initDb(config, log),
        ]);
        const opens = results.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        try {
          for (const result of results)
            if (result.status === "rejected") throw result.reason;
          for (const schema of ["public", "tenant_fixture"])
            await db.withSearchPath(schema, async () => {
              assert.equal(
                (await db.get<{ name: string }>(
                  "SELECT name FROM layouts WHERE id='existing-layout'",
                ))!.name,
                "Preserved",
              );
              assert.equal(
                Number(
                  (await db.get<{ version: number }>(
                    "SELECT max(version) AS version FROM public.schema_migrations WHERE schema_name=?",
                    [schema],
                  ))!.version,
                ),
                TENANT_MIGRATIONS.length,
              );
              assert.ok(
                (await db.get("SELECT 1 FROM simple_vms_sources LIMIT 0")) ===
                  undefined,
              );
              const entries = await db.all(
                "SELECT migration_id FROM public.bp_schema_migrations WHERE schema_name=?",
                [schema],
              );
              assert.equal(entries.length, 6);
              assert.deepEqual(
                (await db.get<{ smart_url_json: unknown }>(
                  "SELECT smart_url_json FROM entities WHERE id='existing-entity'",
                ))!.smart_url_json,
                {
                  login_detect_url: version === 166 ? "/legacy" : "/configured",
                  steps: [
                    {
                      type: "click",
                      selector: version === 166 ? "#legacy" : "#configured",
                    },
                  ],
                },
                "backfill missing web auth while preserving explicit configuration",
              );
              const archive = await db.all<{ version: number; stamp: string }>(
                "SELECT version,to_char(applied_at,'YYYY-MM-DD HH24:MI:SS.US') AS stamp FROM public.bp_legacy_migration_history WHERE schema_name=? ORDER BY version",
                [schema],
              );
              assert.equal(
                archive.length,
                version === 166 ? 16 : version === 170 ? 17 : 0,
              );
              assert.ok(
                archive.every(
                  (row) => row.stamp === "2026-11-01 01:02:03.123456",
                ),
              );
              if (version !== 180) {
                assert.equal(
                  (await db.get<{ owner_subject: string }>(
                    "SELECT owner_subject FROM bp_resource_owners WHERE resource_id='existing-layout'",
                  ))!.owner_subject,
                  "existing-owner",
                );
                await db.exec("DELETE FROM layouts WHERE id='existing-layout'");
                assert.equal(
                  await db.get(
                    "SELECT 1 FROM bp_resource_owners WHERE resource_id='existing-layout'",
                  ),
                  undefined,
                );
              }
              const installed = await db.all<{ relname: string }>(
                `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=? AND t.tgname LIKE '%_bp_activity' ORDER BY c.relname`,
                [schema],
              );
              assert.deepEqual(
                installed.map((t) => t.relname),
                [...Object.keys(AUTOMATION_TABLES), "event_log"].sort(),
              );
            });
          assert.equal(
            (
              await db.all(
                "SELECT 1 FROM public.bp_legacy_migration_history WHERE schema_name='public_global'",
              )
            ).length,
            version === 180 ? 0 : 1,
          );
        } finally {
          for (const open of opens) await open.close();
        }
      }),
  );
for (const drift of [
  "missing-marker",
  "wrong-marker-type",
  "stranded-ownership",
  "stranded-history",
  "ledger-gap",
  "future-ledger",
] as const)
  test(
    `canonical public history refuses ${drift} before installing BP`,
    { skip: !pg },
    () =>
      fixture(async (db, config) => {
        await historical(db, 180);
        if (drift === "missing-marker")
          await db.exec(
            "ALTER TABLE public.iobox_pairing_claims DROP COLUMN authorized_at",
          );
        if (drift === "wrong-marker-type")
          await db.exec(
            "ALTER TABLE public.iobox_pairing_claims ALTER COLUMN authorized_at TYPE TEXT USING authorized_at::text",
          );
        if (drift === "stranded-ownership")
          await db.exec("CREATE TABLE tenant_fixture.bp_resource_owners(id TEXT)");
        if (drift === "stranded-history")
          await db.exec(`CREATE TABLE public.bp_legacy_migration_history (
            schema_name TEXT NOT NULL, source_lineage TEXT NOT NULL, version INTEGER NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL, archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY(schema_name,source_lineage,version));
            INSERT INTO public.bp_legacy_migration_history(schema_name,source_lineage,version,applied_at)
            VALUES('public_global','bp-public-14',14,now())`);
        if (drift === "ledger-gap")
          await db.exec(
            "DELETE FROM public.schema_migrations WHERE schema_name='public_global' AND version=14",
          );
        if (drift === "future-ledger")
          await db.run(
            "INSERT INTO public.schema_migrations(schema_name,version) VALUES('public_global',?)",
            [PUBLIC_MIGRATIONS.length + 1],
          );
        const before = await db.all(
          "SELECT * FROM public.schema_migrations ORDER BY schema_name,version",
        );
        await assert.rejects(
          initDb(config, log),
          /Unrecognized historical BP migration state/,
        );
        assert.deepEqual(
          await db.all(
            "SELECT * FROM public.schema_migrations ORDER BY schema_name,version",
          ),
          before,
        );
        assert.equal(
          await db.get(
            "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='bp_schema_migrations'",
          ),
          undefined,
        );
      }),
  );
for (const drift of [
  "partial-ledger",
  "trigger-disabled",
  "hybrid-core",
  "hybrid-public",
  "missing-binding",
  "missing-ownership",
] as const)
  test(
    `historical upgrade refuses ${drift} and retains the original ledger`,
    { skip: !pg },
    () =>
      fixture(async (db, config) => {
        await historical(db, 170);
        if (drift === "partial-ledger")
          await db.exec(
            "DELETE FROM public.schema_migrations WHERE schema_name='tenant_fixture' AND version=160",
          );
        if (drift === "trigger-disabled")
          await db.exec(
            "ALTER TABLE tenant_fixture.cameras DISABLE TRIGGER cameras_bp_owner_cleanup",
          );
        if (drift === "hybrid-core")
          await db.exec("CREATE TABLE tenant_fixture.trusted_cas(id TEXT)");
        if (drift === "hybrid-public")
          await db.exec(
            "ALTER TABLE public.iobox_pairing_claims ADD COLUMN authorized_at TIMESTAMPTZ",
          );
        if (drift === "missing-binding")
          await db.exec("DROP TABLE public.bp_tenant_bindings");
        if (drift === "missing-ownership")
          await db.exec(
            "DROP TABLE tenant_fixture.bp_resource_owners; DROP TABLE tenant_fixture.bp_owner_bootstraps",
          );
        const before = await db.all(
          "SELECT * FROM public.schema_migrations ORDER BY schema_name,version",
        );
        await assert.rejects(
          initDb(config, log),
          /Unrecognized historical BP migration state/,
        );
        assert.deepEqual(
          await db.all(
            "SELECT * FROM public.schema_migrations ORDER BY schema_name,version",
          ),
          before,
        );
        assert.equal(
          await db.get(
            "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='bp_schema_migrations'",
          ),
          undefined,
        );
      }),
  );

test(
  "automation capture is transactional, scoped, safe and retries late commits by stable ID",
  { skip: !pg },
  (t) =>
    fixture(async (db, config) => {
      const opened = await initDb(config, log);
      const other = new PgAdapter(config.url);
      try {
        const tenants = [];
        for (const slug of ["alpha", "beta", "unbound"]) {
          const tenant = await opened.repo.createTenant({ name: slug, slug });
          await createTenantSchema(db, slug, log);
          tenants.push(tenant);
        }
        const [a, b, u] = tenants;
        const bpA = uuidv7(),
          bpB = uuidv7();
        await bindExistingBpTenant(opened.repo, "automation-test", bpA!, a!.id);
        await bindExistingBpTenant(opened.repo, "automation-test", bpB!, b!.id);
        const delivered: Array<[string, Activity]> = [];
        let fail = true;
        const publisher = {
          active: () => true,
          publish: async (tenant: string, event: Activity) => {
            delivered.push([tenant, event]);
            if (fail) throw Error("queue interrupted");
          },
        };
        await db.withSearchPath(a!.schema_name, async () => {
          await assert.rejects(
            db.transaction(async () => {
              await db.exec(
                "INSERT INTO layouts(id,name) VALUES('rollback','Rolled back')",
              );
              throw Error("rollback");
            }),
          );
          assert.equal((await readActivities(db, a!.schema_name)).length, 0);
          await db.exec(
            "INSERT INTO layouts(id,name) VALUES('one','Original')",
          );
          await db.exec("UPDATE layouts SET name='Updated' WHERE id='one'");
          await db.exec("DELETE FROM layouts WHERE id='one'");
          await db.exec(
            `INSERT INTO event_log(id,source_type,topic,payload) VALUES('input','io','input.triggered','{"value":true,"kind":"gpio","password":"secret","raw":{"token":"secret"}}')`,
          );
        });
        await db.withSearchPath(b!.schema_name, () =>
          db.exec("INSERT INTO layouts(id,name) VALUES('two','Other tenant')"),
        );
        await db.withSearchPath(u!.schema_name, () =>
          db.exec("INSERT INTO layouts(id,name) VALUES('unbound','Unbound')"),
        );
        assert.equal((await readActivities(db, u!.schema_name)).length, 0);
        assert.equal((await readActivities(db, b!.schema_name)).length, 1);
        const initial = await readActivities(db, a!.schema_name);
        assert.equal(initial.length, 4);
        assert.doesNotMatch(
          JSON.stringify(initial),
          /secret|password|token|raw|Original|Updated/,
        );
        assert.deepEqual(
          initial.find((e) => e.resourceId === "input")!.details,
          {
            sourceType: "io",
            kind: "gpio",
            value: true,
            eventTopic: "input.triggered",
          },
        );
        await relayActivities(db, "automation-test", publisher);
        assert.equal(delivered.length, 5);
        const firstIds = delivered.map(([, e]) => e.id).sort();
        delivered.length = 0;
        fail = false;
        await db.withSearchPath(a!.schema_name, () =>
          db.exec("UPDATE bp_automation_events SET next_attempt_at=now()"),
        );
        await db.withSearchPath(b!.schema_name, () =>
          db.exec("UPDATE bp_automation_events SET next_attempt_at=now()"),
        );
        await relayActivities(db, "automation-test", publisher);
        assert.deepEqual(delivered.map(([, e]) => e.id).sort(), firstIds);
        assert.ok(
          delivered
            .filter(([tenant]) => tenant === bpA)
            .every(([, e]) => e.resourceId !== "two"),
        );
        let release!: () => void;
        let staged!: () => void;
        const stagedPromise = new Promise<void>((resolve) => {
          staged = resolve;
        });
        const releasePromise = new Promise<void>((resolve) => {
          release = resolve;
        });
        const late = db.withSearchPath(a!.schema_name, () =>
          db.transaction(async () => {
            await db.exec(
              "INSERT INTO layouts(id,name) VALUES('late','Commits later')",
            );
            staged();
            await releasePromise;
          }),
        );
        await stagedPromise;
        await other.withSearchPath(a!.schema_name, () =>
          other.exec(
            "INSERT INTO layouts(id,name) VALUES('early','Commits first')",
          ),
        );
        delivered.length = 0;
        await relayActivities(other, "automation-test", publisher);
        assert.deepEqual(
          delivered.map(([, e]) => e.resourceId),
          ["early"],
        );
        release();
        await late;
        delivered.length = 0;
        await relayActivities(other, "automation-test", publisher);
        assert.deepEqual(
          delivered.map(([, e]) => e.resourceId),
          ["late"],
        );
        await db.run(
          "UPDATE public.bp_tenant_bindings SET state='suspended' WHERE bp_tenant_id=?",
          [bpA],
        );
        await db.withSearchPath(a!.schema_name, () =>
          db.exec("INSERT INTO layouts(id,name) VALUES('revoked','Suspended')"),
        );
        assert.equal(
          (await readActivities(db, a!.schema_name)).some(
            (e) => e.resourceId === "revoked",
          ),
          false,
        );
        delivered.length = 0;
        await relayActivities(db, "automation-test", publisher);
        assert.equal(delivered.length, 0);
        await db.run(
          "UPDATE public.bp_tenant_bindings SET state='ready' WHERE bp_tenant_id=?",
          [bpA],
        );
        await db.withSearchPath(a!.schema_name, async () => {
          const before = (await readActivities(db, a!.schema_name)).length;
          const start = performance.now();
          await db.exec(
            "DO $$ BEGIN FOR i IN 1..1000 LOOP UPDATE layouts SET name=name WHERE id='late'; END LOOP; END $$",
          );
          const filteredMs = performance.now() - start;
          assert.equal(
            (await readActivities(db, a!.schema_name)).length,
            before,
            "unchanged business fields produce no events",
          );
          const writeStart = performance.now();
          await db.exec(
            "DO $$ BEGIN FOR i IN 1..1000 LOOP UPDATE layouts SET name='Load ' || i WHERE id='late'; END LOOP; END $$",
          );
          t.diagnostic(
            `Local fixture: 1000 filtered updates ${filteredMs.toFixed(1)} ms; 1000 captured updates ${(performance.now() - writeStart).toFixed(1)} ms`,
          );
          assert.equal(
            Number(
              (await db.get<{ count: string }>(
                "SELECT count(*) FROM bp_automation_events",
              ))!.count,
            ),
            before + 1000,
          );
        });
      } finally {
        await other.close();
        await opened.close();
      }
    }),
);

test(
  "schema-name repair retains historical and stable BP ledger timestamps and ownership",
  { skip: !pg },
  () =>
    fixture(async (db, config) => {
      await historical(db, 170);
      const renameToLegacy = async (from: string, moveBp: boolean) =>
        db.transaction(async () => {
          await db.exec(`ALTER SCHEMA "${from}" RENAME TO "Tenant Fixture"`);
          await db.run(
            "UPDATE public.tenants SET schema_name='Tenant Fixture' WHERE slug='fixture'",
          );
          const ledgers = moveBp
            ? [
                "schema_migrations",
                "bp_schema_migrations",
                "bp_legacy_migration_history",
              ]
            : ["schema_migrations"];
          for (const table of ledgers)
            await db.run(
              `UPDATE public.${table} SET schema_name='Tenant Fixture' WHERE schema_name=?`,
              [from],
            );
        });
      await renameToLegacy("tenant_fixture", false);
      const first = await initDb(config, log);
      await first.close();
      const repaired = legacyTenantSchemaName("fixture");
      const before = await db.all(
        "SELECT source_lineage,version,applied_at::text,archived_at::text FROM public.bp_legacy_migration_history WHERE schema_name=? ORDER BY version",
        [repaired],
      );
      assert.equal(before.length, 17);
      const steps = await db.all(
        "SELECT migration_id,applied_at::text FROM public.bp_schema_migrations WHERE schema_name=? ORDER BY migration_id",
        [repaired],
      );
      assert.deepEqual(steps.map((step) => (step as { migration_id: string }).migration_id), [
        "automation-cell-stream.v1", "automation-editable-metadata.v1", "automation-layout-timeouts.v1", "automation-outbox.v1", "automation-relationships.v1", "resource-ownership.v1",
      ]);
      await renameToLegacy(repaired, true);
      const second = await initDb(config, log);
      await second.close();
      assert.equal(
        (await db.get<{ schema_name: string }>(
          "SELECT schema_name FROM public.tenants WHERE slug='fixture'",
        ))!.schema_name,
        repaired,
      );
      assert.deepEqual(
        await db.all(
          "SELECT source_lineage,version,applied_at::text,archived_at::text FROM public.bp_legacy_migration_history WHERE schema_name=? ORDER BY version",
          [repaired],
        ),
        before,
      );
      assert.deepEqual(
        await db.all(
          "SELECT migration_id,applied_at::text FROM public.bp_schema_migrations WHERE schema_name=? ORDER BY migration_id",
          [repaired],
        ),
        steps,
      );
      for (const table of [
        "schema_migrations",
        "bp_schema_migrations",
        "bp_legacy_migration_history",
      ])
        assert.equal(
          (
            await db.all(
              `SELECT 1 FROM public.${table} WHERE schema_name='Tenant Fixture'`,
            )
          ).length,
          0,
        );
      await db.withSearchPath(repaired, async () =>
        assert.equal(
          (await db.get<{ owner_subject: string }>(
            "SELECT owner_subject FROM bp_resource_owners WHERE resource_id='existing-layout'",
          ))!.owner_subject,
          "existing-owner",
        ),
      );
    }),
);

test(
  "disabled BP delivery expires pending rows and prunes old history without replay",
  { skip: !pg },
  () =>
    fixture(async (db, config) => {
      const opened = await initDb(config, log);
      try {
        const tenant = await opened.repo.createTenant({
          name: "Expiry",
          slug: "expiry",
        });
        await createTenantSchema(db, "expiry", log);
        const bp = uuidv7();
        await bindExistingBpTenant(opened.repo, "expiry-test", bp, tenant.id);
        await db.withSearchPath(tenant.schema_name, async () => {
          for (const id of ["recent", "expired", "old-dead", "old-accepted"])
            await db.run("INSERT INTO layouts(id,name) VALUES(?,?)", [id, id]);
          await db.exec(
            "UPDATE bp_automation_events SET occurred_at=now()-interval '8 days' WHERE resource_id='expired'",
          );
          await db.exec(
            "UPDATE bp_automation_events SET occurred_at=now()-interval '31 days',dead_letter=true,failure_reason='enqueue_failed' WHERE resource_id='old-dead'",
          );
          await db.exec(
            "UPDATE bp_automation_events SET accepted_at=now()-interval '8 days' WHERE resource_id='old-accepted'",
          );
        });
        const delivered: Activity[] = [];
        const publisher = {
          active: () => false,
          publish: async (_tenant: string, event: Activity) => {
            delivered.push(event);
          },
        };
        assert.equal(await relayActivities(db, "expiry-test", publisher), 0);
        assert.equal(delivered.length, 0);
        await db.withSearchPath(tenant.schema_name, async () => {
          assert.deepEqual(
            (
              await db.all<{ resource_id: string }>(
                "SELECT resource_id FROM bp_automation_events ORDER BY resource_id",
              )
            ).map((r) => r.resource_id),
            ["expired", "recent"],
          );
          const expired = await db.get<{
            dead_letter: boolean;
            failure_reason: string;
          }>(
            "SELECT dead_letter,failure_reason FROM bp_automation_events WHERE resource_id='expired'",
          );
          assert.deepEqual(expired, {
            dead_letter: true,
            failure_reason: "expired",
          });
        });
        await relayActivities(db, "expiry-test", {
          ...publisher,
          active: () => true,
        });
        assert.deepEqual(
          delivered.map((e) => e.resourceId),
          ["recent"],
        );
        await db.run(
          "UPDATE public.bp_tenant_bindings SET state='suspended' WHERE bp_tenant_id=?",
          [bp],
        );
        await db.withSearchPath(tenant.schema_name, () =>
          db.exec(
            "UPDATE bp_automation_events SET occurred_at=now()-interval '31 days' WHERE resource_id='expired'",
          ),
        );
        await relayActivities(db, "expiry-test", publisher);
        assert.equal(
          (await readActivities(db, tenant.schema_name)).some(
            (e) => e.resourceId === "expired",
          ),
          false,
        );
      } finally {
        await opened.close();
      }
    }),
);

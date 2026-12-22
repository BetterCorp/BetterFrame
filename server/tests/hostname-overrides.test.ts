import assert from "node:assert/strict";
import test from "node:test";
import { normalizeHostname, parseHostnameTarget, resolveHostnamePolicy, type HostnameRule } from "../src/shared/hostname-overrides.js";

const rule = (hostname: string, kind: "default" | "ip" | "alias", value?: string): HostnameRule =>
  ({ hostname: normalizeHostname(hostname), ...parseHostnameTarget(kind, value) });

test("validates exact names and canonicalizes address and alias values", () => {
  assert.equal(normalizeHostname("Bücher.Example."), "xn--bcher-kva.example");
  assert.deepEqual(parseHostnameTarget("ip", "2001:0DB8:0::1"), { kind: "ip", value: "2001:db8::1" });
  assert.deepEqual(parseHostnameTarget("default", ""), { kind: "default", value: null });
  for (const value of ["https://one.example", "one.example:443", "*.example", "one.example/path", "user@one.example", "one..example", "127.1", " one .example", "one.example.."]) {
    assert.throws(() => normalizeHostname(value), { message: /hostname/ });
  }
  for (const value of ["127.1", "192.0.2.1:443", "[::1]", "fe80::1%test", "example.com"]) {
    assert.throws(() => parseHostnameTarget("ip", value), { message: /IP address/ });
  }
});

test("supports inherited defaults, per-kiosk aliases and explicit normal DNS", () => {
  const records = [rule("app.example", "alias", "edge.example"), rule("edge.example", "ip", "192.0.2.10")];
  const first = resolveHostnamePolicy(records, [rule("edge.example", "ip", "192.0.2.20")]);
  assert.deepEqual(first.rules, [rule("app.example", "ip", "192.0.2.20"), rule("edge.example", "ip", "192.0.2.20")]);
  assert.equal(first.revision, resolveHostnamePolicy(records.toReversed(), [rule("edge.example", "ip", "192.0.2.20")]).revision);
  assert.deepEqual(resolveHostnamePolicy(records, [rule("edge.example", "default")]).rules, [rule("app.example", "alias", "edge.example")]);
  assert.deepEqual(resolveHostnamePolicy(records, [rule("app.example", "default"), rule("edge.example", "default")]).rules, []);
});

test("detects alias loops in the effective kiosk policy", () => {
  const records = [rule("app.example", "alias", "edge.example"), rule("edge.example", "ip", "192.0.2.10")];
  assert.throws(() => resolveHostnamePolicy(records, [rule("edge.example", "alias", "app.example")]), /alias loop/);
  assert.throws(() => resolveHostnamePolicy([rule("app.example", "alias", "app.example")], []), /alias loop/);
  assert.deepEqual(resolveHostnamePolicy(records, [rule("unused.example", "ip", "192.0.2.5")]).rules, resolveHostnamePolicy(records, []).rules);
});

test("admin forms distinguish inherit from normal DNS and display every tenant hostname", async () => {
  const { H3 } = await import("h3");
  const { registerHostnameOverrideRoutes } = await import("../src/plugins/service-admin-http/routes-hostname-overrides.js");
  const defaults = [rule("app.example", "ip", "192.0.2.15")];
  const overrides: HostnameRule[] = [];
  const app = new H3();
  registerHostnameOverrideRoutes(app, {
    repo: {
      listHostnameDefaults: async () => defaults,
      getKioskById: async (id: string) => id === "player" ? { id, name: "Player", capabilities: [] } : null,
      listKioskHostnameOverrides: async () => overrides,
      kioskHostnameReport: async () => null,
      saveHostnameDefault: async (value: HostnameRule) => defaults.push(value),
      insertAudit: async () => undefined,
      setKioskHostnameOverride: async (_id: string, hostname: string, target: Omit<HostnameRule, "hostname"> | null) => {
        overrides.length = 0;
        if (target) overrides.push({ hostname, ...target } as HostnameRule);
      },
    },
  } as never);
  const post = (path: string, value: Record<string, string>) =>
    app.request("http://bf.test" + path, { method: "POST", body: new URLSearchParams(value) });
  const path = "/admin/hostname-overrides/kiosks/player";
  assert.equal((await post("/admin/hostname-overrides", { hostname: "second.example", kind: "default" })).status, 303);
  const initial = await (await app.request("http://bf.test" + path)).text();
  assert.match(initial, /second\.example/);
  assert.match(initial, /192\.0\.2\.15/);
  assert.match(initial, /Kiosk app support required/);
  assert.equal((await post(path, { hostname: "app.example", kind: "default" })).status, 303);
  assert.deepEqual(overrides, [rule("app.example", "default")]);
  assert.equal((await post(path, { hostname: "app.example", kind: "inherit" })).status, 303);
  assert.deepEqual(overrides, []);
  const invalid = await post(path, { hostname: "*.example", kind: "default" });
  assert.equal(invalid.status, 422);
  assert.match(await invalid.text(), /exact hostname/);
  assert.equal((await app.request("http://bf.test/admin/hostname-overrides/kiosks/other")).status, 404);
});

test("heartbeat advertises and clears playback policies only for capable kiosks", async () => {
  const { H3 } = await import("h3");
  const { registerKioskRoutes } = await import("../src/plugins/service-api-http/index.js");
  let rules = [rule("app.example", "ip", "192.0.2.15")];
  const reports: unknown[] = [];
  for (const profile of ["linux", "android-viewer"]) {
    const kiosk = { id: "player", name: "Player", enabled: true, capabilities: [profile], managed_image: false };
    const app = new H3();
    app.use(event => {
      event.context.verifiedKiosk = { id: "player", key_hash: "current-key" };
      event.context.kioskProfile = kiosk;
    });
    registerKioskRoutes(app, {
      getKioskById: async () => kiosk, updateKiosk: async () => {}, touchKiosk: async () => {}, getSetupExtra: async () => null,
      listDisplaysForKiosk: async () => [], listActiveTrustedCas: async () => [],
      kioskHostnamePolicy: async (id: string) => {
        assert.equal(id, "player");
        return resolveHostnamePolicy(rules, []);
      },
      reportHostnamePolicy: async (...report: unknown[]) => reports.push(report),
    } as never, {} as never, {} as never, {} as never, {} as never, {} as never, { publishTelemetry() {} } as never, "");
    const heartbeat = async (value: object) => {
      const response = await app.request("http://bf.test/api/kiosk/heartbeat", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await heartbeat({ capabilities: [profile] })).hostname_policy, undefined);
    const capabilities = [profile, "hostname-overrides-v1"];
    rules = [rule("app.example", "ip", "192.0.2.15")];
    const policy = resolveHostnamePolicy(rules, []);
    assert.deepEqual((await heartbeat({ capabilities })).hostname_policy, policy);
    rules = [];
    const report = { revision: policy.revision, state: "applied", message: "" };
    assert.deepEqual((await heartbeat({ capabilities, hostname_policy_status: report })).hostname_policy, resolveHostnamePolicy([], []));
    assert.deepEqual(reports.at(-1), ["player", report, "current-key"]);
  }
});

test("PostgreSQL policies isolate tenants and retain valid policies after rejected edits", { skip: !process.env["BF_TEST_PG_URL"] }, async () => {
  const { randomBytes } = await import("node:crypto");
  const { PgAdapter } = await import("../src/shared/db/pg-adapter.js");
  const { Repository } = await import("../src/shared/db/repository.js");
  const { TENANT_MIGRATIONS } = await import("../src/shared/db/migrations-pg.js");
  const adapter = new PgAdapter(process.env["BF_TEST_PG_URL"]!);
  const schemas = [0, 1].map(() => "host_test_" + randomBytes(6).toString("hex"));
  const migrations = TENANT_MIGRATIONS.filter(sql => /^CREATE TABLE (hostname_overrides|kiosk_hostname_overrides|kiosk_hostname_status) \(/.test(sql));
  try {
    assert.equal(migrations.length, 3);
    for (const schema of schemas) {
      await adapter.exec("CREATE SCHEMA " + schema);
      await adapter.withSearchPath(schema, async () => {
        await adapter.exec("CREATE TABLE kiosks (id TEXT PRIMARY KEY, key_hash TEXT NOT NULL)");
        for (const sql of migrations) await adapter.exec(sql);
        await adapter.run("INSERT INTO kiosks (id, key_hash) VALUES (?, ?), (?, ?)", ["first", "current-key", "second", "other-key"]);
      });
    }
    const repo = new Repository(adapter, async () => {});
    await adapter.withSearchPath(schemas[0]!, async () => {
      await repo.saveHostnameDefault(rule("app.example", "alias", "edge.example"));
      await repo.saveHostnameDefault(rule("edge.example", "ip", "192.0.2.10"));
      await repo.setKioskHostnameOverride("first", "edge.example", { kind: "ip", value: "192.0.2.20" });
      assert.equal((await repo.kioskHostnamePolicy("first")).rules[0]?.value, "192.0.2.20");
      assert.equal((await repo.kioskHostnamePolicy("second")).rules[0]?.value, "192.0.2.10");

      await repo.setKioskHostnameOverride("first", "app.example", { kind: "default", value: null });
      await repo.setKioskHostnameOverride("first", "edge.example", { kind: "alias", value: "app.example" });
      await assert.rejects(() => repo.setKioskHostnameOverride("first", "app.example", null), /alias loop/);
      assert.equal((await repo.listKioskHostnameOverrides("first"))[0]?.kind, "default");

      const policy = await repo.kioskHostnamePolicy("first");
      const applied = { revision: policy.revision, state: "applied", message: "" } as const;
      await repo.reportHostnamePolicy("first", applied, "current-key");
      assert.deepEqual(await repo.kioskHostnameReport("first"), applied);
      await adapter.run("UPDATE kiosks SET key_hash = ? WHERE id = ?", ["replacement", "first"]);
      await repo.reportHostnamePolicy("first", applied, "current-key");
      assert.equal(await repo.kioskHostnameReport("first"), null);
      await repo.deleteHostnameDefault("edge.example");
      assert.deepEqual((await repo.listKioskHostnameOverrides("first")).map(row => row.hostname), ["app.example"]);
      assert.deepEqual((await repo.kioskHostnamePolicy("first")).rules, []);
    });
    await adapter.withSearchPath(schemas[1]!, async () => {
      assert.deepEqual(await repo.listHostnameDefaults(), []);
      assert.equal(await repo.kioskHostnameReport("first"), null);
      await assert.rejects(() => repo.setKioskHostnameOverride("first", "app.example", { kind: "default", value: null }), /Hostname not found/);
    });
  } finally {
    for (const schema of schemas) await adapter.exec("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await adapter.close();
  }
});

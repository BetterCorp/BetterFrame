import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { X509Certificate, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { H3 } from "h3";
import { parseTrustedCa, trustedCaPolicy, trustedCaRevision, activeTrustedCas } from "../src/shared/trusted-cas.js";
import { registerTrustedCaRoutes } from "../src/plugins/service-admin-http/routes-trusted-cas.js";
import { registerMiddleware } from "../src/plugins/service-admin-http/middleware.js";
import { TrustedCasPage } from "../src/web-templates/trusted-ca-pages.js";
import { registerViewerDeviceAuth } from "../src/shared/display-session.js";
import { registerKioskRoutes } from "../src/plugins/service-api-http/index.js";
import { generateBundle } from "../src/shared/bundle.js";
import { PgAdapter } from "../src/shared/db/pg-adapter.js";
import { Repository } from "../src/shared/db/repository.js";
import { TENANT_MIGRATIONS } from "../src/shared/db/migrations-pg.js";

function withCertificate(fn: (pem: string, key: string) => unknown) {
  const directory = mkdtempSync(join(tmpdir(), "bf-ca-test-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=BetterFrame test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", join(directory, "key.pem"), "-out", join(directory, "ca.pem")], { stdio: "ignore" });
    return fn(readFileSync(join(directory, "ca.pem"), "utf8"), readFileSync(join(directory, "key.pem"), "utf8"));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

// One generated public fixture is shared; private material exists only in this process/tempdir.
let pem = "", privateKey = "";
withCertificate((certificate, key) => { pem = certificate; privateKey = key; });
const ca = { id: "ca", name: "Internal", ...parseTrustedCa(pem) };

test("CA validation canonicalizes PEM/DER and rejects private keys, chains, leafs, forged roots and invalid lifetimes", () => {
  const x509 = new X509Certificate(pem);
  assert.deepEqual(parseTrustedCa(x509.raw), parseTrustedCa(pem.replaceAll("\n", "\r\n")));
  assert.throws(() => parseTrustedCa(pem + privateKey), /public CA/);
  assert.throws(() => parseTrustedCa(pem + pem), /public CA/);
  assert.throws(() => parseTrustedCa("not a certificate"), /Invalid X.509/);
  assert.throws(() => parseTrustedCa("x".repeat(16385)), /16 KiB/);
  assert.throws(() => parseTrustedCa(pem, Date.parse(ca.not_before) - 1), /not yet valid/);
  assert.throws(() => parseTrustedCa(pem, Date.parse(ca.not_after)), /expired/);
  const forged = Buffer.from(x509.raw); forged[forged.length - 1]! ^= 1;
  assert.throws(() => parseTrustedCa(forged), /self-signed/);
  assert.throws(() => parseTrustedCa(Buffer.concat([x509.raw, Buffer.from([0])])), /exactly one/);
  const directory = mkdtempSync(join(tmpdir(), "bf-leaf-test-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Leaf", "-addext", "basicConstraints=critical,CA:FALSE", "-keyout", join(directory, "key"), "-out", join(directory, "cert")], { stdio: "ignore" });
    assert.throws(() => parseTrustedCa(readFileSync(join(directory, "cert"))), /not a website/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("wire policy stays within kiosk limits and revisions ignore ordering", () => {
  assert.deepEqual(trustedCaPolicy([]), []);
  assert.equal(trustedCaPolicy(Array(32).fill(ca))?.length, 32);
  assert.equal(trustedCaPolicy(Array(33).fill(ca)), undefined);
  assert.equal(trustedCaRevision([]), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(trustedCaRevision([ca, { ...ca, fingerprint_sha256: "b".repeat(64) }]), trustedCaRevision([{ ...ca, fingerprint_sha256: "b".repeat(64) }, ca]));
});

function routeFixture(middleware = false, role = "admin") {
  const certificates = new Map([[ca.id, ca]]);
  const audits: any[] = [];
  const kiosk = { id: "player", name: "Player", capabilities: ["android-viewer"] };
  const repo = {
    adapter: { dialect: () => "sqlite" }, isSetupComplete: async () => true,
    listTrustedCas: async () => [...certificates.values()], getTrustedCa: async (id: string) => certificates.get(id) ?? null,
    saveTrustedCa: async (value: any) => { const existing = [...certificates.values()].find(c => c.fingerprint_sha256 === value.fingerprint_sha256); if (existing) return existing; certificates.set(value.id, value); return value; },
    deleteTrustedCa: async (id: string) => { certificates.delete(id); },
    listKiosks: async () => [kiosk], getKioskById: async (id: string) => id === "player" ? kiosk : null,
    listTrustedCaReports: async () => [], insertAudit: async (input: any) => audits.push(input),
  };
  const auth = { resolveSession: async () => ({ user: { id: "admin", username: "Admin", role }, tenant: { id: "tenant", slug: "default" }, session: { csrf_token: "csrf" } }) };
  const app = new H3();
  const deps = { repo, auth, cookieName: "session" } as never;
  if (middleware) registerMiddleware(app, deps);
  registerTrustedCaRoutes(app, deps);
  const post = (path: string, value: unknown) => app.request("http://bf.test" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  return { app, post, certificates, audits };
}

test("admin routes upload multipart/PEM, download and delete with audit and no trust of unknown tenant IDs", async () => {
  const f = routeFixture();
  assert.equal((await f.post("/admin/trusted-cas", { name: "Duplicate", pem })).status, 303);
  assert.equal(f.certificates.size, 1);
  assert.equal(f.audits[0].resource_id, ca.id, "Duplicate upload audits the actual stored row");
  assert.equal((await f.post("/admin/trusted-cas", { name: "Bad", pem: privateKey })).status, 422);
  const form = new FormData(); form.set("name", "Root"); form.set("certificate", new File([new X509Certificate(pem).raw], "root.der"));
  assert.equal((await f.app.request("http://bf.test/admin/trusted-cas", { method: "POST", body: form })).status, 303);
  assert.equal((await f.post("/admin/trusted-cas/players/player", { ca_ids: ["ca"] })).status, 404);
  const download = await f.app.request("http://bf.test/admin/trusted-cas/ca/certificate");
  assert.equal(await download.text(), ca.pem);
  assert.match(download.headers.get("content-disposition")!, /attachment/);
  const windowsDownload = await f.app.request("http://bf.test/admin/trusted-cas/ca/certificate?format=der");
  assert.match(windowsDownload.headers.get("content-disposition")!, /\.cer"/);
  assert.deepEqual(Buffer.from(await windowsDownload.arrayBuffer()), new X509Certificate(pem).raw);
  assert.equal((await f.post("/admin/trusted-cas/ca/delete", {})).status, 303);
  assert.equal(f.certificates.size, 0);
  assert.equal((await f.app.request("http://bf.test/admin/trusted-cas/ca/certificate")).status, 404);
  assert.ok(f.audits.some(a => a.action === "trusted-ca.delete"));
  assert.doesNotMatch(JSON.stringify(f.audits), /PRIVATE KEY|BEGIN CERTIFICATE/);
});

test("CA admin routes enforce existing authentication, operator denial, and CSRF before changes", async () => {
  assert.equal((await routeFixture(true).app.request("http://bf.test/admin/trusted-cas")).status, 302);
  const operator = routeFixture(true, "operator");
  assert.equal((await operator.app.request("http://bf.test/admin/trusted-cas", { headers: { cookie: "session=x" } })).status, 403);
  const admin = routeFixture(true);
  const request = (cookie: string, origin: string) => admin.app.request("http://bf.test/admin/trusted-cas", { method: "POST", headers: { cookie, origin, host: "bf.test", "content-type": "application/json" }, body: JSON.stringify({ name: "Internal", pem }) });
  assert.equal((await request("session=x", "http://bf.test")).status, 403);
  assert.equal((await request("session=x; betterframe_csrf=csrf", "http://attacker.test")).status, 403);
  assert.equal(admin.audits.length, 0);
  assert.equal((await request("session=x; betterframe_csrf=csrf", "http://bf.test")).status, 303);
});

test("CA page shows tenant-wide policy and explains Windows manual action", () => {
  const html = String(TrustedCasPage({
    cas: [{ ...ca, name: "<script>bad()</script>" }], tenantId: "tenant",
    kiosks: [{ id: "player", name: "Player", capabilities: ["windows"] }] as never,
    reports: [{ kiosk_id: "player", revision: trustedCaRevision([ca]), state: "manual_action", message: "Install through the certificate wizard", reported_at: new Date().toISOString() }],
  }));
  assert.doesNotMatch(html, /<script>bad|name="ca_ids"/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /Every kiosk in this tenant/);
  assert.match(html, /Updater service applies the tenant’s roots/);
  assert.match(html, /Kiosk coordinator HTTPS origin|Tenant ID/);
  assert.doesNotMatch(html, /YOUR-KIOSK-COORDINATOR|New-ItemProperty/);
  assert.match(html, /Manual action required/);
  assert.match(html, /href="#manual-windows-ca"/);
  assert.match(html, /Download Windows .cer/);
  assert.match(html, /Local Machine.*Trusted Root Certification Authorities/);
  assert.match(html, /certlm\.msc/);
  assert.match(html, /Remove from all kiosks/);
});

test("Windows setup starts at the active HTTPS origin and regenerates commands on edit", async () => {
  const { app } = routeFixture(true);
  const response = await app.request("https://bf.test/admin/trusted-cas", { headers: { cookie: "session=x" } });
  assert.match(await response.text(), /src="\/static\/trusted-ca-setup.js"/);

  const update: { listener?: () => void } = {};
  const elements: Record<string, any> = {
    "windows-ca-setup": { dataset: { tenantId: "tenant" } },
    "ca-coordinator": { addEventListener: (_event: string, listener: () => void) => { update.listener = listener; } },
    "ca-coordinator-error": {}, "ca-setup-commands": {},
    "ca-setup-powershell": {}, "ca-setup-msi": {},
  };
  vm.runInNewContext(readFileSync(new URL("../src/web-static/trusted-ca-setup.js", import.meta.url), "utf8"), {
    URL, location: new URL("https://bf.test/admin/trusted-cas"),
    document: { getElementById: (id: string) => elements[id] },
  });
  const input = elements["ca-coordinator"];
  assert.equal(input.value, "https://bf.test");
  assert.match(elements["ca-setup-powershell"].textContent, /https:\/\/bf\.test\|tenant/);
  assert.equal(elements["ca-setup-msi"].textContent, '"BF_TRUSTED_CA_COORDINATOR=https://bf.test|tenant"');
  input.value = "https://region.example:8443/";
  update.listener!();
  assert.equal(elements["ca-setup-msi"].textContent, '"BF_TRUSTED_CA_COORDINATOR=https://region.example:8443|tenant"');
  for (const invalid of ["http://region.example", "https://your-kiosk-coordinator", "https://region.example/path",
    "https://user@region.example", "https://region.example'"]) {
    input.value = invalid;
    update.listener!();
    assert.equal(elements["ca-setup-commands"].hidden, true);
    assert.equal(elements["ca-setup-powershell"].textContent, "");
  }
});

test("adding and removing a public root changes the bundle of every kiosk in the tenant", async () => {
  let active = [ca];
  const repo = { adapter: { all: async () => [], get: async () => undefined },
    getKioskById: async (id: string) => ({ id, name: "Viewer", capabilities: ["android-viewer"], encrypt_key_encrypted: "key" }),
    listDisplaysForKiosk: async () => [{ id: "display", name: "Main", is_enabled: true, width_px: 1920, height_px: 1080 }],
    layoutsForDisplayId: async () => [], listCameraDevices: async () => [],
    listActiveTrustedCas: async () => active };
  const secrets = { decryptString: () => "key" };
  const bundle = (id: string) => generateBundle(repo as never, secrets as never, id, undefined);
  const original = await Promise.all(["first", "other"].map(bundle));
  assert.equal(original[0]?.version, (await bundle("first"))?.version);
  for (const value of original) assert.deepEqual(value?.trusted_cas, [{ pem: ca.pem, fingerprint_sha256: ca.fingerprint_sha256 }]);
  active = [];
  const updated = await Promise.all(["first", "other"].map(bundle));
  for (const [index, value] of updated.entries()) {
    assert.deepEqual(value?.trusted_cas, []);
    assert.notEqual(value?.version, original[index]?.version);
  }
});

test("PostgreSQL CA policy and reports remain tenant-local and survive reopening", { skip: !process.env["BF_TEST_PG_URL"] }, async () => {
  const adapter = new PgAdapter(process.env["BF_TEST_PG_URL"]!);
  const schemas = [0, 1].map(() => "ca_test_" + randomBytes(6).toString("hex"));
  const migrations = TENANT_MIGRATIONS.filter(sql => /^CREATE TABLE (trusted_cas|kiosk_trusted_cas|kiosk_trust_status) \(/.test(sql));
  try {
    for (const schema of schemas) await adapter.withSearchPath(schema, async () => {
      await adapter.exec(`CREATE SCHEMA ${schema}`); await adapter.exec(`CREATE TABLE ${schema}.kiosks (id TEXT PRIMARY KEY, key_hash TEXT, key_prefix TEXT, capabilities JSONB,
        hardware_model TEXT, firmware_target TEXT, paired_at TEXT, last_seen_at TEXT, last_bundle_version TEXT,
        kiosk_app_version TEXT, os_version TEXT, cpu_temp_c REAL, cpu_load_percent REAL, fan_rpm INTEGER,
        fan_pwm INTEGER, memory_total_mb INTEGER, memory_used_mb INTEGER, disk_total_mb INTEGER, disk_free_mb INTEGER, disk_used_percent REAL)`);
      for (const sql of migrations) await adapter.exec(sql);
      await adapter.run("INSERT INTO kiosks(id, key_hash) VALUES (?, ?)", ["player", "original"]);
    });
    const repo = new Repository(adapter, async () => {});
    await adapter.withSearchPath(schemas[0]!, async () => { await repo.saveTrustedCa(ca); await repo.reportTrustedCas("player", { revision: trustedCaRevision([ca]), state: "applied", message: "" }, "original"); });
    await adapter.withSearchPath(schemas[1]!, async () => {
      assert.deepEqual(await repo.listTrustedCas(), []);
      assert.deepEqual(await repo.listActiveTrustedCas(), []);
      assert.deepEqual(await repo.listTrustedCaReports(), []);
    });
    const reopened = new Repository(adapter, async () => {});
    await adapter.withSearchPath(schemas[0]!, async () => {
      assert.deepEqual(await reopened.listActiveTrustedCas(), [ca]);
      assert.equal((await reopened.listTrustedCaReports())[0]?.state, "applied");
      const duplicate = await reopened.saveTrustedCa({ ...ca, id: "duplicate-id", name: "Other name" });
      assert.equal(duplicate.id, ca.id); assert.equal(duplicate.name, ca.name);
      let releaseRekey!: () => void, keyChanged!: () => void;
      const rekeyBlocked = new Promise<void>(resolve => { keyChanged = resolve; });
      const allowCommit = new Promise<void>(resolve => { releaseRekey = resolve; });
      const replacing = reopened.transact(async () => {
        await reopened.replaceKioskKey("player", { key_hash: "replacement", key_prefix: "new" });
        keyChanged(); await allowCommit;
      });
      await rekeyBlocked;
      const retiredReport = reopened.reportTrustedCas("player", { revision: trustedCaRevision([ca]), state: "applied", message: "" }, "original");
      releaseRekey();
      await Promise.all([replacing, retiredReport]);
      assert.deepEqual(await reopened.listTrustedCaReports(), [], "An in-flight retired-key report cannot restore stale status");
      await reopened.reportTrustedCas("player", { revision: trustedCaRevision([ca]), state: "applied", message: "" }, "replacement");
      assert.equal((await reopened.listTrustedCaReports())[0]?.state, "applied");
      assert.deepEqual(await reopened.listActiveTrustedCas(), [ca]);
      await adapter.run("UPDATE trusted_cas SET not_after = ? WHERE id = ?", ["2000-01-01T00:00:00.000Z", ca.id]);
      assert.deepEqual(await reopened.listActiveTrustedCas(), []);
      await adapter.run("UPDATE trusted_cas SET not_after = ? WHERE id = ?", [ca.not_after, ca.id]);
      assert.deepEqual(await reopened.listActiveTrustedCas(), [ca]);
      await reopened.deleteTrustedCa(ca.id); assert.deepEqual(await reopened.listActiveTrustedCas(), []);
      // Two concurrent uploads compete for the last active slot.
      await adapter.run(`INSERT INTO trusted_cas (id, name, pem, fingerprint_sha256, subject, not_before, not_after)
        SELECT 'seed-' || n, ?, ?, md5(n::text) || md5(n::text), ?,
          CASE WHEN n <= 31 THEN ? ELSE '1999-01-01T00:00:00.000Z' END,
          CASE WHEN n <= 31 THEN ? ELSE '2000-01-01T00:00:00.000Z' END
        FROM generate_series(1, 126) n`,
        [ca.name, ca.pem, ca.subject, ca.not_before, ca.not_after]);
      const competing = await Promise.allSettled(["a", "b"].map(value => reopened.saveTrustedCa({ ...ca, id: value, fingerprint_sha256: value.repeat(64) })));
      assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
      assert.equal(competing.filter(result => result.status === "rejected").length, 1);
      assert.equal((await reopened.listActiveTrustedCas()).length, 32);
      assert.equal((await reopened.listTrustedCas()).length, 127);
      const archive = { ...ca, id: "archived-fixture", fingerprint_sha256: "c".repeat(64), not_before: "1999-01-01T00:00:00.000Z", not_after: "2000-01-01T00:00:00.000Z" };
      await adapter.run(`INSERT INTO trusted_cas (id, name, pem, fingerprint_sha256, subject, not_before, not_after)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [archive.id, archive.name, archive.pem, archive.fingerprint_sha256, archive.subject, archive.not_before, archive.not_after]);
      await assert.rejects(() => reopened.saveTrustedCa({ ...archive, id: "over-cap", fingerprint_sha256: "d".repeat(64) }), /128/);
      const stored = (await reopened.listTrustedCas())[0]!;
      assert.equal((await reopened.saveTrustedCa({ ...stored, id: "duplicate-at-quota" })).id, stored.id);

    });
  } finally { for (const schema of schemas) await adapter.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await adapter.close(); }
});

test("heartbeats provision and remove CAs without displays, layouts or a content bundle", async () => {
  for (const viewer of [false, true]) {
    let active = [ca]; const reports: unknown[] = [];
    const profile = { id: "player", name: "Player", enabled: true, capabilities: viewer ? ["android-viewer"] : ["linux"], managed_image: false };
    const app = new H3();
    app.use(event => { event.context.verifiedKiosk = { id: "player", key_hash: "authenticated-generation" }; event.context.kioskProfile = profile; });
    registerKioskRoutes(app, {
      getKioskById: async () => profile, touchKiosk: async () => {}, getSetupExtra: async () => null, listDisplaysForKiosk: async () => [],
      listActiveTrustedCas: async () => active,
      reportTrustedCas: async (_id: string, report: unknown, keyHash: string) => { assert.equal(keyHash, "authenticated-generation"); reports.push(report); },
    } as never, {} as never, {} as never, {} as never, {} as never, {} as never, { publishTelemetry() {} } as never, "");
    const send = () => app.request("http://bf.test/api/kiosk/heartbeat", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ displays: [], trusted_ca_status: { revision: trustedCaRevision([]), state: "applied", message: "" } }) });
    const first = await send(); assert.equal(first.status, 200);
    assert.deepEqual(((await first.json()) as { trusted_cas: unknown }).trusted_cas, [{ pem: ca.pem, fingerprint_sha256: ca.fingerprint_sha256 }]);
    active = [];
    const removed = await send(); assert.equal(removed.status, 200);
    assert.deepEqual(((await removed.json()) as { trusted_cas: unknown }).trusted_cas, []);
    assert.equal(reports.length, 2);
  }
});

test("canonical PEM expansion is rejected at upload and certificate validity uses complete timestamps", () => {
  const directory = mkdtempSync(join(tmpdir(), "bf-large-ca-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Large root", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "1.2.3.4=DER:" + "01".repeat(12000), "-keyout", join(directory, "key"), "-out", join(directory, "cert")], { stdio: "ignore" });
    const cert = new X509Certificate(readFileSync(join(directory, "cert")));
    assert.ok(cert.raw.length < 16384); assert.ok(Buffer.byteLength(cert.toString()) > 16384);
    assert.throws(() => parseTrustedCa(cert.raw), /Canonical PEM/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const now = Date.parse("2030-01-01T00:00:00.000Z");
  const valid = { ...ca, not_before: "2029-01-01T00:00:00.000Z", not_after: "2031-01-01T00:00:00.000Z" };
  assert.deepEqual(activeTrustedCas([valid, { ...valid, id: "expired", not_after: "2030-01-01T00:00:00.000Z" }, { ...valid, id: "future", not_before: "2030-01-01T00:00:00.001Z" }], now), [valid]);
});

test("the Windows service can read and report only its approved tenant CA policy", async () => {
  const app = new H3();
  const verifyKioskKey = async (key: string) => key === "paired" ? {
    id: "player", key_hash: "current-key", tenant_id: "approved", schema_name: "test_tenant",
  } : null;
  let active = [ca];
  const reports: unknown[] = [];
  const repo = {
    adapter: { withSearchPath: (_schema: string, operation: () => unknown) => operation() },
    getKioskById: async () => ({ id: "player", enabled: false, capabilities: ["windows"] }),
    listActiveTrustedCas: async () => active,
    reportTrustedCas: async (_id: string, report: unknown, keyHash: string) => {
      assert.equal(keyHash, "current-key");
      reports.push(report);
    },
  };
  const auth = { verifyKioskKey } as never;
  registerViewerDeviceAuth(app, repo as never, auth, {} as never);
  registerKioskRoutes(app, repo as never, auth, {} as never, {} as never, {} as never, {} as never, {} as never, "");
  const status = { revision: trustedCaRevision([ca]), state: "applied", message: "" };
  const send = (tenantId: string, authorization = "Bearer paired") => app.request("https://bf.test/api/kiosk/trusted-cas", {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ tenant_id: tenantId, status }),
  });
  assert.equal((await send("approved", "Bearer unknown")).status, 401);
  assert.equal((await send("other-tenant")).status, 403);
  assert.deepEqual(reports, []);
  const allowed = await send("approved");
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.deepEqual(await allowed.json(), { tenant_id: "approved", trusted_cas: [{ pem: ca.pem, fingerprint_sha256: ca.fingerprint_sha256 }] });
  assert.deepEqual(reports, [status]);
  active = [];
  assert.deepEqual(await (await send("approved")).json(), { tenant_id: "approved", trusted_cas: [] });
  active = Array(33).fill(ca);
  assert.equal((await send("approved")).status, 409);
});

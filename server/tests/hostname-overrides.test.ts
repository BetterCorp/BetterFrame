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

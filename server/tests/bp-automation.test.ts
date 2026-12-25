import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  createStaticJwksVerifier,
  createBetterPortalApp,
  createH3Router,
  ServiceWebhooks,
  type SseMapperContext,
  type BetterPortalResolvedApp,
  type BetterPortalTenant,
} from "@betterportal/framework";
import { uuidv7 } from "uuidv7";
import { Plugin } from "../src/plugins/service-betterportal-frame/index.js";
import { registry } from "../src/plugins/service-betterportal-frame/.bp-generated/registry.js";
import contract from "../src/plugins/service-betterportal-frame/bp-routes/automation/sse.js";
import {
  AUTOMATION_EVENT,
  AUTOMATION_PERMISSION,
  ActivitySchema,
} from "../src/shared/bp-automation.js";
import {
  publishAdminRuntime,
  unpublishAdminRuntime,
  type AdminRuntime,
} from "../src/shared/admin/runtime.js";
import { initNoderedBridge } from "../src/shared/nodered-bridge.js";

const sample = ActivitySchema.parse({
  id: uuidv7(),
  sequence: "1",
  occurredAt: new Date().toISOString(),
  topic: "layouts.create",
  resourceType: "layouts",
  resourceId: "layout",
  operation: "create",
  details: {},
});

test("Node-RED defaults off without fetching or reading the manager secret", async () => {
  const bridge = initNoderedBridge(
    { baseUrl: "http://unreachable.invalid" },
    { info() {}, warn() {} },
  );
  bridge.forward("test", {}, { tenant_slug: "test", tenant_name: null });
  assert.equal(
    await bridge.reconcileServerConfigs("http://frame.test", []),
    "noop",
  );
  assert.equal(await bridge.deleteTenant("test"), true);
  await assert.rejects(
    bridge.listDashboards("test"),
    /Legacy Node-RED hosting is disabled/,
  );
  assert.throws(
    () => bridge.signDisplayScope!("test", []),
    /Legacy Node-RED hosting is disabled/,
  );
});

test("BP declares admin automation webhooks and SSE; tenant, role, grant and binding revocations deny access", async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const issuer = "https://auth.automation.test",
    tenantId = uuidv7(),
    appId = uuidv7(),
    serviceId = uuidv7();
  const verifier = createStaticJwksVerifier({
    jwks: {
      keys: [
        {
          ...publicKey.export({ format: "jwk" }),
          kid: "test",
          alg: "RS256",
          use: "sig",
        },
      ],
    } as never,
    expectedIssuer: issuer,
    expectedAudience: "automation-tests",
    expectedTokenType: "access",
  });
  const claims = {
    sub: "admin-user",
    iss: issuer,
    aud: "automation-tests",
    tenantId,
    appId,
    tokenType: "access",
    realm: "runtime",
    roles: ["admin"],
    jti: uuidv7(),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600,
  };
  const jwt = (patch = {}) => {
    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test" }),
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify({ ...claims, ...patch })).toString(
      "base64url",
    );
    return (
      header +
      "." +
      body +
      "." +
      sign("RSA-SHA256", Buffer.from(header + "." + body), privateKey).toString(
        "base64url",
      )
    );
  };
  const auth = {
    expectedIssuer: issuer,
    expectedAudience: "automation-tests",
    roles: [
      {
        id: "admin",
        title: "Admin",
        permissions: [
          { serviceId, viewId: "frame.automation", permissions: ["read"] },
        ],
      },
      {
        id: "reader",
        title: "Reader",
        permissions: [
          { serviceId, viewId: "frame.automation", permissions: ["read"] },
        ],
      },
    ],
  };
  const tenant = {
    id: tenantId,
    active: true,
    title: "Tenant",
    services: [
      {
        id: serviceId,
        serviceId: "cloud.betterportal.frame",
        enabled: true,
        hostname: "https://frame.test",
        apiKeyHash: "",
      },
    ],
    branding: {},
    slug: "tenant",
    activatedPlatformServices: [],
  } as BetterPortalTenant;
  const app = {
    id: appId,
    tenantId,
    auth,
    routes: [
      {
        id: uuidv7(),
        kind: "api",
        enabled: true,
        path: "/automation",
        targetPath: "/automation",
        viewId: "frame.automation",
        serviceId,
        operations: ["frame.automation.read"],
      },
    ],
  } as unknown as BetterPortalResolvedApp;
  let bound = true;
  const runtime = {
    deps: {
      repo: {
        adapter: {
          get: async (_sql: string, params: string[] = []) =>
            bound && params[1] === tenantId
              ? { id: "frame-tenant", schema_name: "tenant_fixture" }
              : undefined,
          all: async () => [],
          withSearchPath: async (_schema: string, fn: () => unknown) => fn(),
        },
      },
    },
  } as unknown as AdminRuntime;
  publishAdminRuntime(runtime);
  t.after(() => unpublishAdminRuntime(runtime));
  const plugin = Object.create(Plugin.prototype) as Plugin;
  Object.defineProperties(plugin, {
    config: { value: { installationId: "test-installation" } },
    getPortalConfig: {
      value: () => ({
        tenants: [{ ...tenant, webhooksEnabled: undefined }],
        apps: [app],
      }),
    },
    scopedConfig: {
      value: { serviceIdentity: { id: serviceId }, tenants: [tenant] },
    },
    resolveRequestContext: { value: async () => ({ tenant, app }) },
    getJwtVerifier: { value: () => verifier },
    getAppAuthConfig: { value: () => auth },
    getServiceIdAliases: {
      value: () => ({ [serviceId]: "cloud.betterportal.frame" }),
    },
  });
  const ctx = () =>
    ({
      tenant,
      app,
      user: claims,
      event: {
        req: new Request("http://frame.test/automation", {
          headers: { authorization: "Bearer " + jwt() },
        }),
      },
      serviceId: "cloud.betterportal.frame",
      plugin,
    }) as unknown as SseMapperContext<Plugin>;
  const manifest = (
    plugin as unknown as {
      definition(): {
        manifest: {
          webhooks: Array<{
            id: string;
            permissions: string[];
            payloadSchema: unknown;
            prepare: (s: unknown, p: unknown) => Promise<unknown>;
          }>;
        };
      };
    }
  ).definition().manifest;
  const declaration = manifest.webhooks.find((e) => e.id === AUTOMATION_EVENT)!;
  assert.deepEqual(declaration.permissions, [AUTOMATION_PERMISSION]);
  assert.ok(declaration.payloadSchema);
  const subscriber = {
    tenantId,
    can: (key: string) => key === AUTOMATION_PERMISSION,
  };
  assert.deepEqual(
    await declaration.prepare(subscriber, { ...sample, password: "discarded" }),
    sample,
  );
  assert.equal(
    await declaration.prepare({ ...subscriber, userId: "admin-user" }, sample),
    undefined,
    "even user-owned admin subscriptions cannot attest the signed admin role",
  );
  assert.equal(
    await declaration.prepare({ ...subscriber, appId }, sample),
    undefined,
  );
  assert.equal(
    await declaration.prepare({ ...subscriber, can: () => false }, sample),
    undefined,
  );
  assert.equal(
    await declaration.prepare({ ...subscriber, tenantId: uuidv7() }, sample),
    undefined,
  );
  await plugin.assertAutomationAccess(ctx());
  tenant.webhooksEnabled = false;
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /scope/);
  assert.throws(() => contract.handler(ctx()), /automation is disabled/);
  // Native SDK delivery policy sees the raw flag even though getPortalConfig omits it.
  let prepared = 0;
  const target = {
    id: uuidv7(),
    tenantId,
    serviceId,
    eventId: AUTOMATION_EVENT,
    enabled: true,
    url: "https://receiver.invalid",
    secret: "x",
    permissions: [AUTOMATION_PERMISSION],
  };
  const sdk = new ServiceWebhooks({
    directory: "/tmp/frame-disabled-webhook-no-enqueue",
    events: [
      {
        ...declaration,
        prepare: async () => {
          prepared++;
          return sample;
        },
      },
    ],
    current: () => ({ tenants: [tenant], apps: [app] }) as never,
    fresh: () => true,
    target: () => target as never,
    forEvent: () => [target] as never,
    check: async () => ({ active: false, permissions: [] }),
  });
  assert.deepEqual(await sdk.emit(AUTOMATION_EVENT, sample, { tenantId }), []);
  assert.equal(
    prepared,
    0,
    "disabled tenant never reaches payload preparation or HTTP enqueue",
  );
  sdk.delivery.stop();
  tenant.webhooksEnabled = true;
  const originalOwner = app.routes[0]!.serviceId;
  app.routes[0]!.serviceId = uuidv7();
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /permission/);
  app.routes[0]!.serviceId = originalOwner;
  app.routes[0]!.operations = [];
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /permission/);
  app.routes[0]!.operations = ["frame.automation.read"];

  await assert.rejects(
    plugin.assertAutomationAccess({
      ...ctx(),
      user: { ...claims, roles: ["reader"] },
    } as never),
    /administrator/,
  );
  auth.roles[0]!.permissions = [];
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /permission/);
  auth.roles[0]!.permissions = [
    { serviceId, viewId: "frame.automation", permissions: ["read"] },
  ];
  bound = false;
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /binding/);
  assert.equal(await declaration.prepare(subscriber, sample), undefined);
  bound = true;
  app.routes[0]!.enabled = false;
  await assert.rejects(plugin.assertAutomationAccess(ctx()), /permission/);
  app.routes[0]!.enabled = true;
  await assert.rejects(
    plugin.assertAutomationAccess({
      ...ctx(),
      event: {
        req: new Request("http://frame.test/automation", {
          headers: { authorization: "Bearer " + jwt({ exp: 1 }) },
        }),
      },
    } as never),
    /expir/i,
  );

  const abort = new AbortController();
  const stream = contract
    .handler({ ...ctx(), signal: abort.signal })
    [Symbol.asyncIterator]();
  const next = stream.next();
  contract.publish({ tenant: { id: uuidv7() }, app: { id: appId } }, sample);
  contract.publish({ tenant: { id: tenantId }, app: { id: appId } }, sample);
  assert.deepEqual((await next).value, sample);
  abort.abort();
  await stream.return?.();

  const revoke = new AbortController();
  const revokedStream = contract
    .handler({ ...ctx(), signal: revoke.signal })
    [Symbol.asyncIterator]();
  const pendingRevocation = revokedStream.next();
  tenant.webhooksEnabled = false;
  contract.publish({ tenant: { id: tenantId }, app: { id: appId } }, sample);
  await assert.rejects(pendingRevocation, /scope/);
  revoke.abort();
  tenant.webhooksEnabled = true;
  const publications: unknown[] = [];
  const enqueues: unknown[] = [];
  Object.defineProperties(plugin, {
    emitWebhook: {
      value: async (...args: unknown[]) => {
        enqueues.push(args);
        return [];
      },
    },
    betterPortal: {
      value: { sse: { emit: (...args: unknown[]) => publications.push(args) } },
    },
  });
  const publish = plugin as unknown as {
    publishActivity: (tenant: string, event: typeof sample) => Promise<void>;
  };
  await publish.publishActivity(tenantId, {
    ...sample,
    occurredAt: new Date(Date.now() - 120_000).toISOString(),
  });
  assert.equal(enqueues.length, 1);
  assert.equal(publications.length, 0, "old recovery traffic is webhook-only");
  await publish.publishActivity(tenantId, {
    ...sample,
    occurredAt: new Date().toISOString(),
  });
  assert.equal(enqueues.length, 2);
  assert.equal(publications.length, 1);
  const h3 = createBetterPortalApp();
  h3.use("/**", (event) => {
    Object.assign(event, { __bpApp: app });
  });
  createH3Router(registry, h3, {
    serviceId: "cloud.betterportal.frame",
    resolveRouteServiceId: () => serviceId,
    resolveContext: () => ({ tenant, app, plugin }),
    resolveAuth: () => ({
      verifier,
      tenantId,
      appId,
      appAuthConfig: auth as never,
      serviceIdAliases: { [serviceId]: "cloud.betterportal.frame" },
    }),
  });
  const request = (path: string, token: string) =>
    h3.request("http://frame.test" + path, {
      headers: { authorization: "Bearer " + token },
    });
  const adminRead = await request("/automation", jwt());
  assert.equal(adminRead.status, 200, await adminRead.text());
  assert.equal(
    (await request("/automation", jwt({ roles: ["reader"] }))).status,
    403,
  );
  assert.equal(
    (await request("/automation/__sse", jwt({ roles: ["reader"] }))).status,
    403,
    "SSE does not execute the GET handler; preflight must deny before streaming",
  );
  assert.equal(
    (await request("/automation/__sse", jwt({ tenantId: uuidv7() }))).status,
    401,
  );
});

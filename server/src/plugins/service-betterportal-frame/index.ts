import { createError } from "h3";
import {
  hasRoutePermissions,
  type JsonObject,
  type BetterPortalEvent,
  type Subscriber,
} from "@betterportal/framework";
import { requireBpAdmin } from "../../shared/admin/bp-access.js";
import { assertBpIdentity } from "../../shared/admin/bp-tenants.js";
import {
  AUTOMATION_EVENT,
  AUTOMATION_PERMISSION,
  AUTOMATION_VIEW,
  ActivitySchema,
  readActivities,
  relayActivities,
  readyBinding,
  requireAutomationBinding,
  type Activity,
} from "../../shared/bp-automation.js";
import * as av from "anyvali";
import {
  createConfigSchema,
  createEventSchemas,
  type BSBServiceConstructor,
  type Observable,
} from "@bsb/base";
import { FrameTenantConfigSchemas, userIsolationEnabled } from "./config.js";
import {
  assignExistingBpResources,
  withBpUserAccess,
} from "../../shared/admin/bp-access.js";
import {
  BPService,
  BetterPortalConfigSchema,
  type BPServiceDefinition,
} from "@betterportal/plugin-bsb";
import type { AdminDeps } from "../service-admin-http/index.js";
import { getAdminRuntime } from "../../shared/admin/runtime.js";
import {
  bindExistingBpTenant,
  ensureBpTenant,
  type BpIdentity,
} from "../../shared/admin/bp-tenants.js";

export const Config = createConfigSchema(
  {
    name: "service-betterportal-frame",
    description: "BetterFrame administration inside BetterPortal",
    tags: ["service", "betterportal", "frame"],
  },
  av.object({
    host: av.string().default("127.0.0.1"),
    port: av.int().min(1).max(65535).default(18083),
    installationId: av.string().minLength(1),
    existingTenantBindings: av
      .array(
        av.object({
          bpTenantId: av.string().minLength(1),
          frameTenantId: av.string().minLength(1),
        }),
      )
      .default([]),
    existingResourceOwners: av
      .array(
        av.object({
          bpTenantId: av.string().minLength(1),
          migrationId: av.string().minLength(1),
          issuer: av.string().minLength(1),
          subject: av.string().minLength(1),
        }),
      )
      .default([]),
    betterportal: BetterPortalConfigSchema,
  }),
);
export const EventSchemas = createEventSchemas({
  emitEvents: {},
  onEvents: {},
  emitReturnableEvents: {},
  onReturnableEvents: {},
  emitBroadcast: {},
  onBroadcast: {},
});

export class Plugin extends BPService<
  InstanceType<typeof Config>,
  typeof EventSchemas
> {
  private automationTimer?: ReturnType<typeof setInterval>;
  private automationRun: Promise<unknown> = Promise.resolve();
  private automationRunning = false;
  private stopping = false;
  static Config = Config;
  static EventSchemas = EventSchemas;
  initAfterPlugins = ["service-admin-http"];
  constructor(
    cfg: BSBServiceConstructor<
      InstanceType<typeof Config>,
      typeof EventSchemas
    >,
  ) {
    super({ ...cfg, eventSchemas: EventSchemas });
  }
  protected definition(): BPServiceDefinition {
    return {
      manifest: {
        pluginId: "cloud.betterportal.frame",
        title: "BetterFrame",
        configSchemas: FrameTenantConfigSchemas,
        permissions: [
          {
            id: AUTOMATION_PERMISSION,
            title: "Read tenant automation",
            description:
              "Subscribe an administrator-managed automation target to tenant activity.",
            defaultRoles: ["admin"],
          },
        ],
        webhooks: [
          {
            id: AUTOMATION_EVENT,
            title: "Frame activity",
            description:
              "Tenant automation signals with allowlisted fields; administrator-managed targets only.",
            payloadSchema: av.exportSchema(
              ActivitySchema,
            ) as unknown as JsonObject,
            permissions: [AUTOMATION_PERMISSION],
            prepare: async (subscriber: Subscriber, payload: unknown) => {
              // BP user checks expose grants but do not attest the signed admin role.
              if (
                subscriber.userId ||
                subscriber.appId ||
                !subscriber.can(AUTOMATION_PERMISSION) ||
                !this.tenantActive(subscriber.tenantId) ||
                !(await readyBinding(
                  getAdminRuntime().deps.repo.adapter,
                  this.config.installationId,
                  subscriber.tenantId,
                ))
              )
                return undefined;
              return ActivitySchema.parse(payload);
            },
          },
        ],
        description:
          "Tenant-isolated camera, display and fleet administration.",
      },
    };
  }
  override async init(obs: Observable): Promise<void> {
    const runtime = getAdminRuntime();
    for (const binding of this.config.existingTenantBindings) {
      await bindExistingBpTenant(
        runtime.deps.repo,
        this.config.installationId,
        binding.bpTenantId,
        binding.frameTenantId,
      );
    }
    for (const assignment of this.config.existingResourceOwners) {
      const binding = await runtime.deps.repo.adapter.get<{
        schema_name: string;
      }>(
        "SELECT t.schema_name FROM public.bp_tenant_bindings b JOIN public.tenants t ON t.id = b.frame_tenant_id WHERE b.installation_id = ? AND b.bp_tenant_id = ? AND b.state = 'ready' AND t.is_active",
        [this.config.installationId, assignment.bpTenantId],
      );
      if (!binding)
        throw new Error(
          "Ownership adoption requires an existing ready tenant binding",
        );
      await assignExistingBpResources(
        runtime.deps.repo,
        binding.schema_name,
        assignment.migrationId,
        assignment,
      );
    }
    await super.init(obs);
    const tick = () => {
      if (this.stopping || this.automationRunning) return;
      this.automationRunning = true;
      this.automationRun = relayActivities(
        runtime.deps.repo.adapter,
        this.config.installationId,
        {
          active: (tenantId) => this.tenantActive(tenantId),
          publish: (tenantId, event) => this.publishActivity(tenantId, event),
        },
      )
        .catch(() =>
          obs.log.warn("Frame automation relay will retry pending events"),
        )
        .finally(() => {
          this.automationRunning = false;
        });
    };
    this.automationTimer = setInterval(tick, 1000);
    tick();
  }
  protected override async validateTenantApp(tenantId: string, appId: string) {
    const config = this.getPortalConfig();
    return {
      allowed:
        !!config?.tenants.some((t) => t.id === tenantId && t.active) &&
        !!config.apps.some((a) => a.id === appId && a.tenantId === tenantId),
    };
  }
  // Membership prefilter only. The SDK webhook runtime and raw SSE request scope enforce the disable switch.
  tenantActive(tenantId: string): boolean {
    const config = this.getPortalConfig();
    return !!config?.tenants.some((t) => t.id === tenantId && t.active);
  }
  private async publishActivity(
    tenantId: string,
    event: Activity,
  ): Promise<void> {
    // The SDK refuses missing or stale CP authorization and persists recipient deliveries.
    await this.emitWebhook(AUTOMATION_EVENT, event, {
      tenantId,
      idempotencyKey: event.id,
    });
    // SSE is a live feed; delayed outbox recovery belongs to durable webhooks.
    if (Date.now() - new Date(event.occurredAt).getTime() > 60_000) return;
    for (const app of this.getPortalConfig()?.apps ?? []) {
      if (app.tenantId !== tenantId) continue;
      if (
        !app.routes.some(
          (route) => route.enabled && route.viewId === AUTOMATION_VIEW,
        )
      )
        continue;
      this.betterPortal.sse.emit(
        AUTOMATION_VIEW,
        { tenantId, appId: app.id },
        event,
      );
    }
  }
  async assertAutomationAccess(
    ctx: BpIdentity & {
      event?: unknown;
      rawEvent?: unknown;
      serviceId?: string;
    },
  ): Promise<void> {
    assertBpIdentity(ctx);
    requireBpAdmin(ctx);
    const rawEvent = (ctx.rawEvent ?? ctx.event) as
      BetterPortalEvent | undefined;
    const current = rawEvent
      ? await this.resolveRequestContext(rawEvent)
      : null;
    const tenant = current?.tenant;
    const app = current?.app;
    if (
      !tenant?.active ||
      tenant.webhooksEnabled === false ||
      !app ||
      tenant.id !== ctx.tenant.id ||
      app.id !== ctx.app.id ||
      app.tenantId !== tenant.id
    )
      throw createError({
        statusCode: 403,
        statusMessage: "Active BP automation scope required",
      });
    // Re-verify the bearer and current role grants for every emitted SSE item.
    const bearer = (
      (ctx.rawEvent ?? ctx.event) as { req?: Request } | undefined
    )?.req?.headers
      .get("authorization")
      ?.replace(/^Bearer /i, "");
    const user = bearer
      ? await this.getJwtVerifier(tenant.id, app.id)?.verify(bearer, {
          tenantId: tenant.id,
          appId: app.id,
        })
      : undefined;
    if (
      !user?.roles.includes("admin") ||
      user.sub !== ctx.user!.sub ||
      user.iss !== ctx.user!.iss
    )
      throw createError({
        statusCode: 403,
        statusMessage: "Verified BP administrator required",
      });
    const aliases = this.getServiceIdAliases(tenant.id) ?? {};
    // ctx.serviceId is the SDK plugin ID, not a concrete installation ID.
    const mounted = app.routes.find(
      (route) =>
        route.enabled &&
        route.viewId === AUTOMATION_VIEW &&
        route.operations.includes("frame.automation.read") &&
        this.ownsServiceBinding(tenant.id, route.serviceId),
    );
    if (
      !mounted ||
      !hasRoutePermissions(
        user,
        {
          required: true,
          permissions: [
            {
              serviceId: mounted?.serviceId ?? "",
              viewId: AUTOMATION_VIEW,
              permissions: ["read"],
            },
          ],
        },
        this.getAppAuthConfig(tenant.id, app.id),
        aliases,
      )
    )
      throw createError({
        statusCode: 403,
        statusMessage: "Frame automation read permission required",
      });
    await requireAutomationBinding(
      getAdminRuntime().deps.repo.adapter,
      this.config.installationId,
      tenant.id,
    );
  }
  async automationHistory(
    ctx: BpIdentity & {
      event?: unknown;
      rawEvent?: unknown;
      serviceId?: string;
    },
  ) {
    await this.assertAutomationAccess(ctx);
    const db = getAdminRuntime().deps.repo.adapter;
    const binding = await requireAutomationBinding(
      db,
      this.config.installationId,
      ctx.tenant.id,
    );
    const health = await db.withSearchPath(binding.schema_name, () =>
      db.get<{
        pending: string;
        dead_letters: string;
      }>(`SELECT count(*) FILTER(WHERE accepted_at IS NULL AND NOT dead_letter)::text AS pending,
      count(*) FILTER(WHERE dead_letter)::text AS dead_letters FROM bp_automation_events`),
    );
    const installed = await db.get<{ applied_at: string }>(
      "SELECT applied_at FROM public.bp_schema_migrations WHERE schema_name=? AND migration_id='automation-outbox.v1'",
      [binding.schema_name],
    );
    return {
      events: await readActivities(db, binding.schema_name),
      pending: Number(health?.pending ?? 0),
      deadLetters: Number(health?.dead_letters ?? 0),
      prospective: true as const,
      installedAt: installed
        ? new Date(installed.applied_at).toISOString()
        : undefined,
    };
  }
  override async dispose(): Promise<void> {
    this.stopping = true;
    clearInterval(this.automationTimer);
    await this.automationRun;
    await super.dispose();
  }
  async withTenant<T>(
    ctx: BpIdentity,
    operation: (deps: AdminDeps) => Promise<T>,
  ): Promise<T> {
    const deps = getAdminRuntime().deps;
    const tenant = await ensureBpTenant(
      deps.repo,
      this.config.installationId,
      ctx,
      deps.scheduleNoderedReconcile,
    );
    // Read the tenant scope only: an app override must never disable this tenant boundary.
    const isolate = userIsolationEnabled(
      this.effectiveServiceConfig(ctx.tenant.id),
    );
    return withBpUserAccess(deps, ctx, tenant, isolate, operation);
  }
}
export type PluginFeature = Pick<
  Plugin,
  "withTenant" | "assertAutomationAccess" | "automationHistory"
>;

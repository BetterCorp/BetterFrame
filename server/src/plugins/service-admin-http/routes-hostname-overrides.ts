import { assertBodySize, createError, getRouterParam, readBody, type H3 } from "h3";
import { audit } from "../../shared/audit.js";
import { normalizeHostname, parseHostnameTarget, resolveHostnamePolicy } from "../../shared/hostname-overrides.js";
import { HostnameDefaultsPage, KioskHostnameOverridesPage } from "../../web-templates/hostname-override-pages.js";
import type { AdminDeps } from "./index.js";
import { htmlPage } from "./html-response.js";

const path = "/admin/hostname-overrides";
function page(content: string, error?: string): Response {
  const response = htmlPage(content);
  return error ? new Response(response.body, { status: 422, headers: response.headers }) : response;
}

const redirect = (location: string) => new Response(null, { status: 303, headers: { location } });

export function registerHostnameOverrideRoutes(app: H3, deps: AdminDeps): void {
  const defaultsPage = async (user?: string, error?: string) =>
    page(HostnameDefaultsPage({ user, error, rules: await deps.repo.listHostnameDefaults() }), error);
  const kioskPage = async (kioskId: string, user?: string, error?: string) => {
    const kiosk = await deps.repo.getKioskById(kioskId);
    if (!kiosk) throw createError({ statusCode: 404, statusMessage: "Kiosk not found" });
    const [rules, overrides, report] = await Promise.all([
      deps.repo.listHostnameDefaults(), deps.repo.listKioskHostnameOverrides(kioskId), deps.repo.kioskHostnameReport(kioskId),
    ]);
    const policy = resolveHostnamePolicy(rules, overrides);
    return page(KioskHostnameOverridesPage({ user, error, kiosk, rules, overrides, policy, report }), error);
  };

  app.get(path, event => defaultsPage(event.context.user?.username));
  app.post(path, async event => {
    await assertBodySize(event, 4096);
    try {
      const body = await readBody<Record<string, unknown>>(event);
      const hostname = normalizeHostname(body?.hostname);
      const target = parseHostnameTarget(body?.kind, body?.value);
      await deps.repo.saveHostnameDefault({ hostname, ...target });
      await audit(deps.repo, event, "hostname-override.save-default", { resource_type: "hostname_override", resource_id: hostname, metadata: target });
      return redirect(path);
    } catch (cause) {
      return defaultsPage(event.context.user?.username, cause instanceof Error ? cause.message : "Could not save hostname");
    }
  });
  app.post(path + "/:hostname/delete", async event => {
    try {
      const hostname = normalizeHostname(getRouterParam(event, "hostname"));
      await deps.repo.deleteHostnameDefault(hostname);
      await audit(deps.repo, event, "hostname-override.remove", { resource_type: "hostname_override", resource_id: hostname });
      return redirect(path);
    } catch (cause) {
      return defaultsPage(event.context.user?.username, cause instanceof Error ? cause.message : "Could not remove hostname");
    }
  });
  app.get(path + "/kiosks/:id", event => kioskPage(getRouterParam(event, "id") ?? "", event.context.user?.username));
  app.post(path + "/kiosks/:id", async event => {
    await assertBodySize(event, 4096);
    const kioskId = getRouterParam(event, "id") ?? "";
    try {
      const body = await readBody<Record<string, unknown>>(event);
      const hostname = normalizeHostname(body?.hostname);
      const target = body?.kind === "inherit" ? null : parseHostnameTarget(body?.kind, body?.value);
      await deps.repo.setKioskHostnameOverride(kioskId, hostname, target);
      await audit(deps.repo, event, "hostname-override.save-kiosk", {
        resource_type: "kiosk", resource_id: kioskId, metadata: { hostname, kind: target?.kind ?? "inherit", value: target?.value ?? null },
      });
      return redirect(path + "/kiosks/" + encodeURIComponent(kioskId));
    } catch (cause) {
      return kioskPage(kioskId, event.context.user?.username, cause instanceof Error ? cause.message : "Could not save override");
    }
  });
}

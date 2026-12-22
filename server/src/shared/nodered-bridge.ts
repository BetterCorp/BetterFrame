import { createError } from "h3";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

export interface NoderedConfig {
  baseUrl: string;
  enabled?: boolean;
  timeoutMs?: number;
}

export interface NoderedLog {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface NoderedDashboard {
  id: string;
  name: string;
  hidden: boolean;
  path: string;
  basePath: string;
}

export interface NoderedTenantConfig {
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  api_key: string;
  active: boolean;
  deleted?: boolean;
}

export interface NoderedBridge {
  forward(
    topic: string,
    payload: Record<string, unknown>,
    tenant: { tenant_slug: string; tenant_name: string | null; tenant_id?: string | null },
    onSuccess?: () => void,
  ): void;
  signDisplayScope?(tenantId: string, pageIds: string[]): string;
  listDashboards(tenantId: string): Promise<NoderedDashboard[]>;
  reconcileServerConfigs(
    serverUrl: string,
    tenantConfigs: NoderedTenantConfig[],
  ): Promise<"updated" | "noop" | "failed">;
  deleteTenant(tenantId: string): Promise<boolean>;
}

export function initNoderedBridge(config: NoderedConfig, log: NoderedLog): NoderedBridge {
  if (!config.enabled) {
    const unavailable = () => { throw createError({statusCode:503,statusMessage:"Legacy Node-RED hosting is disabled; configure automation in BetterPortal"}); };
    return {
      forward() {},
      signDisplayScope: unavailable,
      async listDashboards() { return unavailable(); },
      async reconcileServerConfigs() { return "noop"; },
      async deleteTenant() { return true; },
    };
  }
  const base = config.baseUrl.replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? 3000;
  const managerToken = process.env["BF_NODERED_MANAGER_SECRET"]
    ?? readSecretFile(process.env["BF_NODERED_MANAGER_SECRET_FILE"]);

  return {
    signDisplayScope(tenantId, pageIds): string {
      if (managerToken.length < 32) throw new Error("Node-RED manager secret unavailable");
      const payload = Buffer.from(JSON.stringify({ tenant: tenantId, pages: [...new Set(pageIds)], expires: Date.now() + 60_000 })).toString("base64url");
      return `${payload}.${createHmac("sha256", managerToken).update(`display-scope-v1:${payload}`).digest("base64url")}`;
    },
    forward(topic, payload, tenant, onSuccess): void {
      fetch(`${base}/api/internal/${encodeURIComponent(topic)}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${managerToken}`,
          "content-type": "application/json",
          "x-betterframe-tenant": tenant.tenant_id ?? tenant.tenant_slug,
        },
        body: JSON.stringify({
          ...payload,
          tenant_slug: tenant.tenant_slug,
          tenant_key: tenant.tenant_slug,
          tenant_id: tenant.tenant_id ?? tenant.tenant_slug,
          tenant_name: tenant.tenant_name,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
        .then((response) => {
          if (response.ok) onSuccess?.();
          else log.warn(`nodered ${topic} -> ${response.status}`);
        })
        .catch((error: Error) => log.warn(`nodered ${topic} failed: ${error.message}`));
    },

    async listDashboards(tenantId): Promise<NoderedDashboard[]> {
      try {
        const response = await fetch(`${base}/_betterframe/v1/tenants/${encodeURIComponent(tenantId)}/dashboards`, {
          headers: { accept: "application/json", authorization: `Bearer ${managerToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json() as NoderedDashboard[];
      } catch (error) {
        log.warn(`nodered listDashboards failed: ${(error as Error).message}`);
        throw error;
      }
    },

    async reconcileServerConfigs(serverUrl, tenantConfigs): Promise<"updated" | "noop" | "failed"> {
      try {
        if (managerToken.length < 32) throw new Error("BF_NODERED_MANAGER_SECRET is not configured");
        for (const tenant of tenantConfigs) {
          const response = await fetch(
            `${base}/_betterframe/v1/tenants/${encodeURIComponent(tenant.tenant_id)}`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${managerToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                tenant_id: tenant.tenant_id,
                slug: tenant.tenant_slug,
                name: tenant.tenant_name,
                active: tenant.active && !tenant.deleted,
                server_url: serverUrl,
                api_key: tenant.api_key,
              }),
              signal: AbortSignal.timeout(timeoutMs),
            },
          );
          if (!response.ok) throw new Error(`tenant ${tenant.tenant_slug}: HTTP ${response.status}`);
        }
        return "updated";
      } catch (error) {
        log.warn(`nodered reconcileServerConfigs failed: ${(error as Error).message}`);
        return "failed";
      }
    },

    async deleteTenant(tenantId): Promise<boolean> {
      if (managerToken.length < 32) return false;
      try {
        const response = await fetch(
          `${base}/_betterframe/v1/tenants/${encodeURIComponent(tenantId)}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${managerToken}` },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        return response.ok;
      } catch (error) {
        log.warn(`nodered deleteTenant failed: ${(error as Error).message}`);
        return false;
      }
    },
  };
}

function readSecretFile(path: string | undefined): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

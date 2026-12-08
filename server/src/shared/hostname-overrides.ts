import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export const HOSTNAME_OVERRIDES_CAPABILITY = "hostname-overrides-v1";
export const MAX_HOSTNAME_RULES = 128;

export type HostnameTarget =
  | { kind: "default"; value: null }
  | { kind: "ip" | "alias"; value: string };

export type HostnameRule = HostnameTarget & { hostname: string };
export type HostnameConnectionRule = Exclude<HostnameRule, { kind: "default" }>;
export type HostnamePolicy = { revision: string; rules: HostnameConnectionRule[] };
export type HostnamePolicyReport = {
  revision: string;
  state: "pending" | "applied" | "error";
  message: string;
};

export function normalizeHostname(input: unknown): string {
  if (typeof input !== "string" || input.length > 254) throw new Error("Enter a hostname");
  const name = input.trim().replace(/\.$/, "");
  if (!name || /[\s\/:@?#%*\\\[\]]/u.test(name)) throw new Error("Enter an exact hostname");
  const hostname = domainToASCII(name).toLowerCase();
  if (hostname.length > 253 || isIP(hostname) ||
      !hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("Enter a valid hostname");
  }
  return hostname;
}

export function parseHostnameTarget(kind: unknown, value: unknown): HostnameTarget {
  if (kind === "default") return { kind, value: null };
  if (kind === "alias") return { kind, value: normalizeHostname(value) };
  if (kind === "ip" && typeof value === "string" && value.length <= 45) {
    const ip = value.trim();
    if (isIP(ip) === 4) return { kind, value: ip };
    if (isIP(ip) === 6 && !ip.includes("%")) {
      return { kind, value: new URL("http://[" + ip + "]/").hostname.slice(1, -1) };
    }
  }
  throw new Error("Choose Default, a valid IP address, or a hostname alias");
}

export function resolveHostnamePolicy(defaults: readonly HostnameRule[], overrides: readonly HostnameRule[]): HostnamePolicy {
  const effective = new Map(defaults.map(rule => [rule.hostname, rule]));
  for (const rule of overrides) {
    if (effective.has(rule.hostname)) effective.set(rule.hostname, rule);
  }

  const rules: HostnameConnectionRule[] = [];
  for (const hostname of [...effective.keys()].sort()) {
    const rule = effective.get(hostname);
    if (!rule || rule.kind === "default") continue;
    let destination: HostnameConnectionRule = rule;
    const visited = new Set([hostname]);
    while (destination.kind === "alias") {
      const alias = destination.value;
      if (visited.has(alias)) throw new Error("Hostname alias loop at " + alias);
      visited.add(alias);
      const next = effective.get(alias);
      if (!next || next.kind === "default") break;
      destination = next;
    }
    rules.push({ hostname, kind: destination.kind, value: destination.value });
  }
  const revision = createHash("sha256").update(JSON.stringify(rules)).digest("hex");
  return { revision, rules };
}

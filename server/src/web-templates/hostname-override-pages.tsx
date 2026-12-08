import { Layout } from "./layout.js";
import { escapeOverlayAttribute as esc } from "../shared/overlays.js";
import { HOSTNAME_OVERRIDES_CAPABILITY, type HostnamePolicy, type HostnamePolicyReport, type HostnameRule, type HostnameTarget } from "../shared/hostname-overrides.js";
import type { Kiosk } from "../shared/types.js";

type Choice = HostnameTarget["kind"] | "inherit";

function TargetFields(props: { id: string; selected: Choice; value?: string | null; kiosk?: boolean }) {
  return <div class="form-group">
    <label for={props.id + "-kind"}>Resolution</label>
    <select name="kind" id={props.id + "-kind"} class="form-input">
      {props.kiosk ? <option value="inherit" selected={props.selected === "inherit"}>Inherit tenant default</option> : ""}
      <option value="default" selected={props.selected === "default"}>Default DNS</option>
      <option value="ip" selected={props.selected === "ip"}>IP address</option>
      <option value="alias" selected={props.selected === "alias"}>Hostname alias</option>
    </select>
    <label for={props.id + "-value"}>IP address or alias</label>
    <input id={props.id + "-value"} name="value" class="form-input" maxlength="254" value={esc(props.value ?? "")} />
  </div>;
}

export function HostnameDefaultsPage(props: { user?: string; error?: string; rules: HostnameRule[] }) {
  return <Layout title="Hostname overrides" activeNav="hostname-overrides" user={props.user}>
    <p>Set the destination for a content hostname. Each kiosk can inherit the tenant default or choose a different destination.</p>
    {props.error ? <p role="alert">{esc(props.error)}</p> : ""}
    <section class="card">
      <h2>Add a hostname</h2>
      <form method="post" action="/admin/hostname-overrides">
        <div class="form-group"><label for="new-hostname">Hostname</label>
          <input id="new-hostname" name="hostname" class="form-input" maxlength="254" required />
        </div>
        <TargetFields id="new-hostname" selected="default" />
        <button class="btn btn-primary" type="submit">Save hostname</button>
      </form>
    </section>
    {props.rules.map((rule, index) => <section class="card">
      <h2>{rule.hostname}</h2>
      <form method="post" action="/admin/hostname-overrides">
        <input type="hidden" name="hostname" value={rule.hostname} />
        <TargetFields id={"hostname-" + index} selected={rule.kind} value={rule.value} />
        <button class="btn btn-primary" type="submit">Save default</button>
      </form>
      <form method="post" action={"/admin/hostname-overrides/" + encodeURIComponent(rule.hostname) + "/delete"}>
        <button class="btn btn-danger" type="submit">Remove hostname and overrides</button>
      </form>
    </section>).join("")}
  </Layout>;
}

function targetLabel(target: HostnameTarget | undefined): string {
  return target?.kind === "ip" || target?.kind === "alias" ? target.value : "Default DNS";
}

export function KioskHostnameOverridesPage(props: {
  user?: string; error?: string; kiosk: Kiosk; rules: HostnameRule[]; overrides: HostnameRule[];
  policy: HostnamePolicy; report: HostnamePolicyReport | null;
}) {
  const { kiosk, rules, policy, report } = props;
  const overrides = new Map(props.overrides.map(rule => [rule.hostname, rule]));
  const effective = new Map(policy.rules.map(rule => [rule.hostname, rule]));
  const supported = kiosk.capabilities?.includes(HOSTNAME_OVERRIDES_CAPABILITY);
  const state = !supported ? "Kiosk app support required"
    : report?.revision !== policy.revision ? "Pending"
    : report.state === "applied" ? "Applied" : report.state === "error" ? "Error" : "Pending";
  const action = "/admin/hostname-overrides/kiosks/" + encodeURIComponent(kiosk.id);
  return <Layout title={"Hostname overrides for " + kiosk.name} activeNav="kiosks" user={props.user}>
    <p><a href={"/admin/kiosks/" + encodeURIComponent(kiosk.id)}>Back to kiosk</a>
      {" · "}<a href="/admin/hostname-overrides">Manage tenant defaults</a></p>
    <p role="status">{state}</p>
    {report?.revision === policy.revision && report.message ? <p>{esc(report.message)}</p> : ""}
    {props.error ? <p role="alert">{esc(props.error)}</p> : ""}
    {rules.length ? <div class="table-wrap">
      <table>
        <thead><tr><th>Hostname</th><th>Tenant default</th><th>Effective destination</th><th>Kiosk override</th></tr></thead>
        <tbody>
          {rules.map((rule, index) => {
            const override = overrides.get(rule.hostname);
            return <tr>
              <td>{rule.hostname}</td>
              <td>{targetLabel(rule)}</td>
              <td>{targetLabel(effective.get(rule.hostname))}</td>
              <td><form method="post" action={action}>
                <input type="hidden" name="hostname" value={rule.hostname} />
                <TargetFields id={"kiosk-hostname-" + index} selected={override?.kind ?? "inherit"} value={override?.value} kiosk />
                <button class="btn btn-primary" type="submit">Save override</button>
              </form></td>
            </tr>;
          })}
        </tbody>
      </table>
    </div> : <p>No hostnames configured.</p>}
  </Layout>;
}

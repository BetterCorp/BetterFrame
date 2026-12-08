import { Layout, LocalTime } from "./layout.js";
import { escapeOverlayAttribute as esc } from "../shared/overlays.js";
import { activeTrustedCas, MAX_TRUSTED_CAS, trustedCaRevision, type TrustedCa, type TrustedCaStatus } from "../shared/trusted-cas.js";
import type { Kiosk } from "../shared/types.js";

export function TrustedCasPage(props: { user?: string; error?: string; cas: TrustedCa[]; kiosks: Kiosk[];
  reports: Array<TrustedCaStatus & { kiosk_id: string; reported_at: string }> }) {
  const active = activeTrustedCas(props.cas);
  const desired = trustedCaRevision(active);
  const overLimit = active.length > MAX_TRUSTED_CAS;
  return <Layout title="Trusted certificate authorities" activeNav="trusted-cas" user={props.user}>
    <p>Every kiosk in this tenant receives the active CA certificates when it connects. This lets kiosks display internal HTTPS sites.</p>
    <p>Certificates apply to the kiosk’s system or user trust store and may affect other applications. Upload a public, self-signed CA root.</p>
    {props.error ? <p role="alert">{esc(props.error)}</p> : ""}
    {overLimit ? <p role="alert">This tenant has {active.length} active roots. Remove unused roots to reach {MAX_TRUSTED_CAS} or fewer and resume provisioning. Kiosks retain their last applied trust policy.</p> : ""}
    <section class="card"><h2>Add a CA certificate</h2>
      <form method="post" action="/admin/trusted-cas" enctype="multipart/form-data">
        <div class="form-group"><label for="ca-name">Name</label><input id="ca-name" name="name" class="form-input" required maxlength="128" /></div>
        <div class="form-group"><label for="ca-file">Certificate (PEM or DER, up to 16 KiB)</label><input id="ca-file" name="certificate" type="file" accept=".pem,.crt,.cer,.der" required /></div>
        <button class="btn btn-primary" type="submit">Add certificate</button>
      </form>
    </section>
    <h2>Certificate library</h2>
    {props.cas.length ? <div class="table-wrap"><table><thead><tr><th>Name / subject</th><th>SHA-256 fingerprint</th><th>Expires</th><th>Actions</th></tr></thead><tbody>
      {props.cas.map(ca => <tr><td>{esc(ca.name)}<br /><small>{esc(ca.subject)}</small></td><td><code style="overflow-wrap:anywhere">{ca.fingerprint_sha256}</code></td>
        <td><LocalTime value={ca.not_after} format="full" /></td><td><a class="btn" href={`/admin/trusted-cas/${ca.id}/certificate`}>Download PEM</a>
        <a class="btn" href={`/admin/trusted-cas/${ca.id}/certificate?format=der`}>Download Windows .cer</a>
        <form method="post" action={`/admin/trusted-cas/${ca.id}/delete`}><button class="btn btn-danger" type="submit">Remove from all kiosks</button></form></td></tr>)}
    </tbody></table></div> : <p>No CA certificates have been added.</p>}
    <section class="card" id="manual-windows-ca">
      <h2>Windows manual action</h2>
      <p>The BetterFrame Updater service runs as LocalSystem and manages app updates. The signed-in desktop agent applies certificates and needs elevation to change machine trust. If the kiosk reports manual action, use an administrator account on that kiosk.</p>
      <ol>
        <li>To install a missing root, select <strong>Download Windows .cer</strong> in the library. Open the file and choose <strong>Install Certificate → Local Machine → Place all certificates in the following store → Trusted Root Certification Authorities</strong>.</li>
        <li>To remove a root that BetterFrame previously requested, open <code>certlm.msc</code> and go to <strong>Trusted Root Certification Authorities → Certificates</strong>. Match the Windows thumbprint for that exact root before removing it.</li>
        <li>Keep the kiosk connected so it can check the store again and report <strong>Applied</strong>.</li>
      </ol>
    </section>
    <section class="card" id="manual-android-ca">
      <h2>Android manual action</h2>
      <p>Managed Android kiosks install roots automatically when BetterFrame is the device or profile owner. Otherwise, download the root and install it through <strong>Android Settings → Security → Encryption and credentials → Install a CA certificate</strong>. Use the same settings to remove a previously requested root.</p>
    </section>
    <h2>Kiosk trust status</h2>
    <p>Kiosks apply changes on their next connection. Removing a certificate withdraws it from the tenant policy. BetterFrame removes the roots it installed and reports manual action for any previously requested roots that still need to be removed.</p>
    {props.kiosks.map(kiosk => {
      const report = props.reports.find(r => r.kiosk_id === kiosk.id);
      const state = overLimit ? "Policy exceeds kiosk limit" : !report ? "Awaiting kiosk report" : report.revision !== desired ? "Pending policy change" : report.state === "error" ? "Error" : report.state === "applied" ? "Applied" : report.state === "manual_action" ? "Manual action required" : "Pending";
      const windows = kiosk.capabilities?.includes("windows") || kiosk.firmware_target === "windows-x64";
      const android = kiosk.capabilities?.includes("android-viewer");
      return <section class="card"><h3>{esc(kiosk.name)}</h3><p role="status">{state}{report ? <span> · <LocalTime value={report.reported_at} /></span> : ""}</p>
        {report?.message ? <p>{esc(report.message)}</p> : ""}
        {state === "Manual action required" && windows ? <a href="#manual-windows-ca">How to install or remove a Windows root</a> : ""}
        {state === "Manual action required" && android ? <a href="#manual-android-ca">How to install or remove an Android root</a> : ""}
      </section>;
    }).join("")}
  </Layout>;
}

use crate::platform as os;
use base64::{Engine, engine::general_purpose::STANDARD};
use betterframe_client_core::{
    bundle::TrustedCa, machine_trust::{Approval, registry},
    trusted_cas::{TrustReport as Report, revision, validate},
};
use betterframe_windows_updater::{Identity, endpoint, save};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use std::{
    fs, io::Read, os::windows::process::CommandExt, path::Path,
    process::{Command, Stdio}, sync::atomic::Ordering, time::{Duration, Instant},
};
use windows_sys::Win32::System::{
    Registry::{HKEY_LOCAL_MACHINE, REG_QWORD, RegSetKeyValueW},
    Threading::CREATE_NO_WINDOW,
};

const SCRIPT: &str = include_str!("trusted-cas.ps1");
const ENDPOINT: &str = "/api/kiosk/trusted-cas";

#[derive(Deserialize)]
struct Policy {
    tenant_id: String,
    trusted_cas: Vec<TrustedCa>,
}

#[derive(Deserialize, Serialize)]
struct Applied {
    origin: String,
    tenant_id: String,
    report: Report,
    checked_at: i64,
}

pub fn run() {
    let client = Client::builder()
        .https_only(true).no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(15)).build();
    let Ok(client) = client else {
        os::log("Cannot initialize the Windows Trusted CAs HTTPS client");
        return;
    };
    let mut last_error = None;
    while !os::STOP.load(Ordering::SeqCst) {
        let error = poll(&client).err();
        if error != last_error {
            if let Some(reason) = &error { os::log(&format!("Trusted CAs: {reason}")); }
            last_error = error;
        }
        for _ in 0..30 {
            if os::STOP.load(Ordering::SeqCst) { return; }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}

fn poll(client: &Client) -> Result<(), String> {
    let Some(approval) = registry::approval() else { return Ok(()); };
    let identity: Identity = os::read_state(&os::state_dir().join("state.json"))
        .map_err(|_| "Waiting for BetterFrame kiosk enrollment")?;
    let Some(key) = identity.kiosk_key.as_ref().filter(|key| !key.is_empty() && key.len() <= 512) else {
        return Ok(());
    };
    if identity.demo || !approval.matches_origin(&identity.server_url) { return Ok(()); }

    let directory = os::root().join("trusted-cas");
    fs::create_dir_all(&directory).map_err(|_| "Cannot create protected CA service storage")?;
    let status_path = directory.join("last-verified.json");
    let previous = fs::read(&status_path).ok()
        .and_then(|bytes| serde_json::from_slice::<Applied>(&bytes).ok())
        .filter(|status| status.origin == approval.origin && status.tenant_id == approval.tenant_id);
    let response = client.post(endpoint(&approval.origin, ENDPOINT)?).bearer_auth(key)
        .json(&serde_json::json!({
            "tenant_id": approval.tenant_id, "status": previous.as_ref().map(|value| &value.report),
        }))
        .send().map_err(|_| "The approved coordinator is unreachable")?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("The approved coordinator returned HTTP {}", response.status()));
    }
    let mut bytes = Vec::new();
    response.take(1024 * 1024 + 1).read_to_end(&mut bytes)
        .map_err(|_| "Cannot read the approved coordinator's CA policy")?;
    if bytes.len() > 1024 * 1024 { return Err("The coordinator CA policy exceeds the response limit".into()); }
    let policy: Policy = serde_json::from_slice(&bytes).map_err(|_| "Invalid coordinator CA policy")?;
    if policy.tenant_id != approval.tenant_id { return Err("Coordinator CA policy belongs to a different tenant".into()); }

    validate(&policy.trusted_cas)?;
    let revision = revision(&policy.trusted_cas);
    if previous.as_ref().is_some_and(|last| last.report.revision == revision
        && last.report.state == "applied" && (0..300).contains(&(os::now() - last.checked_at))) {
        return Ok(());
    }
    if registry::approval().as_ref() != Some(&approval) || os::STOP.load(Ordering::SeqCst) {
        return Ok(());
    }
    let report = reconcile(&directory, &policy, &revision, &approval)?;
    save(&status_path, &Applied { origin: approval.origin, tenant_id: approval.tenant_id, report, checked_at: os::now() })
}

fn reconcile(directory: &Path, policy: &Policy, revision: &str, approval: &Approval) -> Result<Report, String> {
    let instance = directory.join(format!("run-{}-{}", std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()));
    fs::create_dir(&instance).map_err(|_| "Cannot create privileged CA operation directory")?;
    let result = run_installer(directory, &instance, policy, revision, approval);
    let _ = fs::remove_dir_all(&instance);
    result
}

fn run_installer(directory: &Path, instance: &Path, policy: &Policy, revision: &str, approval: &Approval) -> Result<Report, String> {
    let request = instance.join("request.json");
    let report = instance.join("report.json");
    save(&request, &serde_json::json!({ "trusted_cas": policy.trusted_cas }))?;
    let powershell = std::env::var_os("SystemRoot").map(std::path::PathBuf::from)
        .ok_or("Windows SystemRoot is unavailable")?
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let encoded = STANDARD.encode(SCRIPT.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
    let mut child = Command::new(powershell)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .env("BF_CA_STATE", directory).env("BF_CA_REQUEST", &request).env("BF_CA_REPORT", &report)
        .env("TEMP", instance).env("TMP", instance).current_dir(instance)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW)
        .spawn().map_err(|_| "Cannot start the Windows certificate reconciler")?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|_| "Cannot inspect the certificate reconciler")? {
            if matches!(status.code(), Some(10 | 11)) { notify_renderers()?; }
            let parsed = fs::read(&report).ok().and_then(|bytes| serde_json::from_slice::<Report>(&bytes).ok());
            return Ok(parsed.filter(|parsed| parsed.revision == revision
                && matches!(parsed.state.as_str(), "applied" | "error" | "manual_action")
                && parsed.message.chars().count() <= 1024)
                .unwrap_or_else(|| Report { revision: revision.to_owned(), state: "error".into(),
                    message: "Windows could not verify or apply the trusted CA policy.".into() }));
        }
        if started.elapsed() > Duration::from_secs(45) || os::STOP.load(Ordering::SeqCst)
            || registry::approval().as_ref() != Some(approval) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Windows certificate reconciliation was interrupted".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn notify_renderers() -> Result<(), String> {
    let generation = (chrono::Utc::now().timestamp_millis().max(1) as u64).to_le_bytes();
    let result = unsafe {
        RegSetKeyValueW(HKEY_LOCAL_MACHINE, registry::wide(registry::PATH).as_ptr(),
            registry::wide("Generation").as_ptr(), REG_QWORD, generation.as_ptr().cast(), generation.len() as u32)
    };
    if result == 0 { Ok(()) } else { Err("Cannot publish the Windows trust change to the desktop agent".into()) }
}

use crate::core::hostname_policy::HostnamePolicy;
use serde_json::{Value, json};
use std::sync::Mutex;

static REPORT: Mutex<Option<Value>> = Mutex::new(None);

pub(super) fn restore(server: &str) {
    let path = crate::server::state_file("hostname-policy.json");
    if let Some(policy) = crate::at_rest::read_maybe_encrypted(&path)
        .and_then(|bytes| serde_json::from_slice::<HostnamePolicy>(&bytes).ok())
    {
        apply(server, policy, false);
    }
}

pub(super) fn accept(server: &str, value: &Value) {
    match serde_json::from_value::<HostnamePolicy>(value.clone()) {
        Ok(policy) => apply(server, policy, true),
        Err(error) => tracing::warn!("hostname policy response is invalid: {error}"),
    }
}

fn apply(server: &str, policy: HostnamePolicy, save: bool) {
    let path = crate::server::state_file("hostname-policy.json");
    let result = crate::desktop_hostnames::apply(&policy, server, true).and_then(|()| {
        if save {
            let bytes = serde_json::to_vec(&policy).map_err(|error| error.to_string())?;
            if crate::at_rest::read_maybe_encrypted(&path).as_ref() != Some(&bytes) {
                crate::at_rest::write_encrypted(&path, &bytes).map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    });
    let report = match result {
        Ok(()) => json!({ "revision": policy.revision, "state": "applied", "message": "" }),
        Err(error) => json!({ "revision": policy.revision, "state": "error", "message": error.chars().take(256).collect::<String>() }),
    };
    if let Ok(mut current) = REPORT.lock() { *current = Some(report); }
}

pub(super) fn report() -> Option<Value> {
    REPORT.lock().ok()?.clone()
}

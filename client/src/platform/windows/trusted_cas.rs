use super::*;
use betterframe_client_core::machine_trust::registry;
use crate::trusted_cas::{TrustReport, revision};

pub(super) fn unapproved_report(server_url: &str) -> Option<TrustReport> {
    if registry::approval().is_some_and(|approval| approval.matches_origin(server_url)) {
        return None; // The service reports its own policy directly to the coordinator.
    }
    let cas = load_trusted_cas().ok()?;
    Some(TrustReport {
        revision: revision(&cas),
        state: if cas.is_empty() { "applied" } else { "manual_action" }.into(),
        message: if cas.is_empty() { String::new() } else {
            "Approve this BetterFrame coordinator and tenant for the Windows service on this kiosk.".into()
        },
    })
}

pub(super) async fn watch_machine_trust(app: Arc<Mutex<Option<Child>>>) {
    let mut generation = registry::generation();
    loop {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let next = registry::generation();
        if next != 0 && next != generation {
            match restart_app(&app) {
                Ok(()) => generation = next,
                Err(error) => warn!("restart renderer after machine trust changed: {error}"),
            }
        }
    }
}

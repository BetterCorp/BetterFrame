use super::*;
use crate::core::hostname_policy::HostnamePolicy;
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};

const POLICY: &str = "hostname-policy.json";
const REPORT: &str = "hostname-policy-status.json";
const TIMEOUT: Duration = Duration::from_secs(20);

pub(super) fn accept(policy: &HostnamePolicy, server: &str) -> Result<bool, String> {
    if let Err(error) = policy.playback_routes(server) {
        write_report(&policy.revision, "error", error);
        return Ok(false);
    }
    let path = state_dir().join(POLICY);
    let bytes = serde_json::to_vec(policy).map_err(|error| error.to_string())?;
    let previous = read_protected_or_plain(&path).ok();
    if previous.as_ref() == Some(&bytes) {
        return Ok(false);
    }
    write_protected(&path, &bytes)?;
    if previous.is_none() && policy.rules.is_empty() {
        write_report(&policy.revision, "applied", "");
        return Ok(false);
    }
    let previous_policy = previous.as_deref().and_then(|bytes| serde_json::from_slice::<HostnamePolicy>(bytes).ok());
    // Changing only a destination leaves the browser's exact-host PAC rules
    // intact. The renderer can update its local proxy without restarting.
    Ok(previous_policy.is_none_or(|previous| !same_hosts(&previous, policy)))
}

pub(super) fn report() -> Option<serde_json::Value> {
    serde_json::from_slice(&read_protected_or_plain(&state_dir().join(REPORT)).ok()?).ok()
}

pub(super) fn clear(directory: &std::path::Path) -> Result<(), String> {
    for name in [POLICY, REPORT] {
        match fs::remove_file(directory.join(name)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

#[derive(Clone)]
pub(super) struct ProfileRouting {
    pub path: PathBuf,
    ready: Arc<AtomicBool>,
    deadline: Instant,
}

impl ProfileRouting {
    pub fn ready(&self) -> bool { self.ready.load(Ordering::Acquire) }
    pub fn expired(&self) -> bool { Instant::now() >= self.deadline }
}

struct RendererRouting {
    revision: String,
    profiles: HashMap<String, ProfileRouting>,
    report: &'static str,
}

thread_local! {
    static ROUTING: RefCell<Option<RendererRouting>> = const { RefCell::new(None) };
}

fn write_report(revision: &str, state: &str, message: &str) {
    let bytes = serde_json::to_vec(&serde_json::json!({ "revision": revision, "state": state, "message": message }));
    if let Ok(bytes) = bytes { let _ = write_protected(&state_dir().join(REPORT), &bytes); }
}

pub(super) fn restore(server: &str) -> Result<(), String> {
    let path = state_dir().join(POLICY);
    if !path.try_exists().map_err(|error| error.to_string())? { return Ok(()); }
    let policy: HostnamePolicy = serde_json::from_slice(&read_protected_or_plain(&path)?).map_err(|error| error.to_string())?;
    if let Err(error) = crate::desktop_hostnames::apply(&policy, server, false) {
        write_report(&policy.revision, "error", &error);
        return Err(error);
    }
    ROUTING.with(|routing| *routing.borrow_mut() = Some(RendererRouting {
        revision: policy.revision, profiles: HashMap::new(), report: "",
    }));
    Ok(())
}

fn same_hosts(previous: &HostnamePolicy, next: &HostnamePolicy) -> bool {
    previous.rules.iter().map(|rule| &rule.hostname).eq(next.rules.iter().map(|rule| &rule.hostname))
}

pub(super) fn refresh(server: &str) -> Result<(), String> {
    let path = state_dir().join(POLICY);
    if !path.try_exists().map_err(|error| error.to_string())? { return Ok(()); }
    let policy: HostnamePolicy = serde_json::from_slice(&read_protected_or_plain(&path)?).map_err(|error| error.to_string())?;
    ROUTING.with(|routing| {
        let mut routing = routing.borrow_mut();
        let Some(state) = routing.as_mut() else { return Ok(()); };
        if state.revision == policy.revision { return Ok(()); }
        let current = crate::desktop_hostnames::active_routes();
        let next = policy.playback_routes(server).map_err(str::to_string)?;
        // A changed host list is applied on the agent's controlled renderer restart.
        if !current.hostnames().eq(next.hostnames()) { return Ok(()); }
        crate::desktop_hostnames::apply(&policy, server, false)?;
        if let Some(registry) = CAMERA_PIPELINES.get() {
            registry.lock().unwrap().retain(|_, entry| {
                let Some(hostname) = crate::desktop_hostnames::camera_hostname(&entry.pipeline) else { return true; };
                if current.destination(&hostname) == next.destination(&hostname) { return true; }
                let _ = entry.pipeline.set_state(gstreamer::State::Null);
                false
            });
        }
        state.revision = policy.revision;
        state.report = "";
        Ok(())
    })
}

pub(super) fn profile(name: Option<&str>) -> Result<Option<ProfileRouting>, String> {
    let Some(address) = crate::desktop_hostnames::proxy_address() else { return Ok(None); };
    let name = name.unwrap_or("default");
    ROUTING.with(|routing| {
        let mut routing = routing.borrow_mut();
        let state = routing.as_mut().ok_or("Hostname routing is unavailable")?;
        if let Some(profile) = state.profiles.get(name) {
            return Ok(Some(profile.clone()));
        }
        let profile = prepare_profile(name, address)?;
        state.profiles.insert(name.into(), profile.clone());
        Ok(Some(profile))
    })
}

pub(super) fn update_report() {
    ROUTING.with(|routing| {
        let mut routing = routing.borrow_mut();
        let Some(state) = routing.as_mut() else { return; };
        let (status, message) = if state.profiles.values().all(ProfileRouting::ready) {
            ("applied", "")
        } else if state.profiles.values().any(|entry| entry.expired() && !entry.ready()) {
            ("error", "WebView2 did not confirm the routing profile")
        } else {
            ("pending", "Waiting for WebView2 to apply hostname routing")
        };
        if state.report != status {
            write_report(&state.revision, status, message);
            state.report = status;
        }
    });
}

fn prepare_profile(name: &str, proxy: std::net::SocketAddr) -> Result<ProfileRouting, String> {
    use sha2::{Digest, Sha256};
    let root = webview_data_dir().join("BetterFrameExtensions").join(format!("{:x}", Sha256::digest(name.as_bytes())));
    let extension = root.join("HostnameOverrides");
    fs::create_dir_all(&extension).map_err(|error| error.to_string())?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|error| error.to_string())?;
    let callback = listener.local_addr().map_err(|error| error.to_string())?;
    let nonce = format!("{:032x}", rand::random::<u128>());
    let ready = Arc::new(AtomicBool::new(false));
    let deadline = Instant::now() + TIMEOUT;
    let hostnames: Vec<_> = crate::desktop_hostnames::active_routes().hostnames().map(str::to_string).collect();
    let pac = format!(
        "function FindProxyForURL(url, host) {{ host=host.toLowerCase().replace(/\\.$/,''); return {}.indexOf(host)>=0 ? 'PROXY {proxy}' : 'DIRECT'; }}",
        serde_json::to_string(&hostnames).map_err(|error| error.to_string())?
    );
    let worker = format!(r#"
function configureRouting() {{
  const setting = {{mode:"pac_script",pacScript:{{data:{},mandatory:true}}}};
  chrome.proxy.settings.set({{value:setting,scope:"regular"}}, () => {{
    if (chrome.runtime.lastError) return;
    chrome.proxy.settings.get({{incognito:false}}, result => {{
      if (result.levelOfControl === "controlled_by_this_extension") {{
        fetch("http://{callback}/{nonce}", {{cache:"no-store"}}).catch(() => {{}});
      }}
    }});
  }});
}}
chrome.runtime.onInstalled.addListener(configureRouting);
chrome.runtime.onStartup.addListener(configureRouting);
configureRouting();
"#, serde_json::to_string(&pac).map_err(|error| error.to_string())?);
    fs::write(extension.join("worker.js"), worker).map_err(|error| error.to_string())?;
    fs::write(extension.join("manifest.json"), br#"{
        "manifest_version": 3,
        "name": "BetterFrame hostname routing",
        "version": "1.0",
        "permissions": ["proxy"],
        "host_permissions": ["http://127.0.0.1/*"],
        "background": { "service_worker": "worker.js" }
    }"#).map_err(|error| error.to_string())?;

    listener.set_nonblocking(true).map_err(|error| error.to_string())?;
    let confirmation = ready.clone();
    std::thread::spawn(move || {
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
                    let mut line = String::new();
                    use std::io::Read;
                    let result = BufReader::new(&stream).take(512).read_line(&mut line);
                    let expected = format!("/{nonce}");
                    if result.is_ok() && line.split_ascii_whitespace().take(2).eq(["GET", expected.as_str()]) {
                        confirmation.store(true, Ordering::Release);
                        let _ = stream.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
                        break;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
    });
    Ok(ProfileRouting { path: root, ready, deadline })
}

use crate::bundle::WebPermissions;
use gtk4::{glib, prelude::*};
use std::{cell::{Cell, RefCell}, collections::HashMap, rc::Rc, time::{Duration, Instant}};
use webkit6::prelude::*;

thread_local! {
    static PROFILES: RefCell<HashMap<(String, bool), glib::WeakRef<webkit6::NetworkSession>>> =
        RefCell::new(HashMap::new());
}

pub(super) fn profile_session(profile: &str, ephemeral: bool) -> webkit6::NetworkSession {
    let key = (profile.to_string(), ephemeral);
    PROFILES.with(|profiles| {
        let mut profiles = profiles.borrow_mut();
        if let Some(session) = profiles.get(&key).and_then(glib::WeakRef::upgrade) {
            return session;
        }
        profiles.retain(|_, session| session.upgrade().is_some());
        let session = if ephemeral {
            webkit6::NetworkSession::new_ephemeral()
        } else {
            let directory = super::server::web_profiles_dir().join(profile);
            let data = directory.join("data");
            let cache = directory.join("cache");
            let cookies = directory.join("cookies.sqlite");
            match std::fs::create_dir_all(&data).and_then(|_| std::fs::create_dir_all(&cache)) {
                Ok(()) => {
                    let session = webkit6::NetworkSession::new(
                        Some(data.to_string_lossy().as_ref()),
                        Some(cache.to_string_lossy().as_ref()),
                    );
                    if let Some(manager) = session.cookie_manager() {
                        manager.set_persistent_storage(cookies.to_string_lossy().as_ref(), webkit6::CookiePersistentStorage::Sqlite);
                    }
                    session
                }
                Err(error) => {
                    tracing::warn!("could not persist web profile; using isolated temporary storage: {error}");
                    webkit6::NetworkSession::new_ephemeral()
                }
            }
        };
        profiles.insert(key, session.downgrade());
        session
    })
}

pub(super) fn create(config: &WebPermissions, session: &webkit6::NetworkSession) -> webkit6::WebView {
    let policy = webkit6::WebsitePolicies::builder().autoplay(if config.autoplay {
        webkit6::AutoplayPolicy::Allow
    } else { webkit6::AutoplayPolicy::Deny }).build();
    apply_hostname_proxy(session, crate::desktop_hostnames::proxy_address());
    let view = webkit6::WebView::builder().website_policies(&policy).network_session(session).build();
    if let Some(settings) = webkit6::prelude::WebViewExt::settings(&view) {
        settings.set_enable_media(true);
        settings.set_enable_media_stream(true);
        settings.set_enable_encrypted_media(config.protected_media);
        settings.set_media_playback_requires_user_gesture(!config.autoplay);
        settings.set_media_playback_allows_inline(true);
        settings.set_enable_fullscreen(false);
        settings.set_javascript_can_open_windows_automatically(true);
    }
    view
}

pub(super) fn apply_hostname_proxy(session: &webkit6::NetworkSession, proxy: Option<std::net::SocketAddr>) {
    if let Some(proxy) = proxy {
        let settings = webkit6::NetworkProxySettings::new(Some(&format!("http://{proxy}")), &[]);
        session.set_proxy_settings(webkit6::NetworkProxyMode::Custom, Some(&settings));
    } else {
        session.set_proxy_settings(webkit6::NetworkProxyMode::Default, None);
    }
}

fn origin(uri: &str) -> Option<String> {
    url::Url::parse(uri).ok().filter(|url| matches!(url.scheme(), "http" | "https"))
        .map(|url| url.origin().ascii_serialization())
}

pub(super) fn install(view: &webkit6::WebView, config: WebPermissions, source: Option<&str>, server: &str, key: &str) {
    let expected = source.and_then(|uri| url::Url::parse(uri).or_else(|_| url::Url::parse(server)?.join(uri)).ok())
        .and_then(|uri| origin(uri.as_str()));
    let html = source.is_none();
    view.set_is_muted(true);
    let sound = config.audio;
    view.connect_map(move |view| view.set_is_muted(!sound));
    view.connect_unmap(|view| view.set_is_muted(true));
    view.connect_permission_request(move |view, request| {
        let current = view.uri();
        let trusted = expected.as_ref().is_some_and(|expected| current.as_deref().and_then(origin).as_ref() == Some(expected))
            || (html && current.as_deref() == Some("about:blank"));
        let (kind, allowed) = if let Some(media) = request.downcast_ref::<webkit6::UserMediaPermissionRequest>() {
            let audio = media.is_for_audio_device();
            let video = media.is_for_video_device();
            let display = webkit6::functions::user_media_permission_is_for_display_device(media);
            ("media capture", !display && (audio || video) && (!audio || config.microphone) && (!video || config.camera))
        } else if request.is::<webkit6::GeolocationPermissionRequest>() { ("location", config.location) }
        else if request.is::<webkit6::NotificationPermissionRequest>() { ("notifications", config.notifications) }
        else if request.is::<webkit6::ClipboardPermissionRequest>() { ("clipboard", config.clipboard) }
        else if request.is::<webkit6::DeviceInfoPermissionRequest>() { ("media devices", config.device_info) }
        else if request.is::<webkit6::MediaKeySystemPermissionRequest>() { ("protected media", config.protected_media) }
        else if request.is::<webkit6::WebsiteDataAccessPermissionRequest>() { ("cross-site storage", config.cross_site_storage) }
        else if request.is::<webkit6::PointerLockPermissionRequest>() { ("pointer lock", config.pointer_lock) }
        else { ("unsupported", false) };
        let allowed = trusted && allowed;
        tracing::info!("web permission {kind}: allowed={allowed}, trusted_origin={trusted}");
        if allowed { request.allow(); } else { request.deny(); }
        true
    });
    view.connect_enter_fullscreen(|_| true);
    view.connect_script_dialog(|_, dialog| {
        match dialog.dialog_type() {
            webkit6::ScriptDialogType::Confirm => dialog.confirm_set_confirmed(false),
            webkit6::ScriptDialogType::BeforeUnloadConfirm => dialog.confirm_set_confirmed(true),
            _ => {}
        }
        // Returning handled without retaining the dialog closes it immediately.
        true
    });
    view.connect_authenticate(|_, request| { request.cancel(); true });
    view.connect_context_menu(|_, _, _| true);
    view.connect_print(|_, _| true);
    view.connect_run_color_chooser(|_, request| { request.finish(); true });
    view.connect_run_file_chooser(|_, request| { request.cancel(); true });
    view.connect_show_notification(|_, notification| { notification.close(); true });
    let server = server.to_string();
    let key = key.to_string();
    let create_server = server.clone();
    let create_key = key.clone();
    // webkit6 0.4's typed create binding requires a non-null Widget, although
    // WebKit explicitly accepts null to decline window creation. Use the typed
    // GObject values so no extra WebView/window is ever allocated.
    view.connect_local("create", false, move |values| {
        let view = values[0].get::<webkit6::WebView>().expect("create view");
        let mut action = values[1].get::<webkit6::NavigationAction>().expect("navigation action");
        if let Some(request) = action.request() {
            route_new_window(&view, request, &create_server, &create_key);
        }
        Some(Option::<gtk4::Widget>::None.to_value())
    });
    view.connect_decide_policy(move |view, decision, kind| {
        if kind != webkit6::PolicyDecisionType::NewWindowAction { return false; }
        let request = decision.downcast_ref::<webkit6::NavigationPolicyDecision>()
            .and_then(|decision| decision.navigation_action()).and_then(|mut action| action.request());
        decision.ignore();
        if let Some(request) = request {
            route_new_window(view, request, &server, &key);
        }
        true
    });
}

fn route_new_window(view: &webkit6::WebView, request: webkit6::URIRequest, server: &str, key: &str) {
    let weak = view.downgrade();
    let server = server.to_string();
    let key = key.to_string();
    glib::idle_add_local_once(move || {
        if let Some(view) = weak.upgrade() { super::load_webview_request(&view, &request, &server, &key); }
    });
}

pub(super) fn cancelled_load(error: &glib::Error) -> bool {
    error.matches(webkit6::NetworkError::Cancelled)
        || error.matches(webkit6::PolicyError::FrameLoadInterruptedByPolicyChange)
        || error.matches(webkit6::MediaError::Load)
}

const FAILED_KEY: &str = "betterframe-web-page-failed";

pub(super) fn page_failed(view: &webkit6::WebView) -> bool {
    // This private key is written once, with this exact type, before loading.
    unsafe { view.data::<Cell<bool>>(FAILED_KEY).is_some_and(|value| value.as_ref().get()) }
}

fn set_page_failed(view: &webkit6::WebView, failed: bool) {
    unsafe { if let Some(value) = view.data::<Cell<bool>>(FAILED_KEY) { value.as_ref().set(failed); } }
}

pub(super) fn install_recovery(view: &webkit6::WebView, server: &str, key: &str, html: Option<&str>) {
    let server = server.to_string();
    let key = key.to_string();
    let html = html.map(str::to_string);
    unsafe { view.set_data(FAILED_KEY, Cell::new(false)); }
    struct Recovery { pending: Cell<bool>, failed: Cell<bool>, target: RefCell<Option<String>>, attempts: RefCell<Vec<Instant>> }
    let recovery = Rc::new(Recovery { pending: Cell::new(false), failed: Cell::new(false), target: RefCell::new(None), attempts: RefCell::new(Vec::new()) });
    let state = recovery.clone();
    view.connect_load_changed(move |view, event| match event {
        webkit6::LoadEvent::Started => { state.failed.set(false); set_page_failed(view, false); },
        webkit6::LoadEvent::Finished if !state.failed.get() => { state.pending.set(false); state.target.replace(None); },
        _ => {}
    });
    let state = recovery.clone();
    view.connect_load_failed(move |view, _, uri, error| {
        if !cancelled_load(error) {
            state.failed.set(true); state.pending.set(true); set_page_failed(view, true);
            state.target.replace(Some(uri.to_string()));
            tracing::warn!("web page load failed (network {:?}, domain {:?}); recovery pending", error.kind::<webkit6::NetworkError>(), error.domain());
        }
        // Shared page health lets later action runners observe this failure
        // even though the handled signal stops propagation. Suppress WebKit's
        // alternate error document, whose load events look like a success.
        true
    });
    let state = recovery.clone();
    view.connect_web_process_terminated(move |view, reason| {
        state.failed.set(true); state.pending.set(true); set_page_failed(view, true);
        if state.target.borrow().is_none() { state.target.replace(view.uri().map(|uri| uri.to_string())); }
        tracing::warn!("web process terminated ({reason:?}); recovery pending");
    });
    let weak = view.downgrade();
    // Recover only visible blocks, with at most three reloads in five minutes.
    glib::timeout_add_local(Duration::from_secs(2), move || {
        let Some(view) = weak.upgrade() else { return glib::ControlFlow::Break };
        if recovery.pending.get() && view.is_mapped() && !view.is_loading() {
            let now = Instant::now();
            let mut attempts = recovery.attempts.borrow_mut();
            attempts.retain(|at| now.duration_since(*at) < Duration::from_secs(300));
            if attempts.len() < 3 {
                attempts.push(now); recovery.pending.set(false);
                tracing::info!("reloading visible web page after failure");
                let target = recovery.target.borrow().clone();
                if html.is_some() && target.as_deref().is_none_or(|uri| uri == "about:blank") {
                    view.load_html(html.as_deref().unwrap(), None);
                } else if let Some(uri) = target {
                    super::load_webview_url(&view, &uri, &server, &key);
                } else {
                    view.reload();
                }
            }
        }
        glib::ControlFlow::Continue
    });
}

#[cfg(test)]
#[test]
#[ignore = "requires GTK with WebKit and the GStreamer RTSP plugin"]
fn linux_hostname_routing_regression() {
    use crate::core::hostname_policy::HostnamePolicy;
    use gstreamer::prelude::*;
    use std::{io::{Read, Write}, net::TcpListener, sync::mpsc};

    gtk4::init().unwrap();
    gstreamer::init().unwrap();
    let fixture = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = fixture.local_addr().unwrap().port();
    fixture.set_nonblocking(true).unwrap();
    let (hits, requests) = mpsc::channel();
    let listener = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut http = false;
        let mut rtsp = false;
        while Instant::now() < deadline && !(http && rtsp) {
            let Ok((mut stream, _)) = fixture.accept() else {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
            let mut buffer = [0; 4096];
            let Ok(count) = stream.read(&mut buffer) else { continue; };
            let request = String::from_utf8_lossy(&buffer[..count]);
            if request.starts_with("GET /mapped") && request.to_ascii_lowercase().contains("host: bf-web-fixture.invalid:") {
                http = true;
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\nConnection: close\r\n\r\nfixture");
            } else if request.starts_with("OPTIONS ") && request.contains("bf-rtsp-fixture.invalid") {
                rtsp = true;
            }
        }
        let _ = hits.send((http, rtsp));
    });

    let policy: HostnamePolicy = serde_json::from_value(serde_json::json!({
        "revision": "4".repeat(64),
        "rules": [
            {"hostname":"bf-web-fixture.invalid","kind":"ip","value":"127.0.0.1"},
            {"hostname":"bf-rtsp-fixture.invalid","kind":"alias","value":"localhost"}
        ]
    })).unwrap();
    crate::desktop_hostnames::apply(&policy, "https://coordinator.example", true).unwrap();

    let web = create(&WebPermissions::default(), &webkit6::NetworkSession::new_ephemeral());
    let window = gtk4::Window::builder().child(&web).build();
    window.present();
    web.load_uri(&format!("http://bf-web-fixture.invalid:{port}/mapped"));
    let source = gstreamer::ElementFactory::make("rtspsrc")
        .property("location", format!("rtsp://bf-rtsp-fixture.invalid:{port}/live"))
        .property_from_str("protocols", "tcp").build().unwrap();
    let pipeline = gstreamer::Pipeline::new();
    pipeline.add(&source).unwrap();
    pipeline.set_state(gstreamer::State::Playing).unwrap();

    let context = glib::MainContext::default();
    let deadline = Instant::now() + Duration::from_secs(12);
    let result = loop {
        if let Ok(result) = requests.try_recv() { break result; }
        assert!(Instant::now() < deadline);
        while context.pending() { context.iteration(false); }
        std::thread::sleep(Duration::from_millis(10));
    };
    pipeline.set_state(gstreamer::State::Null).unwrap();
    window.close();
    listener.join().unwrap();
    assert_eq!(result, (true, true));
}

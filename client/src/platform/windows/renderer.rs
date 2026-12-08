use windows_sys::Win32::UI::WindowsAndMessaging::{
    DI_NORMAL, DrawIconEx, IMAGE_ICON, LR_SHARED, LoadImageW,
    WM_COMMAND, WM_KEYDOWN, GetDlgItem, IsWindowVisible, SetWindowTextW, SetWindowPos,
    HWND_TOP, SWP_NOACTIVATE, WS_CHILD, WS_VISIBLE, WS_TABSTOP, SW_SHOW, SW_HIDE,
};
use windows_sys::Win32::Graphics::Gdi::{DT_END_ELLIPSIS, DT_NOPREFIX, DT_WORDBREAK};

use super::*;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    ICoreWebView2Profile, ICoreWebView2Profile2, ICoreWebView2_13,
};
use windows::core::Interface;
use windows_sys::Win32::System::SystemServices::APPCOMMAND_BROWSER_REFRESH;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_BROWSER_REFRESH, VK_CONTROL, VK_F5};
use windows_sys::Win32::UI::WindowsAndMessaging::{FAPPCOMMAND_MASK, PostMessageW, WM_APP, WM_APPCOMMAND};

const RESET_WEB_LAYOUT: u32 = WM_APP + 73;
const WEB_LAYOUT_RESET_FINISHED: u32 = WM_APP + 74;
const RETRY_RESET_TIMER: usize = 2;

thread_local! {
    static WEB_LAYOUT_RESETS: RefCell<HashMap<(HWND, String), bool>> = RefCell::new(HashMap::new());
    static RESET_CONTROLLERS: RefCell<HashMap<(HWND, String), Vec<WebView>>> = RefCell::new(HashMap::new());
    static FINISHED_RESETS: RefCell<Vec<((HWND, String), bool)>> = const { RefCell::new(Vec::new()) };
}

fn is_refresh_key(key: u32) -> bool {
    key == u32::from(VK_F5) || key == u32::from(VK_BROWSER_REFRESH)
        || (key == 0x52 && unsafe { GetKeyState(i32::from(VK_CONTROL)) } < 0)
}

pub(super) fn run_app() -> Result<(), String> {
    // The agent owns cleanup; do not reopen the browser profile during recovery.
    if state_dir().join("exit-demo").exists() { return Ok(()); }
    let Some(_instance) = acquire_app_instance()? else {
        info!("BetterFrame renderer is already running");
        return Ok(());
    };
    fs::create_dir_all(webview_data_dir())
        .map_err(|error| format!("create WebView2 data directory: {error}"))?;
    gstreamer::init().map_err(|error| format!("GStreamer initialization failed: {error}"))?;
    hostname_overrides::restore(&load_state().server_url)?;

    unsafe {
        let class_name = wide("BetterFrameWindowsKiosk");
        let hinstance = GetModuleHandleW(null());
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS,
            lpfnWndProc: Some(window_proc),
            hInstance: hinstance,
            hIcon: LoadIconW(hinstance, 1usize as *const u16),
            lpszClassName: class_name.as_ptr(),
            hbrBackground: CreateSolidBrush(rgb(0, 0, 0)) as HBRUSH,
            ..std::mem::zeroed()
        };
        if RegisterClassW(&wc) == 0 {
            return Err("RegisterClassW failed".to_string());
        }

        // A message-only controller keeps polling and updating with zero UI.
        // It is never shown, listed on the taskbar, or used as a display window.
        let controller = CreateWindowExW(0, class_name.as_ptr(), wide("BetterFrame controller").as_ptr(),
            0, 0, 0, 0, 0, HWND_MESSAGE, 0, hinstance, null_mut());
        if controller == 0 { return Err("CreateWindowExW controller failed".into()); }
        if SetTimer(controller, 1, 200, None) == 0 { return Err("SetTimer failed".into()); }
        reconcile_windows()?;

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}

fn display_wanted(bundle: Option<&KioskBundle>, policy: &WindowsPolicy, display: &DisplayReport) -> bool {
    display_allowed(policy, &display.name) && bundle.is_none_or(|bundle| {
        resolve_bundle_display(Some(bundle), &display.name, display.index).is_some()
    })
}

fn background_health_allowed(bundle: Option<&KioskBundle>, policy: &WindowsPolicy) -> bool {
    bundle.is_some_and(|bundle| bundle.normalized_displays().is_empty())
        || (policy.displays.mode == "selected" && policy.displays.selected_display_names.is_empty())
}

pub(super) fn reconcile_windows() -> Result<(), String> {
    let bundle = load_bundle();
    let policy = load_policy();
    let displays = query_native_displays();
    save_renderer_displays(&displays.iter().map(|d| d.report.clone()).collect::<Vec<_>>())?;
    let wanted: Vec<_> = displays.iter().filter(|d| display_wanted(bundle.as_ref(), &policy, &d.report)).collect();
    let registry = WINDOWS.get_or_init(|| Mutex::new(HashMap::new()));
    let obsolete: Vec<_> = registry.lock().unwrap().iter()
        .filter(|(_, window)| !wanted.iter().any(|d| d.report.name == window.display_name))
        .map(|(hwnd, _)| *hwnd).collect();
    for hwnd in obsolete { unsafe { DestroyWindow(hwnd); } }
    for display in wanted {
        let existing = registry.lock().unwrap().iter()
            .find(|(_, w)| w.display_name == display.report.name).map(|(hwnd, _)| *hwnd);
        let r = display.rect;
        let hwnd = if let Some(hwnd) = existing {
            hwnd
        } else {
            let hwnd = unsafe { CreateWindowExW(WS_EX_TOPMOST, wide("BetterFrameWindowsKiosk").as_ptr(),
                wide(&format!("BetterFrame - {}", display.report.name)).as_ptr(), WS_POPUP,
                r.left, r.top, (r.right-r.left).max(1), (r.bottom-r.top).max(1), 0, 0,
                GetModuleHandleW(null()), null_mut()) };
            if hwnd == 0 { return Err("CreateWindowExW display failed".into()); }
            registry.lock().unwrap().insert(hwnd, WindowState {
                display_id: resolve_bundle_display(bundle.as_ref(), &display.report.name, display.report.index)
                    .map(|d| d.id.clone()).unwrap_or_else(|| display.report.name.clone()),
                display_name: display.report.name.clone(), display_index: display.report.index, mouse_down: None,
            });
            unsafe { ShowWindow(hwnd, SW_SHOW); }
            hwnd
        };
        unsafe {
            SetWindowPos(hwnd, 0, r.left, r.top, (r.right-r.left).max(1), (r.bottom-r.top).max(1),
                SWP_NOACTIVATE | windows_sys::Win32::UI::WindowsAndMessaging::SWP_NOZORDER);
            InvalidateRect(hwnd, null(), 1);
        }
    }
    // An intentionally background-only renderer is healthy without a paint.
    // Reconciliation and native browser work must run before confirming it.
    if registry.lock().unwrap().is_empty() && background_health_allowed(bundle.as_ref(), &policy) {
        confirm_runtime_health();
    }
    Ok(())
}

pub(super) unsafe extern "system" fn window_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_TIMER if wparam == RETRY_RESET_TIMER => {
            unsafe { windows_sys::Win32::UI::WindowsAndMessaging::KillTimer(hwnd, RETRY_RESET_TIMER); }
            reset_layout_browser_data(hwnd);
            0
        }
        WM_TIMER => {
            thread_local! { static TICKS: std::cell::Cell<u8> = const { std::cell::Cell::new(0) }; }
            TICKS.with(|ticks| {
                let next = ticks.get().wrapping_add(1); ticks.set(next);
                if next % 5 == 0 {
                    if let Err(error) = hostname_overrides::refresh(&load_state().server_url) {
                        warn!("refresh hostname routes: {error}");
                    }
                    if let Err(error) = reconcile_windows() { warn!("reconcile windows: {error}"); }
                }
            });
            hostname_overrides::update_report();
            super::web_runtime::tick();
            0
        }
        WM_COMMAND if (wparam & 0xffff) == 1601 => {
            let state = load_state();
            if state.demo {
                if write_protected(&state_dir().join("exit-demo"), b"exit").is_ok() { PostQuitMessage(0); }
            } else if state.allow_demo && state.kiosk_key.is_none() {
                std::thread::spawn(move || {
                    let Ok(rt) = tokio::runtime::Runtime::new() else { return; };
                    rt.block_on(async {
                        let Some(code) = state.pairing_code.as_deref() else { return; };
                        let response = crate::network::client().post(format!("{}/api/pair/demo", state.server_url))
                            .json(&crate::core::protocol::claim_body(code, state.pairing_secret.as_deref())).send().await;
                        if !response.is_ok_and(|r| r.status().is_success()) {
                            // Preserve the pending session and control after a failed
                            // request; the server still enforces enrollment availability.
                            warn!("Demo enrollment failed; choose Demo to retry or continue normal pairing");
                        }
                    });
                });
            }
            0
        }
        RESET_WEB_LAYOUT => {
            reset_layout_browser_data(hwnd);
            0
        }
        WEB_LAYOUT_RESET_FINISHED => {
            finish_layout_browser_reset(hwnd);
            0
        }
        WM_APPCOMMAND if (u32::from(hiword(lparam as usize)) & !FAPPCOMMAND_MASK) == APPCOMMAND_BROWSER_REFRESH => {
            unsafe { PostMessageW(hwnd, RESET_WEB_LAYOUT, 0, 0); }
            1
        }
        WM_KEYDOWN if is_refresh_key(wparam as u32) => {
            if lparam & (1 << 30) == 0 {
                unsafe { PostMessageW(hwnd, RESET_WEB_LAYOUT, 0, 0); }
            }
            0
        }
        WM_KEYDOWN if wparam == 0x09 => {
            let control = GetDlgItem(hwnd, 1601);
            if control != 0 && IsWindowVisible(control) != 0 { windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus(control); }
            0
        }
        WM_PAINT => {
            paint_window(hwnd);
            0
        }
        WM_LBUTTONDOWN => {
            if let Some(windows) = WINDOWS.get() {
                if let Some(st) = windows.lock().unwrap().get_mut(&hwnd) {
                    st.mouse_down = Some(MouseDown { at: Instant::now() });
                }
            }
            0
        }
        WM_LBUTTONUP => {
            let x = loword(lparam as usize) as i16 as i32;
            let y = hiword(lparam as usize) as i16 as i32;
            let mut down = None;
            if let Some(windows) = WINDOWS.get() {
                if let Some(st) = windows.lock().unwrap().get_mut(&hwnd) {
                    down = st.mouse_down.take();
                }
            }
            // No mouse_down means this is the second BUTTONUP of a
            // double-click (DBLCLK already consumed it) â€” don't dispatch.
            if let (Some(display_id), Some(down)) = (resolved_display_id(hwnd), down) {
                let kind = if down.at.elapsed() >= Duration::from_millis(650) {
                    "hold"
                } else {
                    "click"
                };
                handle_pointer_event(&display_id, x, y, kind);
            }
            0
        }
        WM_LBUTTONDBLCLK => {
            let x = loword(lparam as usize) as i16 as i32;
            let y = hiword(lparam as usize) as i16 as i32;
            if let Some(display_id) = resolved_display_id(hwnd) {
                handle_pointer_event(&display_id, x, y, "double_click");
            }
            0
        }
        WM_DESTROY => {
            WEB_LAYOUT_RESETS.with(|resets| resets.borrow_mut().retain(|(owner, _), _| *owner != hwnd));
            RESET_CONTROLLERS.with(|views| views.borrow_mut().retain(|(owner, _), _| *owner != hwnd));
            FINISHED_RESETS.with(|finished| finished.borrow_mut().retain(|((owner, _), _)| *owner != hwnd));
            remove_camera_pipelines(hwnd);
            remove_webviews(hwnd);
            if let Some(windows) = WINDOWS.get() { windows.lock().unwrap().remove(&hwnd); }
            0
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

pub(super) fn paint_window(hwnd: HWND) {
    unsafe {
        let mut ps: PAINTSTRUCT = std::mem::zeroed();
        let hdc = BeginPaint(hwnd, &mut ps);
        let brush = CreateSolidBrush(rgb(0, 0, 0));
        FillRect(hdc, &ps.rcPaint, brush);
        DeleteObject(brush as _);

        SetBkMode(hdc, 1);
        SetTextColor(hdc, rgb(229, 231, 235));
        if let Some(display_id) = resolved_display_id(hwnd) {
            let mut client_rect = std::mem::zeroed();
            GetClientRect(hwnd, &mut client_rect);
            paint_layout(hwnd, hdc, client_rect, &display_id);
        } else {
            draw_centered(hdc, ps.rcPaint, "BetterFrame Windows Kiosk");
        }
        let state = load_state();
        let show_demo = state.demo || (state.allow_demo && state.kiosk_key.is_none());
        let mut control = GetDlgItem(hwnd, 1601);
        if control == 0 && show_demo {
            control = CreateWindowExW(0, wide("BUTTON").as_ptr(), wide("Demo").as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP, 12, 12, 140, 44, hwnd, 1601 as HMENU,
                GetModuleHandleW(null()), null_mut());
        }
        if control != 0 {
            SetWindowTextW(control, wide(if state.demo { "Exit demo" } else { "Demo" }).as_ptr());
            ShowWindow(control, if show_demo { SW_SHOW } else { SW_HIDE });
            if show_demo { SetWindowPos(control, HWND_TOP, 12, 12, 140, 44, SWP_NOACTIVATE); }
        }
        EndPaint(hwnd, &ps);
        confirm_runtime_health();
    }
}

pub(super) fn resolved_display_id(hwnd: HWND) -> Option<String> {
    let bundle = load_bundle();
    let windows = WINDOWS.get()?;
    let mut windows = windows.lock().ok()?;
    let window = windows.get_mut(&hwnd)?;
    if let Some(display) =
        resolve_bundle_display(bundle.as_ref(), &window.display_name, window.display_index)
    {
        window.display_id = display.id.clone();
    }
    Some(window.display_id.clone())
}

pub(super) fn paint_layout(hwnd: HWND, hdc: HDC, rect: RECT, display_id: &str) {
    let state = load_state();
    let bundle = load_bundle();
    let Some((_display, layout)) = active_layout_for_display(bundle.as_ref(), &state, display_id)
    else {
        remove_webviews(hwnd);
        remove_camera_pipelines(hwnd);
        let message = empty_layout_message(bundle.as_ref(), &state);
        draw_empty_state(hdc, rect, &message);
        return;
    };
    if layout.cells.is_empty() {
        remove_webviews(hwnd);
        remove_camera_pipelines(hwnd);
        draw_empty_state(hdc, rect, "This layout is empty. Add content to it in BetterFrame.");
        return;
    }

    let cols = layout.grid_cols.max(1) as i32;
    let rows = layout.grid_rows.max(1) as i32;
    let pen = unsafe { CreatePen(PS_SOLID, 1, rgb(75, 85, 99)) };
    let old_pen = unsafe { SelectObject(hdc, pen as _) };

    for cell in &layout.cells {
        let cell_rect = cell_rect(rect, cols, rows, cell);
        if matches!(cell.content_type.as_str(), "none" | "empty" | "placeholder") {
            draw_empty_state(hdc, cell_rect, "No content assigned");
            continue;
        }
        let brush = unsafe { CreateSolidBrush(color_for_content(&cell.content_type)) };
        unsafe {
            FillRect(hdc, &cell_rect, brush);
            DeleteObject(brush as _);
            MoveToEx(hdc, cell_rect.left, cell_rect.top, null_mut());
            LineTo(hdc, cell_rect.right, cell_rect.top);
            LineTo(hdc, cell_rect.right, cell_rect.bottom);
            LineTo(hdc, cell_rect.left, cell_rect.bottom);
            LineTo(hdc, cell_rect.left, cell_rect.top);
        }
        draw_cell_label(hdc, cell_rect, &cell_label(cell));
    }
    unsafe {
        SelectObject(hdc, old_pen);
        DeleteObject(pen as _);
    }
    sync_camera_pipelines(
        hwnd,
        rect,
        layout,
        bundle.as_ref().expect("active layout requires a bundle"),
        state.encrypt_key.as_deref(),
    );
    sync_webviews(
        hwnd,
        rect,
        layout,
        bundle.as_ref().unwrap(),
        &state,
    );
}

struct NativeWindowHandle(HWND);

impl HasWindowHandle for NativeWindowHandle {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let hwnd = NonZeroIsize::new(self.0).ok_or(HandleError::Unavailable)?;
        let raw = RawWindowHandle::Win32(Win32WindowHandle::new(hwnd));
        Ok(unsafe { WindowHandle::borrow_raw(raw) })
    }
}

struct WebCellSpec {
    overlay: bool,
    profile: String,
    key: String,
    bounds: WebRect,
    url: Option<String>,
    html: Option<String>,
    local_storage: Option<HashMap<String, String>>,
    cell: Option<BundleCell>,
    layout: String,
    display: String,
}

fn layout_browser_profile(
    bundle: &KioskBundle,
    server: &str,
    display: &str,
    layout: &str,
    view: &str,
    cell: Option<&BundleCell>,
) -> String {
    let kind = if cell.is_some() { "page" } else { "overlay" };
    crate::core::smart_url::browser_profile(
        &[server, &bundle.tenant_slug, &bundle.kiosk_id, display, layout],
        &[kind, view],
        cell,
    )
}

fn web_cell_key(hwnd: HWND, layout: &str, bundle: &str, view: &str, content: &str, server: &str) -> String {
    // Navigation policy and relative URLs capture the server at creation time.
    // Keep the window prefix used for cleanup, but recreate views after migration.
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    (layout, bundle, view, content, server).hash(&mut hash);
    format!("{hwnd}:{:016x}", hash.finish())
}

pub(super) fn sync_webviews(
    hwnd: HWND,
    canvas: RECT,
    layout: &BundleLayout,
    bundle: &KioskBundle,
    state: &ClientState,
) {
    let display = resolved_display_id(hwnd).unwrap_or_default();
    if WEB_LAYOUT_RESETS.with(|resets| resets.borrow().contains_key(&(hwnd, layout.id.clone()))) {
        let prefix = format!("{hwnd}:");
        WEBVIEWS.with(|views| {
            for (key, entry) in views.borrow_mut().iter_mut() {
                if key.starts_with(&prefix) { entry.show(false); }
            }
        });
        return;
    }
    let cols = layout.grid_cols.max(1) as i32;
    let rows = layout.grid_rows.max(1) as i32;
    let mut specs: Vec<WebCellSpec> = Vec::new();
    for (index, cell) in layout.cells.iter().enumerate() {
        let target = cell_rect(canvas, cols, rows, cell);
        let view_id = cell.view_id.clone().unwrap_or_else(|| index.to_string());
        if cell.content_type == "web" || cell.content_type == "html" {
            // Overlay/bundle changes must not reload an unrelated web page.
            let mut resolved = cell.clone();
            resolve_web_secrets(&mut resolved, state.encrypt_key.as_deref());
            let profile = layout_browser_profile(bundle, &state.server_url, &display, &layout.id, &view_id, Some(cell));
            let content = crate::core::smart_url::web_cell_key(&display, &layout.id, &resolved);
            specs.push(WebCellSpec {
                overlay: false,
                key: web_cell_key(hwnd, &layout.id, &content, &view_id, &cell.content_type, &profile),
                profile,
                bounds: web_rect(target),
                url: cell.web_url.as_deref().and_then(|url| resolve_web_url(url, &state.server_url)),
                html: cell.html_content.clone(),
                local_storage: cell.local_storage.clone(),
                cell: Some(resolved), layout: layout.id.clone(), display: display.clone(),
            });
        }
    }
    // Create overlays after all normal web cells so they compose on top.
    for (index, cell) in layout.cells.iter().enumerate() {
        if let Some(html) = &cell.overlay_html {
            let view_id = cell.view_id.clone().unwrap_or_else(|| index.to_string());
            let profile = layout_browser_profile(bundle, &state.server_url, &display, &layout.id, &view_id, None);
            specs.push(WebCellSpec {
                overlay: true,
                key: web_cell_key(hwnd, &layout.id, html, &view_id, "overlay", &profile),
                profile,
                bounds: web_rect(cell_rect(canvas, cols, rows, cell)),
                url: None, html: Some(html.clone()), local_storage: None,
                cell: None, layout: layout.id.clone(), display: display.clone(),
            });
        }
    }
    let wanted: HashSet<String> = specs.iter().map(|spec| spec.key.clone()).collect();

    for spec in specs {
        let exists = WEBVIEWS.with(|views| {
            let mut views = views.borrow_mut();
            if let Some(view) = views.get_mut(&spec.key) {
                view.resize(spec.bounds);
                view.show(true);
                if spec.overlay { raise_overlay(view); }
                true
            } else {
                false
            }
        });
        if exists {
            continue;
        }
        if WEB_CONTEXT.with(|context| context.try_borrow().is_err()) {
            continue;
        }
        let should_retry = WEBVIEW_FAILURES.with(|failures| {
            failures
                .borrow()
                .get(&spec.key)
                .is_none_or(|failed_at| failed_at.elapsed() >= Duration::from_secs(10))
        });
        if !should_retry {
            continue;
        }
        WEBVIEW_FAILURES.with(|failures| {
            failures
                .borrow_mut()
                .insert(spec.key.clone(), Instant::now());
        });
        match create_webview(hwnd, &spec, state) {
            Ok(view) => {
                WEBVIEW_FAILURES.with(|failures| {
                    failures.borrow_mut().remove(&spec.key);
                });
                WEBVIEWS.with(|views| {
                    views.borrow_mut().insert(spec.key, view);
                });
            }
            Err(error) => warn!("web cell failed: {error}"),
        }
    }

    let prefix = format!("{hwnd}:");
    let mut valid = HashSet::new();
    {
        if let Some(assigned) = bundle.displays.iter().find(|d| d.id == display) {
            for cached_layout in &assigned.layouts {
                for (index, cell) in cached_layout.cells.iter().enumerate() {
                    let view_id = cell.view_id.clone().unwrap_or_else(|| index.to_string());
                    if matches!(cell.content_type.as_str(), "web" | "html") {
                        let mut resolved = cell.clone();
                        resolve_web_secrets(&mut resolved, state.encrypt_key.as_deref());
                        let content = crate::core::smart_url::web_cell_key(&display, &cached_layout.id, &resolved);
                        let profile = layout_browser_profile(bundle, &state.server_url, &display, &cached_layout.id, &view_id, Some(cell));
                        valid.insert(web_cell_key(hwnd, &cached_layout.id, &content, &view_id, &cell.content_type, &profile));
                    }
                    if let Some(html) = &cell.overlay_html {
                        let profile = layout_browser_profile(bundle, &state.server_url, &display, &cached_layout.id, &view_id, None);
                        valid.insert(web_cell_key(hwnd, &cached_layout.id, html, &view_id, "overlay", &profile));
                    }
                }
            }
        }
    }
    WEBVIEWS.with(|views| {
        views.borrow_mut().retain(|key, entry| {
            if !key.starts_with(&prefix) { return true; }
            let active = wanted.contains(key);
            entry.show(active);
            active || valid.contains(key)
        });
    });
    WEBVIEW_FAILURES.with(|failures| {
        failures
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix) || wanted.contains(key));
    });
}

fn raise_overlay(view: &WebView) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOP, SWP_NOMOVE, SWP_NOSIZE, SWP_NOACTIVATE};
    // Disable input on this child so the parent retains camera click actions.
    let hwnd = view.hwnd().0 as isize;
    unsafe {
        windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow(hwnd, 0);
        SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

fn create_webview(hwnd: HWND, spec: &WebCellSpec, state: &ClientState) -> Result<super::web_runtime::Entry, String> {
    let script = initialization_script(spec.local_storage.as_ref());

    WEB_CONTEXT.with(|context| {
        let mut context = context
            .try_borrow_mut()
            .map_err(|_| "WebView2 initialization already in progress".to_string())?;
        let events: super::web_runtime::Events = Arc::new(Mutex::new(Vec::new()));
        let page_events = events.clone();
        let navigation_events = events.clone();
        let trusted_origin = spec.url.as_deref().filter(|url| same_origin(url, &state.server_url))
            .filter(|_| state.kiosk_key.is_some()).map(|_| state.server_url.clone());
        let mut builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_navigation_handler(move |next| {
                let allowed = trusted_origin.as_deref().is_none_or(|origin| same_origin(&next, origin));
                if allowed { navigation_events.lock().unwrap().push(super::web_runtime::Event::Navigating(next)); }
                allowed
            })
            .with_on_page_load_handler(move |event, _| {
                // Wry's Started is ContentLoading, later than navigation.
                // The NavigationStarting handler above owns invalidation.
                if matches!(event, wry::PageLoadEvent::Finished) {
                    page_events.lock().unwrap().push(super::web_runtime::Event::Loaded);
                }
            })
            .with_bounds(spec.bounds)
            .with_transparent(spec.overlay)
            .with_initialization_script(script)
            .with_devtools(false);
        let routing = hostname_overrides::profile(&spec.profile)?;
        builder = builder.with_profile_name(spec.profile.clone());
        if let Some(routing) = routing.as_ref() {
            builder = builder.with_browser_extensions_enabled(true).with_extensions_path(routing.path.clone());
        }
        let headers = if let (Some(url), Some(key)) = (&spec.url, &state.kiosk_key) {
            if same_origin(url, &state.server_url) {
                let mut headers = wry::http::HeaderMap::new();
                headers.insert(
                    wry::http::header::AUTHORIZATION,
                    wry::http::HeaderValue::from_str(&format!("Bearer {key}")).map_err(|error| error.to_string())?,
                );
                Some(headers)
            } else {
                None
            }
        } else {
            None
        };
        let view = builder
            .build_as_child(&NativeWindowHandle(hwnd))
            .map_err(|error| error.to_string())?;
        // Wry can use the default profile if the controller does not support
        // named profiles. Check before sending credentials or loading content.
        verify_browser_profile(&view, &spec.profile)?;
        watch_browser_refresh_key(hwnd, &view)?;
        if spec.overlay { raise_overlay(&view); }
        let mut entry = super::web_runtime::Entry::new(view, events, spec.cell.as_ref(), &spec.layout, &spec.display, state, spec.bounds);
        if let Some(routing) = routing {
            entry.defer_hostname_load(routing, spec.url.clone(), spec.html.clone(), headers);
        } else {
            let navigation = match (&spec.url, headers, &spec.html) {
                (Some(url), Some(headers), _) => entry.load_url_with_headers(url, headers),
                (Some(url), None, _) => entry.load_url(url),
                (None, _, Some(html)) => entry.load_html(html),
                _ => return Err("web cell has no URL or HTML".into()),
            };
            navigation.map_err(|error| error.to_string())?;
        }
        Ok(entry)
    })
}

fn resolve_web_secrets(cell: &mut BundleCell, key: Option<&str>) {
    let auth_steps = cell.smart_url.iter_mut().flat_map(|config| &mut config.steps);
    let action_steps = cell.web_actions.iter_mut().flat_map(|config| config.on_load.iter_mut().chain(config.groups.values_mut().flatten()));
    for step in auth_steps.chain(action_steps) {
        if step.value.is_none() {
            step.value = step.value_encrypted.as_deref().and_then(|value| key.and_then(|key| decrypt_camera_password(value, key)));
        }
        step.value_encrypted = None;
    }
}

pub(super) fn initialization_script(local_storage: Option<&HashMap<String, String>>) -> String {
    let mut script = "window.__betterframe_document_id=Date.now().toString(36)+Math.random().toString(36).slice(2);try{document.documentElement.style.cursor='none';}catch(_e){}".to_string();
    if let Some(values) = local_storage {
        for (key, value) in values {
            script.push_str(&format!(
                "try{{localStorage.setItem({},{});}}catch(_e){{}}",
                serde_json::to_string(key).unwrap(),
                serde_json::to_string(value).unwrap(),
            ));
        }
    }
    script
}

fn browser_profile(view: &WebView) -> Result<ICoreWebView2Profile, String> {
    unsafe { view.webview().cast::<ICoreWebView2_13>().and_then(|view| view.Profile()) }
        .map_err(|error| error.to_string())
}

fn browser_profile_name(profile: &ICoreWebView2Profile) -> Result<String, String> {
    let mut name = windows::core::PWSTR::null();
    unsafe { profile.ProfileName(&mut name) }.map_err(|error| error.to_string())?;
    Ok(webview2_com::take_pwstr(name))
}

fn verify_browser_profile(view: &WebView, expected: &str) -> Result<(), String> {
    match browser_profile(view).and_then(|profile| browser_profile_name(&profile)) {
        Ok(actual) if actual == expected => Ok(()),
        _ => Err("WebView2 could not select an isolated browser profile; update WebView2".into()),
    }
}

fn watch_browser_refresh_key(hwnd: HWND, view: &WebView) -> Result<(), String> {
    let handler = webview2_com::AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut key = 0;
        let mut kind = Default::default();
        let mut state = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
        unsafe {
            args.VirtualKey(&mut key)?;
            if is_refresh_key(key) {
                args.SetHandled(true)?;
                args.KeyEventKind(&mut kind)?;
                args.PhysicalKeyStatus(&mut state)?;
                if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && !state.WasKeyDown.as_bool() {
                    PostMessageW(hwnd, RESET_WEB_LAYOUT, 0, 0);
                }
            }
        }
        Ok(())
    }));
    let mut token = 0;
    unsafe { view.controller().add_AcceleratorKeyPressed(&handler, &mut token) }
        .map_err(|error| error.to_string())
}

fn reset_browser_controller(hwnd: HWND, name: &str) -> Result<WebView, String> {
    WEB_CONTEXT.with(|context| {
        let mut context = context.try_borrow_mut().map_err(|_| "WebView2 is busy starting".to_string())?;
        let view = WebViewBuilder::new_with_web_context(&mut context)
            .with_profile_name(name)
            .with_browser_extensions_enabled(crate::desktop_hostnames::proxy_address().is_some())
            .with_visible(false)
            .build_as_child(&NativeWindowHandle(hwnd))
            .map_err(|error| error.to_string())?;
        verify_browser_profile(&view, name)?;
        Ok(view)
    })
}

fn reset_layout_browser_data(hwnd: HWND) {
    if WEB_CONTEXT.with(|context| context.try_borrow().is_err()) {
        unsafe { SetTimer(hwnd, RETRY_RESET_TIMER, 100, None); }
        return;
    }
    let Some(display) = resolved_display_id(hwnd) else { return };
    let Some(bundle) = load_bundle() else { return };
    let state = load_state();
    let Some((_, layout)) = active_layout_for_display(Some(&bundle), &state, &display) else { return };
    let profile_names: HashSet<_> = layout.cells.iter().enumerate().flat_map(|(index, cell)| {
        let view = cell.view_id.clone().unwrap_or_else(|| index.to_string());
        let profile = |cell| layout_browser_profile(&bundle, &state.server_url, &display, &layout.id, &view, cell);
        let page = matches!(cell.content_type.as_str(), "web" | "html").then(|| profile(Some(cell)));
        let overlay = cell.overlay_html.as_ref().map(|_| profile(None));
        page.into_iter().chain(overlay)
    }).collect();
    if profile_names.is_empty() { return; }
    let scope = (hwnd, layout.id.clone());
    if WEB_LAYOUT_RESETS.with(|resets| resets.borrow_mut().insert(scope.clone(), false)) == Some(false) {
        return;
    }
    let prefix = format!("{hwnd}:");
    WEBVIEWS.with(|views| {
        views.borrow_mut().retain(|key, entry| !key.starts_with(&prefix) || entry.layout != layout.id);
    });
    RESET_CONTROLLERS.with(|holders| holders.borrow_mut().insert(scope.clone(), Vec::new()));
    unsafe { InvalidateRect(hwnd, null(), 1); }
    let remaining = std::rc::Rc::new(std::cell::Cell::new(profile_names.len()));
    let failure = std::rc::Rc::new(std::cell::Cell::new(false));
    for name in profile_names {
        let scope = scope.clone();
        let finished_scope = scope.clone();
        let remaining = remaining.clone();
        let failure = failure.clone();
        let complete = move |success: bool| {
            if !success { failure.set(true); }
            remaining.set(remaining.get() - 1);
            if remaining.get() == 0 && WEB_LAYOUT_RESETS.with(|resets| resets.borrow().contains_key(&finished_scope)) {
                FINISHED_RESETS.with(|finished| finished.borrow_mut().push((finished_scope.clone(), !failure.get())));
                unsafe { PostMessageW(hwnd, WEB_LAYOUT_RESET_FINISHED, 0, 0); }
            }
        };
        let completion = complete.clone();
        let started = reset_browser_controller(hwnd, &name).and_then(|view| {
            let profile = browser_profile(&view)?
                .cast::<ICoreWebView2Profile2>().map_err(|error| error.to_string())?;
            // WebView2 needs a live controller in this profile until clearing
            // finishes. A blank controller keeps the browser alive without
            // allowing the old page to repopulate the data being cleared.
            RESET_CONTROLLERS.with(|holders| {
                holders.borrow_mut().get_mut(&scope)
                    .ok_or("Display closed while clearing its browser data")?.push(view);
                Ok::<_, &str>(())
            })?;
            let handler = webview2_com::ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
                if let Err(error) = &result { warn!("Windows browser data clear failed: {error}"); }
                completion(result.is_ok());
                Ok(())
            }));
            unsafe { profile.ClearBrowsingDataAll(&handler) }.map_err(|error| error.to_string())
        });
        if let Err(error) = started {
            warn!("Windows browser data clear could not start: {error}");
            complete(false);
        }
    }
}

fn finish_layout_browser_reset(hwnd: HWND) {
    let (matches, other): (Vec<_>, Vec<_>) = FINISHED_RESETS.with(|finished| {
        std::mem::take(&mut *finished.borrow_mut()).into_iter()
            .partition(|((owner, _), _)| *owner == hwnd)
    });
    FINISHED_RESETS.with(|finished| *finished.borrow_mut() = other);
    for (scope, success) in matches {
        let controllers = RESET_CONTROLLERS.with(|holders| holders.borrow_mut().remove(&scope));
        drop(controllers);
        WEB_LAYOUT_RESETS.with(|resets| {
            if success { resets.borrow_mut().remove(&scope); }
            else { resets.borrow_mut().insert(scope, true); }
        });
    }
    unsafe { InvalidateRect(hwnd, null(), 1); }
}

pub(super) fn web_rect(rect: RECT) -> WebRect {
    WebRect {
        position: PhysicalPosition::new(rect.left, rect.top).into(),
        size: PhysicalSize::new(
            (rect.right - rect.left).max(1) as u32,
            (rect.bottom - rect.top).max(1) as u32,
        )
        .into(),
    }
}

pub(super) fn remove_webviews(hwnd: HWND) {
    let prefix = format!("{hwnd}:");
    WEBVIEWS.with(|views| {
        views
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix))
    });
    WEBVIEW_FAILURES.with(|failures| {
        failures
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix))
    });
}

pub(super) fn query_displays() -> Vec<DisplayReport> {
    load_renderer_displays().unwrap_or_else(|| {
        query_native_displays()
            .into_iter()
            .map(|display| display.report)
            .collect()
    })
}

pub(super) fn resolve_bundle_display<'a>(
    bundle: Option<&'a KioskBundle>,
    native_name: &str,
    native_index: usize,
) -> Option<&'a BundleDisplay> {
    crate::core::layout::resolve_display(bundle?, native_name, native_index)
}

fn empty_layout_message(bundle: Option<&KioskBundle>, state: &ClientState) -> String {
    if bundle.is_some() {
        crate::core::layout::NO_LAYOUTS_ASSIGNED_MESSAGE.to_string()
    } else {
        state.pairing_code.as_deref()
            .map(|code| format!("BetterFrame pairing code: {code}"))
            .unwrap_or_else(|| "BetterFrame Windows Kiosk - waiting for bundle".to_string())
    }
}

pub(super) fn active_layout_for_display<'a>(
    bundle: Option<&'a KioskBundle>,
    state: &ClientState,
    display_id: &str,
) -> Option<(&'a BundleDisplay, &'a BundleLayout)> {
    let bundle = bundle?;
    let display = bundle
        .displays
        .iter()
        .find(|d| d.id == display_id)?;
    let layout = crate::core::layout::active_layout(display, &state.active_layouts)?;
    Some((display, layout))
}

pub(super) fn cell_rect(canvas: RECT, cols: i32, rows: i32, cell: &BundleCell) -> RECT {
    let width = (canvas.right - canvas.left).max(1);
    let height = (canvas.bottom - canvas.top).max(1);
    RECT {
        left: canvas.left + width * cell.col as i32 / cols,
        top: canvas.top + height * cell.row as i32 / rows,
        right: canvas.left + width * (cell.col + cell.col_span) as i32 / cols,
        bottom: canvas.top + height * (cell.row + cell.row_span) as i32 / rows,
    }
}

pub(super) fn cell_at_point<'a>(
    layout: &'a BundleLayout,
    canvas: RECT,
    x: i32,
    y: i32,
) -> Option<&'a BundleCell> {
    let cols = layout.grid_cols.max(1) as i32;
    let rows = layout.grid_rows.max(1) as i32;
    layout.cells.iter().find(|cell| {
        let r = cell_rect(canvas, cols, rows, cell);
        x >= r.left && x < r.right && y >= r.top && y < r.bottom
    })
}

pub(super) fn color_for_content(kind: &str) -> COLORREF {
    match kind {
        "camera" => rgb(21, 94, 117),
        "web" => rgb(30, 64, 175),
        "html" => rgb(146, 64, 14),
        "ablesign" => rgb(88, 28, 135),
        _ => rgb(0, 0, 0),
    }
}

pub(super) fn cell_label(cell: &BundleCell) -> String {
    if let Some(entity_id) = &cell.entity_id {
        return format!("{} {}", cell.content_type, entity_id);
    }
    if let Some(camera_id) = &cell.camera_id {
        return format!("camera {camera_id}");
    }
    if let Some(url) = &cell.web_url {
        return format!("web {url}");
    }
    cell.content_type.clone()
}

fn draw_empty_state(hdc: HDC, rect: RECT, message: &str) {
    let width = (rect.right - rect.left).max(1);
    let height = (rect.bottom - rect.top).max(1);
    let size = (width / 2).min(height / 3).clamp(1, 128);
    let x = rect.left + (width - size) / 2;
    let y = rect.top + (height - size - 76).max(0) / 2;
    unsafe {
        let brush = CreateSolidBrush(rgb(0, 0, 0));
        FillRect(hdc, &rect, brush);
        DeleteObject(brush as _);
        // Resource 1 is the embedded BetterFrame logo used by the application.
        // LR_SHARED keeps the icon owned by Windows across repeated paints.
        let icon = LoadImageW(GetModuleHandleW(null()), 1usize as *const u16,
            IMAGE_ICON, size, size, LR_SHARED);
        if icon != 0 {
            DrawIconEx(hdc, x, y, icon, size, size, 0, 0, DI_NORMAL);
        }
        SetBkMode(hdc, 1);
        SetTextColor(hdc, rgb(229, 231, 235));
        let mut text_rect = RECT {
            left: rect.left + 12, top: y + size + 20,
            right: rect.right - 12, bottom: rect.bottom - 12,
        };
        DrawTextW(hdc, wide(message).as_ptr(), -1, &mut text_rect, DT_CENTER | DT_TOP | DT_WORDBREAK);
    }
}

pub(super) fn draw_centered(hdc: HDC, rect: RECT, text: &str) {
    let text_w = wide(text);
    let mut rect = rect;
    unsafe {
        DrawTextW(
            hdc,
            text_w.as_ptr(),
            -1,
            &mut rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );
    }
}

pub(super) fn draw_cell_label(hdc: HDC, rect: RECT, text: &str) {
    let text_w = wide(text);
    let mut text_rect = RECT {
        left: rect.left + 10,
        top: rect.top + 10,
        right: rect.right - 10,
        bottom: rect.bottom - 10,
    };
    unsafe {
        SetTextColor(hdc, rgb(243, 244, 246));
        DrawTextW(
            hdc,
            text_w.as_ptr(),
            -1,
            &mut text_rect,
            DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
    }
}

pub(super) fn handle_pointer_event(display_id: &str, x: i32, y: i32, kind: &str) {
    let state = load_state();
    let Some(bundle) = load_bundle() else { return };
    let Some((display, layout)) = active_layout_for_display(Some(&bundle), &state, display_id)
    else {
        return;
    };
    let width = WINDOWS
        .get()
        .and_then(|windows| windows.lock().ok())
        .and_then(|windows| {
            windows
                .iter()
                .find(|(_, value)| value.display_id == display_id)
                .map(|(hwnd, _)| *hwnd)
        })
        .map(|hwnd| {
            let mut rect = unsafe { std::mem::zeroed() };
            unsafe { GetClientRect(hwnd, &mut rect) };
            rect
        })
        .unwrap_or(RECT {
            left: 0,
            top: 0,
            right: 1,
            bottom: 1,
        });
    let Some(cell) = cell_at_point(layout, width, x, y) else {
        return;
    };
    if let Some((action, params)) = configured_cell_action(cell, kind) {
        if action == "layout.switch" {
            if let Some(layout_id) = params.get("layout_id").map(flexible_id_ref) {
                let next = match update_state(|latest| {
                    latest.active_layouts.insert(display.id.clone(), layout_id.clone());
                    Ok(())
                }) {
                    Ok(saved) => saved,
                    Err(error) => { warn!("save layout selection: {error}"); return; }
                };
                if let Some(key) = next.kiosk_key.clone() {
                    let server = next.server_url.clone();
                    let did = display.id.clone();
                    std::thread::spawn(move || {
                        let rt = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build();
                        if let Ok(rt) = rt {
                            rt.block_on(report_layout_change(
                                &server,
                                Some(&key),
                                &did,
                                &layout_id,
                            ));
                        }
                    });
                }
                return;
            }
        }
    }
    report_interaction_event(&state, display, layout, cell, kind);
}

pub(super) fn report_interaction_event(
    state: &ClientState,
    display: &BundleDisplay,
    layout: &BundleLayout,
    cell: &BundleCell,
    kind: &str,
) {
    let Some(key) = state.kiosk_key.clone() else {
        return;
    };
    let server = state.server_url.clone();
    let payload = serde_json::json!({
        "topic": format!("interaction.cell.{kind}"),
        "source_type": "interaction",
        "payload": {
            "display_id": display.id,
            "layout_id": layout.id,
            "cell_id": cell.view_id,
            "entity_id": cell.entity_id,
            "camera_id": cell.camera_id,
            "kind": kind,
        }
    });
    std::thread::spawn(move || {
        let _ = crate::network::blocking_client()
            .post(format!("{server}/api/kiosk/event"))
            .bearer_auth(key)
            .json(&payload)
            .timeout(Duration::from_secs(5))
            .send();
    });
}

pub(super) fn sync_camera_pipelines(
    hwnd: HWND,
    canvas: RECT,
    layout: &BundleLayout,
    bundle: &KioskBundle,
    encrypt_key: Option<&str>,
) {
    let registry = CAMERA_PIPELINES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pipelines = registry.lock().unwrap();
    let prefix = format!("{hwnd}:");
    let mut wanted = std::collections::HashSet::new();
    for (index, cell) in layout.cells.iter().enumerate() {
        if cell.content_type != "camera" {
            continue;
        }
        let Some(camera_id) = cell.camera_id.as_deref() else {
            continue;
        };
        let Some(camera) = bundle.cameras.iter().find(|camera| camera.id == camera_id) else {
            continue;
        };
        let view_key = cell.view_id.clone().unwrap_or_else(|| index.to_string());
        let key = format!("{prefix}{}:{view_key}:{}", layout.id, bundle.version);
        wanted.insert(key.clone());
        let target = cell_rect(
            canvas,
            layout.grid_cols.max(1) as i32,
            layout.grid_rows.max(1) as i32,
            cell,
        );
        if let Some(existing) = pipelines.get(&key) {
            let _ = existing.overlay.set_render_rectangle(
                target.left,
                target.top,
                (target.right - target.left).max(1),
                (target.bottom - target.top).max(1),
            );
            continue;
        }

        let area = (cell.col_span * cell.row_span) as f32
            / (layout.grid_cols.max(1) * layout.grid_rows.max(1)) as f32;
        let Some((rtsp_uri, _)) = camera.pick_stream(cell.stream_selector.as_deref(), area) else {
            continue;
        };
        let password = camera
            .playback_password_encrypted
            .as_deref()
            .and_then(|ciphertext| {
                encrypt_key.and_then(|key| decrypt_camera_password(ciphertext, key))
            });
        match create_windows_camera_pipeline(
            hwnd,
            &rtsp_uri,
            camera.playback_username.as_deref(),
            password.as_deref(),
            target,
        ) {
            Ok(pipeline) => {
                pipelines.insert(key, pipeline);
            }
            Err(error) => warn!("camera {} playback failed: {error}", camera.name),
        }
    }

    pipelines.retain(|key, pipeline| {
        let keep = !key.starts_with(&prefix) || wanted.contains(key);
        if !keep {
            let _ = pipeline.pipeline.set_state(gstreamer::State::Null);
        }
        keep
    });
}

pub(super) fn create_windows_camera_pipeline(
    hwnd: HWND,
    uri: &str,
    username: Option<&str>,
    password: Option<&str>,
    target: RECT,
) -> Result<CameraPipeline, String> {
    let pipeline = gstreamer::Pipeline::new();
    let mut source_builder = gstreamer::ElementFactory::make("rtspsrc")
        .property("location", uri)
        .property("latency", 300u32)
        .property_from_str("protocols", "tcp");
    if let Some(username) = username.filter(|value| !value.is_empty()) {
        source_builder = source_builder.property("user-id", username);
    }
    if let Some(password) = password.filter(|value| !value.is_empty()) {
        source_builder = source_builder.property("user-pw", password);
    }
    let source = source_builder.build().map_err(|error| error.to_string())?;
    let decode = gstreamer::ElementFactory::make("decodebin")
        .build()
        .map_err(|error| error.to_string())?;
    let sink = gstreamer::ElementFactory::make("d3d11videosink")
        .property("sync", false)
        .build()
        .map_err(|_| {
            "d3d11videosink is unavailable; install the GStreamer MSVC runtime".to_string()
        })?;
    pipeline
        .add_many([&source, &decode, &sink])
        .map_err(|error| error.to_string())?;

    let decode_weak = decode.downgrade();
    source.connect_pad_added(move |_, pad| {
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        if !caps.to_string().contains("media=(string)video") {
            return;
        }
        let Some(decode) = decode_weak.upgrade() else {
            return;
        };
        if let Some(target) = decode.static_pad("sink") {
            if !target.is_linked() {
                let _ = pad.link(&target);
            }
        }
    });
    let sink_weak = sink.downgrade();
    decode.connect_pad_added(move |_, pad| {
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        if !caps
            .structure(0)
            .map(|value| value.name().starts_with("video/"))
            .unwrap_or(false)
        {
            return;
        }
        let Some(sink) = sink_weak.upgrade() else {
            return;
        };
        if let Some(target) = sink.static_pad("sink") {
            if !target.is_linked() {
                let _ = pad.link(&target);
            }
        }
    });

    let overlay = sink
        .dynamic_cast::<gstreamer_video::VideoOverlay>()
        .map_err(|_| "D3D11 sink does not support video overlay".to_string())?;
    unsafe { overlay.set_window_handle(hwnd as usize) };
    overlay
        .set_render_rectangle(
            target.left,
            target.top,
            (target.right - target.left).max(1),
            (target.bottom - target.top).max(1),
        )
        .map_err(|error| error.to_string())?;
    pipeline
        .set_state(gstreamer::State::Playing)
        .map_err(|error| format!("start pipeline: {error:?}"))?;
    Ok(CameraPipeline { pipeline, overlay })
}

pub(super) fn remove_camera_pipelines(hwnd: HWND) {
    let Some(registry) = CAMERA_PIPELINES.get() else {
        return;
    };
    let prefix = format!("{hwnd}:");
    registry.lock().unwrap().retain(|key, pipeline| {
        if !key.starts_with(&prefix) {
            return true;
        }
        let _ = pipeline.pipeline.set_state(gstreamer::State::Null);
        false
    });
}

pub(super) fn decrypt_camera_password(ciphertext: &str, key: &str) -> Option<String> {
    use aes_gcm::{
        Aes256Gcm, Key, Nonce,
        aead::{Aead, KeyInit},
    };
    use base64::Engine;
    let parts: Vec<_> = ciphertext.split('.').collect();
    if parts.len() != 4 || parts[0] != "v1" {
        return None;
    }
    let codec = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let iv = codec.decode(parts[1]).ok()?;
    let tag = codec.decode(parts[2]).ok()?;
    let mut encrypted = codec.decode(parts[3]).ok()?;
    let key = codec.decode(key).ok()?;
    if iv.len() != 12 || tag.len() != 16 || key.len() != 32 {
        return None;
    }
    encrypted.extend_from_slice(&tag);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    String::from_utf8(
        cipher
            .decrypt(Nonce::from_slice(&iv), encrypted.as_ref())
            .ok()?,
    )
    .ok()
}

pub(super) fn query_native_displays() -> Vec<NativeDisplay> {
    let mut displays = Vec::<NativeDisplay>::new();
    for device_number in 0.. {
        let mut device: DISPLAY_DEVICEW = unsafe { std::mem::zeroed() };
        device.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
        if unsafe { EnumDisplayDevicesW(null(), device_number, &mut device, 0) } == 0 {
            break;
        }
        if device.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP == 0
            || device.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER != 0
        {
            continue;
        }
        let mut mode: DEVMODEW = unsafe { std::mem::zeroed() };
        mode.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
        if unsafe {
            EnumDisplaySettingsExW(
                device.DeviceName.as_ptr(),
                ENUM_CURRENT_SETTINGS,
                &mut mode,
                0,
            )
        } == 0
        {
            continue;
        }
        let position = unsafe { mode.Anonymous1.Anonymous2.dmPosition };
        displays.push(NativeDisplay {
            report: DisplayReport {
                index: 0,
                name: wide_to_string(&device.DeviceName),
                width_px: mode.dmPelsWidth,
                height_px: mode.dmPelsHeight,
                power_state: "awake".to_string(),
            },
            rect: RECT {
                left: position.x,
                top: position.y,
                right: position.x + mode.dmPelsWidth as i32,
                bottom: position.y + mode.dmPelsHeight as i32,
            },
        });
    }
    if displays.is_empty() {
        displays.push(primary_native_display());
    }
    displays.sort_by(|left, right| left.report.name.cmp(&right.report.name));
    for (index, display) in displays.iter_mut().enumerate() {
        display.report.index = index;
    }
    displays
}

pub(super) fn primary_native_display() -> NativeDisplay {
    let width = unsafe { GetSystemMetrics(SM_CXSCREEN).max(1) };
    let height = unsafe { GetSystemMetrics(SM_CYSCREEN).max(1) };
    NativeDisplay {
        report: DisplayReport {
            index: 0,
            name: "Primary".to_string(),
            width_px: width as u32,
            height_px: height as u32,
            power_state: "awake".to_string(),
        },
        rect: RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        },
    }
}

pub(super) fn display_allowed(policy: &WindowsPolicy, display_name: &str) -> bool {
    if policy.displays.mode != "selected" {
        return true;
    }
    policy
        .displays
        .selected_display_names
        .iter()
        .any(|name| name.eq_ignore_ascii_case(display_name))
}

#[cfg(test)]
mod origin_cache_tests {
    use super::*;

    #[test]
    fn empty_state_paints_embedded_logo_on_black() {
        use windows_sys::Win32::Graphics::Gdi::{
            BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC,
            CreateDIBSection, DIB_RGB_COLORS, DeleteDC, GdiFlush,
        };
        unsafe {
            let dc = CreateCompatibleDC(0);
            assert_ne!(dc, 0);
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = 800;
            info.bmiHeader.biHeight = -480;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, 0, 0);
            assert_ne!(bitmap, 0);
            let previous = SelectObject(dc, bitmap as _);
            draw_empty_state(dc, RECT { left: 0, top: 0, right: 800, bottom: 480 },
                crate::core::layout::NO_LAYOUTS_ASSIGNED_MESSAGE);
            GdiFlush();
            let pixels = std::slice::from_raw_parts(bits as *const u8, 800 * 480 * 4);
            let background = [0usize, 799, 479 * 800, 480 * 800 - 1]
                .iter().all(|pixel| pixels[pixel * 4..pixel * 4 + 3] == [0, 0, 0]);
            // The icon occupies this region above the instruction. Checking
            // actual pixels catches missing linked resources as well as text-only UI.
            let has_logo = (138..266).any(|y| (336..464).any(|x| {
                pixels[(y * 800 + x) * 4..(y * 800 + x) * 4 + 3] != [0, 0, 0]
            }));
            SelectObject(dc, previous);
            DeleteObject(bitmap as _);
            DeleteDC(dc);
            assert!(background, "unassigned displays must be black");
            assert!(has_logo, "embedded BetterFrame logo must render");
        }
    }

    #[test]
    fn empty_assignments_are_configuration_not_pending_downloads() {
        let mut bundle: KioskBundle = serde_json::from_value(serde_json::json!({
            "kiosk_id":"kiosk", "kiosk_name":"Lobby", "version":"1", "cameras":[],
            "displays":[{"id":"display", "name":"Main", "width_px":1920, "height_px":1080,
                "idle_timeout_seconds":0, "sleep_timeout_seconds":0, "default_layout_id":"removed", "layouts":[]}]
        })).unwrap();
        let mut state = ClientState::default();
        state.active_layouts.insert("display".into(), "removed".into());
        assert!(active_layout_for_display(Some(&bundle), &state, "display").is_none());
        assert_eq!(empty_layout_message(Some(&bundle), &state), crate::core::layout::NO_LAYOUTS_ASSIGNED_MESSAGE);
        bundle.displays.clear();
        assert!(active_layout_for_display(Some(&bundle), &state, "display").is_none());
        assert_eq!(empty_layout_message(Some(&bundle), &state), crate::core::layout::NO_LAYOUTS_ASSIGNED_MESSAGE);
        assert!(empty_layout_message(None, &state).contains("waiting for bundle"));
        state.pairing_code = Some("ABC123".into());
        assert_eq!(empty_layout_message(None, &state), "BetterFrame pairing code: ABC123");
    }

    #[test]
    fn disabled_first_display_does_not_steal_the_remaining_window() {
        let bundle: KioskBundle = serde_json::from_value(serde_json::json!({
            "kiosk_id":"desktop", "kiosk_name":"Desktop", "version":"1", "cameras":[],
            "displays":[{"id":"second", "physical_index":1, "name":"Renamed monitor",
                "width_px":1920,"height_px":1080,"idle_timeout_seconds":0,"sleep_timeout_seconds":0,"layouts":[]}]
        })).unwrap();
        let mut report = DisplayReport {index:0,name:"DISPLAY1".into(),width_px:1920,height_px:1080,power_state:"awake".into()};
        assert!(!display_wanted(Some(&bundle), &WindowsPolicy::default(), &report));
        assert!(!background_health_allowed(Some(&bundle), &WindowsPolicy::default()), "a missing assigned display cannot confirm update health");
        let mut empty = bundle.clone(); empty.displays.clear();
        assert!(background_health_allowed(Some(&empty), &WindowsPolicy::default()));
        let mut excluded = WindowsPolicy::default(); excluded.displays.mode = "selected".into();
        assert!(background_health_allowed(Some(&bundle), &excluded));
        excluded.displays.selected_display_names.push("Disconnected monitor".into());
        assert!(!background_health_allowed(Some(&bundle), &excluded));
        report.index = 1; report.name = "DISPLAY2".into();
        assert!(display_wanted(Some(&bundle), &WindowsPolicy::default(), &report));
        let mut policy = WindowsPolicy::default(); policy.displays.mode = "selected".into();
        assert!(!display_wanted(Some(&bundle), &policy, &report));
    }

    #[test]
    fn migration_invalidates_existing_web_and_html_views_without_a_bundle_change() {
        for content in ["web", "html"] {
            let old = web_cell_key(7, "layout", "cached-v1", "view", content, "https://frame.betterportal.net");
            let new = web_cell_key(7, "layout", "cached-v1", "view", content, "https://frame-eu.betterportal.net");
            let other_window = web_cell_key(8, "layout", "cached-v1", "view", content, "https://frame.betterportal.net");
            let wanted = HashSet::from([new.clone()]);
            let mut cached = HashSet::from([old.clone(), other_window.clone()]);
            assert!(!cached.contains(&new), "regional view must be created even with the same bundle version");
            cached.insert(new.clone());
            cached.retain(|key| !key.starts_with("7:") || wanted.contains(key));
            assert_eq!(cached, HashSet::from([new.clone(), other_window]));
            assert_eq!(new, web_cell_key(7, "layout", "cached-v1", "view", content, "https://frame-eu.betterportal.net"));
        }
    }
}

// Confirm either a painted window or a successfully reconciled background renderer.
fn confirm_runtime_health() {
    static LAST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    if now.saturating_sub(LAST.load(std::sync::atomic::Ordering::Relaxed)) < 15 { return; }
    let bytes = serde_json::to_vec(&serde_json::json!({"version": kiosk_app_version(), "at": now})).unwrap();
    if write_protected(&state_dir().join("runtime-health.json"), &bytes).is_ok() {
        LAST.store(now, std::sync::atomic::Ordering::Relaxed);
    }
}

use std::ptr::null;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GA_ROOTOWNER, GetAncestor, GetForegroundWindow, GetMessageW, HC_ACTION, HHOOK,
    MSLLHOOKSTRUCT, PM_NOREMOVE, PeekMessageW, PostThreadMessageW, SetWindowsHookExW,
    UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_QUIT, WM_SYSKEYDOWN,
    WindowFromPoint,
};

use super::{
    BundleDisplay, ClientState, KioskBundle, WINDOWS, load_state, report_local_layout_changes,
    resolve_bundle_display, update_state,
};
use crate::core::layout::active_layout;

static INPUT_READY: AtomicBool = AtomicBool::new(false);

pub(super) struct Input {
    thread_id: u32,
    worker: Option<JoinHandle<()>>,
}

impl Input {
    pub(super) fn install() -> Option<Self> {
        let (ready, result) = mpsc::sync_channel(0);
        let worker = thread::Builder::new().name("BetterFrame input activity".into())
            .spawn(move || dispatch_input(ready)).ok()?;
        match result.recv_timeout(Duration::from_secs(2)) {
            Ok(thread_id) => Some(Self { thread_id, worker: Some(worker) }),
            Err(_) => {
                tracing::warn!("Windows layout idle return requires mouse and keyboard activity tracking");
                None
            }
        }
    }
}

impl Drop for Input {
    fn drop(&mut self) {
        if unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) } != 0 {
            if let Some(worker) = self.worker.take() { let _ = worker.join(); }
        }
    }
}

struct Hooks {
    mouse: HHOOK,
    keyboard: HHOOK,
}

impl Drop for Hooks {
    fn drop(&mut self) {
        INPUT_READY.store(false, Ordering::Release);
        unsafe {
            if self.mouse != 0 { UnhookWindowsHookEx(self.mouse); }
            if self.keyboard != 0 { UnhookWindowsHookEx(self.keyboard); }
        }
    }
}

fn dispatch_input(ready: mpsc::SyncSender<u32>) {
    unsafe {
        // A separate message loop keeps the hooks responsive during WebView creation.
        let mut message = std::mem::zeroed();
        PeekMessageW(&mut message, 0, 0, 0, PM_NOREMOVE);
        let module = GetModuleHandleW(null());
        let hooks = Hooks {
            mouse: SetWindowsHookExW(WH_MOUSE_LL, Some(pointer_activity), module, 0),
            keyboard: SetWindowsHookExW(WH_KEYBOARD_LL, Some(key_activity), module, 0),
        };
        if hooks.mouse == 0 || hooks.keyboard == 0 { return; }
        INPUT_READY.store(true, Ordering::Release);
        if ready.send(GetCurrentThreadId()).is_err() { return; }
        while GetMessageW(&mut message, 0, 0, 0) > 0 {
            DispatchMessageW(&message);
        }
    }
}

// These hooks observe activity even when WebView2 owns focus. They never consume input
// or inspect or store the key pressed.
unsafe extern "system" fn key_activity(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && matches!(message as u32, WM_KEYDOWN | WM_SYSKEYDOWN) {
        mark_window(unsafe { GetForegroundWindow() });
    }
    unsafe { CallNextHookEx(0, code, message, data) }
}

unsafe extern "system" fn pointer_activity(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && data != 0 {
        let point = unsafe { (*(data as *const MSLLHOOKSTRUCT)).pt };
        mark_window(unsafe { WindowFromPoint(point) });
    }
    unsafe { CallNextHookEx(0, code, message, data) }
}

fn mark_window(hwnd: HWND) {
    if hwnd == 0 { return; }
    let root = unsafe { GetAncestor(hwnd, GA_ROOTOWNER) };
    let Some(mut windows) = WINDOWS.get().and_then(|windows| windows.try_lock().ok()) else { return };
    if let Some(window) = windows.get_mut(&root) { window.idle.last_activity = Instant::now(); }
}

#[derive(Clone, Debug)]
pub(super) struct Clock {
    active: Option<(String, String)>,
    last_activity: Instant,
}

impl Default for Clock {
    fn default() -> Self {
        Self { active: None, last_activity: Instant::now() }
    }
}

impl Clock {
    fn default_after_idle<'a>(&mut self, display: &'a BundleDisplay, state: &ClientState, now: Instant) -> Option<&'a str> {
        let Some(layout) = active_layout(display, &state.active_layouts) else {
            self.active = None;
            return None;
        };
        let selection = (display.id.as_str(), layout.id.as_str());
        if self.active.as_ref().map(|(display, layout)| (display.as_str(), layout.as_str())) != Some(selection) {
            self.active = Some((display.id.clone(), layout.id.clone()));
            self.last_activity = now;
            return None;
        }
        let timeout = layout.idle_timeout_seconds.unwrap_or(display.idle_timeout_seconds);
        if timeout == 0 || !layout.resets_idle_timer
            || now.saturating_duration_since(self.last_activity) < Duration::from_secs(u64::from(timeout)) {
            return None;
        }
        display.default_layout_id.as_deref().filter(|id| *id != layout.id
            && display.layouts.iter().any(|candidate| candidate.id == *id))
    }
}

pub(super) fn revert_idle_displays(bundle: &KioskBundle) -> Result<(), String> {
    if !INPUT_READY.load(Ordering::Acquire) { return Ok(()); }
    let Some(windows) = WINDOWS.get() else { return Ok(()); };
    let state = load_state();
    let now = Instant::now();
    let targets: Vec<_> = windows.lock().unwrap().values_mut().filter_map(|window| {
        let display = resolve_bundle_display(Some(bundle), &window.display_name, window.display_index)?;
        let target = window.idle.default_after_idle(display, &state, now)?;
        Some((display.id.clone(), target.to_owned()))
    }).collect();
    if targets.is_empty() { return Ok(()); }

    let mut changes = Vec::new();
    let latest = update_state(|latest| {
        if latest.kiosk_id == state.kiosk_id && latest.server_url == state.server_url
            && latest.bundle_version == state.bundle_version {
            changes.extend(targets.into_iter().filter(|(display, _)| {
                latest.active_layouts.get(display) == state.active_layouts.get(display)
            }));
            latest.active_layouts.extend(changes.iter().cloned());
        }
        Ok(())
    })?;
    report_local_layout_changes(&latest, changes);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn display(id: &str) -> BundleDisplay {
        serde_json::from_value(json!({
            "id": id, "name": id, "width_px": 1920, "height_px": 1080,
            "idle_timeout_seconds": 5, "sleep_timeout_seconds": 0, "default_layout_id": "default",
            "layouts": [
                {"id": "default", "name": "Default", "grid_cols": 1, "grid_rows": 1, "priority": "normal",
                 "is_default": true, "resets_idle_timer": true, "cells": []},
                {"id": "other", "name": "Other", "grid_cols": 1, "grid_rows": 1, "priority": "normal",
                 "is_default": false, "resets_idle_timer": true, "cells": []}
            ]
        })).unwrap()
    }

    #[test]
    fn windows_activity_listener_starts_and_stops() {
        let listener = Input::install().expect("Windows input hooks should register");
        assert!(INPUT_READY.load(Ordering::Acquire));
        drop(listener);
        assert!(!INPUT_READY.load(Ordering::Acquire));
    }

    #[test]
    fn activity_in_a_native_child_window_renews_its_kiosk_display() {
        use super::super::{CreateWindowExW, DestroyWindow, WindowState, wide};
        use windows_sys::Win32::UI::WindowsAndMessaging::{WS_CHILD, WS_POPUP};
        use std::{collections::HashMap, ptr::null_mut, sync::Mutex};

        let class = wide("STATIC");
        let (parent, child) = unsafe {
            let parent = CreateWindowExW(0, class.as_ptr(), std::ptr::null(), WS_POPUP, 0, 0, 10, 10,
                0, 0, 0, null_mut());
            assert_ne!(parent, 0);
            let child = CreateWindowExW(0, class.as_ptr(), std::ptr::null(), WS_CHILD, 0, 0, 5, 5,
                parent, 0, 0, null_mut());
            assert_ne!(child, 0);
            (parent, child)
        };
        let windows = WINDOWS.get_or_init(|| Mutex::new(HashMap::new()));
        let idle = Clock::default();
        let initial_activity = idle.last_activity;
        windows.lock().unwrap().insert(parent, WindowState {
            display_id: "fixture".into(), display_name: "Fixture".into(), display_index: 0,
            mouse_down: None, idle,
        });
        std::thread::sleep(Duration::from_millis(10));
        mark_window(child);
        let after_input = windows.lock().unwrap().remove(&parent).unwrap().idle.last_activity;
        unsafe { DestroyWindow(child); DestroyWindow(parent); }
        assert!(after_input > initial_activity);
    }

    #[test]
    fn activity_extends_only_its_display_and_honors_the_layout_policy() {
        let first = display("first");
        let mut second = display("second");
        let mut state = ClientState::default();
        for display in [&first, &second] { state.active_layouts.insert(display.id.clone(), "other".into()); }
        let start = Instant::now();
        let mut a = Clock::default();
        let mut b = Clock::default();
        assert_eq!(a.default_after_idle(&first, &state, start), None);
        assert_eq!(b.default_after_idle(&second, &state, start), None);
        a.last_activity = start + Duration::from_secs(3);
        let timeout = start + Duration::from_secs(5);
        assert_eq!(a.default_after_idle(&first, &state, timeout), None);
        assert_eq!(b.default_after_idle(&second, &state, timeout), Some("default"));
        assert_eq!(a.default_after_idle(&first, &state, start + Duration::from_secs(8)), Some("default"));

        second.layouts[1].idle_timeout_seconds = Some(0);
        assert_eq!(b.default_after_idle(&second, &state, timeout), None);
        second.layouts[1].idle_timeout_seconds = Some(2);
        second.layouts[1].resets_idle_timer = false;
        assert_eq!(b.default_after_idle(&second, &state, timeout), None);
        second.layouts[1].resets_idle_timer = true;
        assert_eq!(b.default_after_idle(&second, &state, start + Duration::from_secs(2)), Some("default"));
        state.active_layouts.insert(second.id.clone(), "default".into());
        assert_eq!(b.default_after_idle(&second, &state, timeout), None);
        state.active_layouts.insert(second.id.clone(), "other".into());
        assert_eq!(b.default_after_idle(&second, &state, timeout), None);
        assert_eq!(b.default_after_idle(&second, &state, timeout + Duration::from_secs(1)), None);
    }
}

//! The console watchdog reads local Autologon metadata and the authenticated
//! BetterFrame preference. Windows and Sysinternals retain the credentials.
use crate::{platform as os, worker};
use betterframe_windows_updater::{
    Identity,
    lock_recovery::{ConsoleState, LockRecovery, RecoveryAction},
    save,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    mem::size_of,
    os::windows::process::CommandExt,
    process::Command,
    ptr::{null, null_mut},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::ERROR_SUCCESS,
    System::{
        Power::{ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState},
        Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY, RegGetValueW},
        RemoteDesktop::{
            ProcessIdToSessionId, WTS_CURRENT_SERVER_HANDLE, WTS_SESSIONSTATE_LOCK,
            WTS_SESSIONSTATE_UNLOCK, WTSActive, WTSFreeMemory, WTSGetActiveConsoleSessionId,
            WTSDomainName, WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
            WTSUserName, WTS_INFO_CLASS,
        },
        Threading::CREATE_NO_WINDOW,
    },
    UI::{
        Shell::ShellExecuteW,
        WindowsAndMessaging::{MB_ICONERROR, MB_ICONINFORMATION, MB_OK, MessageBoxW, SW_SHOWNORMAL},
    },
};

const WINLOGON: &str = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon";
const LOCAL_SETUP: &str = "kiosk-console.json";
const RECOVERY_USED: &str = "kiosk-recovery-used.json";

#[derive(Serialize, Deserialize)]
struct LocalSetup {
    console_account: String,
    autologon_account: String,
}

struct Console {
    state: ConsoleState,
    account: String,
}

pub fn identity_fingerprint(identity: &Identity) -> String {
    fingerprint(&identity.server_url, identity.kiosk_key.as_deref().unwrap_or_default())
}

fn fingerprint(first: &str, second: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(first.as_bytes());
    hash.update([0]);
    hash.update(second.as_bytes());
    format!("{:x}", hash.finalize())
}

fn wide_text(data: &[u16]) -> String {
    let end = data.iter().position(|codepoint| *codepoint == 0).unwrap_or(data.len());
    String::from_utf16_lossy(&data[..end])
}

fn winlogon_text(name: &str) -> Option<String> {
    let mut data = [0u16; 512];
    let mut size = size_of::<[u16; 512]>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            os::wide(WINLOGON).as_ptr(),
            os::wide(name).as_ptr(),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            null_mut(),
            data.as_mut_ptr().cast(),
            &mut size,
        )
    };
    (status == ERROR_SUCCESS).then(|| wide_text(&data))
}

fn autologon_account() -> Option<String> {
    if winlogon_text("AutoAdminLogon")?.trim() != "1" {
        return None;
    }
    let username = winlogon_text("DefaultUserName")?.trim().to_lowercase();
    let domain = winlogon_text("DefaultDomainName").unwrap_or_default().trim().to_lowercase();
    (!username.is_empty()).then(|| fingerprint(&domain, &username))
}

fn console() -> Option<Console> {
    let generation = os::CONSOLE_CHANGE.load(Ordering::SeqCst);
    let id = unsafe { WTSGetActiveConsoleSessionId() };
    if id == 0 || id == u32::MAX {
        return None;
    }
    let mut buffer = null_mut();
    let mut size = 0;
    unsafe {
        if WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            id,
            WTSSessionInfoEx,
            &mut buffer,
            &mut size,
        ) == 0 || buffer.is_null() {
            return None;
        }
        let info = (size as usize >= size_of::<WTSINFOEXW>())
            .then(|| buffer.cast::<WTSINFOEXW>().read_unaligned());
        WTSFreeMemory(buffer.cast());
        let info = info?;
        if info.Level != 1 || generation != os::CONSOLE_CHANGE.load(Ordering::SeqCst)
            || id != WTSGetActiveConsoleSessionId() {
            return None;
        }
        let session = info.Data.WTSInfoExLevel1;
        if session.SessionId != id || session.SessionState != WTSActive {
            return None;
        }
        let locked = match session.SessionFlags as u32 {
            WTS_SESSIONSTATE_LOCK => true,
            WTS_SESSIONSTATE_UNLOCK => false,
            _ => return None,
        };
        let username = session_text(id, WTSUserName)?.to_lowercase();
        let domain = session_text(id, WTSDomainName)?.to_lowercase();
        if generation != os::CONSOLE_CHANGE.load(Ordering::SeqCst) {
            return None;
        }
        if username.is_empty() || domain.is_empty() {
            return None;
        }
        Some(Console {
            state: ConsoleState { session: id, generation, locked },
            account: fingerprint(&domain, &username),
        })
    }
}

fn session_text(id: u32, kind: WTS_INFO_CLASS) -> Option<String> {
    let mut buffer = null_mut();
    let mut bytes = 0;
    unsafe {
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, kind, &mut buffer, &mut bytes)
            == 0 || buffer.is_null()
        {
            return None;
        }
        let text = wide_text(std::slice::from_raw_parts(buffer, bytes as usize / size_of::<u16>()));
        WTSFreeMemory(buffer.cast());
        Some(text)
    }
}

fn eligible_console() -> Option<ConsoleState> {
    if !worker::kiosk_mode_requested() {
        return None;
    }
    let setup: LocalSetup = serde_json::from_slice(&fs::read(os::root().join(LOCAL_SETUP)).ok()?).ok()?;
    let console = console()?;
    (setup.console_account == console.account && autologon_account()? == setup.autologon_account)
        .then_some(console.state)
}

pub fn run() {
    let mut recovery = LockRecovery::default();
    let mut keeping_awake = false;
    let marker = os::root().join(RECOVERY_USED);
    while !os::STOP.load(Ordering::SeqCst) {
        let console = eligible_console();
        let should_keep_awake = console.is_some();
        if should_keep_awake != keeping_awake {
            let flags = if should_keep_awake {
                ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED
            } else {
                ES_CONTINUOUS
            };
            if unsafe { SetThreadExecutionState(flags) } != 0 {
                keeping_awake = should_keep_awake;
            }
        }
        let recovery_used = !matches!(marker.try_exists(), Ok(false));
        match recovery.observe(console, Instant::now(), recovery_used) {
            Some(RecoveryAction::Rearm) => {
                let _ = fs::remove_file(&marker);
            }
            Some(RecoveryAction::Restart) => {
                if let Err(error) = restart_locked_console(console, &marker) {
                    os::log(&format!("kiosk lock recovery: {error}"));
                }
            }
            None => (),
        }
        std::thread::sleep(Duration::from_secs(5));
    }
}

fn restart_locked_console(
    expected: Option<ConsoleState>,
    marker: &std::path::Path,
) -> Result<(), String> {
    let Some(_lock) = os::mutex(worker::INSTALL_MUTEX)? else {
        return Ok(());
    };
    if os::STOP.load(Ordering::SeqCst)
        || os::root().join("pending.json").exists()
        || !matches!(marker.try_exists(), Ok(false))
        || eligible_console() != expected
    {
        return Ok(());
    }
    save(marker, &os::now())?;
    os::log("restarting Windows after five minutes of kiosk console lock");
    let status = Command::new(os::system_exe("shutdown.exe"))
        .args(["/r", "/t", "0", "/d", "p:0:0", "/c", "BetterFrame kiosk console recovery"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|error| error.to_string())?;
    if !status.success() {
        return Err(format!("Windows restart exited with {status}"));
    }
    Ok(())
}

pub fn configure() {
    let result = std::env::current_exe().map(|exe| unsafe {
        ShellExecuteW(
            0,
            os::wide("runas").as_ptr(),
            os::wide(&exe).as_ptr(),
            os::wide("configure-kiosk-elevated").as_ptr(),
            null(),
            SW_SHOWNORMAL,
        )
    });
    if !matches!(result, Ok(handle) if handle > 32) {
        dialog("Registration needs a Windows administrator on this kiosk.", MB_ICONERROR);
    }
}

pub fn configure_elevated() {
    match register_console() {
        Ok(()) => dialog(
            "The Windows console session is registered. Enable Windows kiosk mode in BetterFrame under this kiosk’s Windows OS management.",
            MB_ICONINFORMATION,
        ),
        Err(error) => dialog(&error, MB_ICONERROR),
    }
}

fn register_console() -> Result<(), String> {
    let autologon_account = autologon_account()
        .ok_or("Configure Microsoft Sysinternals Autologon for this kiosk user first.")?;
    let console = console().ok_or("Sign in to the kiosk’s physical console before registering.")?;
    let mut id = 0;
    if console.state.locked
        || unsafe { ProcessIdToSessionId(std::process::id(), &mut id) } == 0
        || id != console.state.session
    {
        return Err("Run registration locally while the kiosk user is signed in and unlocked.".into());
    }
    os::secure_root().map_err(|_| "Run registration as a Windows administrator.")?;
    save(
        &os::root().join(LOCAL_SETUP),
        &LocalSetup { console_account: console.account, autologon_account },
    )
}

fn dialog(message: &str, style: u32) {
    unsafe {
        MessageBoxW(
            0,
            os::wide(message).as_ptr(),
            os::wide("BetterFrame kiosk session").as_ptr(),
            MB_OK | style,
        );
    }
}

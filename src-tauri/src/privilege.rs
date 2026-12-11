//! TUN needs elevated rights. Strategy per OS:
//! * Linux: copy the core into the data dir and grant it file capabilities
//!   (`setcap cap_net_admin,...+ep`) through pkexec, once.
//! * macOS: copy the core into the data dir and make it setuid-root
//!   through an AppleScript administrator prompt, once.
//! * Windows: TUN requires the app itself to run elevated; we offer to
//!   relaunch as administrator.

use serde::Serialize;
use std::path::PathBuf;
use tauri::{AppHandle, Runtime};

#[derive(Serialize)]
pub struct Status {
    pub granted: bool,
    pub method: &'static str,
    pub elevated: bool,
}

#[cfg(unix)]
fn priv_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = crate::core::data_dir(app)?.join("core");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[cfg(unix)]
pub fn privileged_core<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(priv_dir(app)?.join(crate::core::CORE_NAME))
}

#[cfg(unix)]
fn stamp_of(path: &std::path::Path) -> String {
    use std::time::UNIX_EPOCH;
    match std::fs::metadata(path) {
        Ok(m) => {
            let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
            format!("{}:{}:{}", m.len(), mtime, env!("CARGO_PKG_VERSION"))
        }
        Err(_) => String::new(),
    }
}

#[cfg(unix)]
fn copy_is_current<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Ok(src) = crate::core::bundled_core() else { return false };
    let Ok(dir) = priv_dir(app) else { return false };
    let stamp = std::fs::read_to_string(dir.join("stamp")).unwrap_or_default();
    dir.join(crate::core::CORE_NAME).exists() && stamp == stamp_of(&src)
}

#[cfg(unix)]
fn refresh_copy<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    let src = crate::core::bundled_core()?;
    let dir = priv_dir(app)?;
    let dst = dir.join(crate::core::CORE_NAME);
    let _ = std::fs::remove_file(&dst); // may be root-owned; the dir is ours
    std::fs::copy(&src, &dst).map_err(|e| format!("copy core: {e}"))?;
    std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    if let Some(lib) = crate::core::bundled_cronet(app) {
        let target = dir.join(crate::core::CRONET_NAME);
        let _ = std::fs::remove_file(&target);
        let _ = std::fs::copy(lib, target);
    }
    std::fs::write(dir.join("stamp"), stamp_of(&src)).map_err(|e| e.to_string())?;
    Ok(dst)
}

#[cfg(unix)]
fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(target_os = "linux")]
fn has_caps(path: &std::path::Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = CString::new(path.as_os_str().as_bytes()) else { return false };
    let name = CString::new("security.capability").unwrap();
    let n = unsafe { libc::getxattr(c.as_ptr(), name.as_ptr(), std::ptr::null_mut(), 0) };
    n > 0
}

#[cfg(target_os = "macos")]
fn has_setuid(path: &std::path::Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).map(|m| m.uid() == 0 && m.mode() & 0o4000 != 0).unwrap_or(false)
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> Status {
    #[cfg(target_os = "linux")]
    {
        let granted = is_root()
            || (copy_is_current(app) && privileged_core(app).map(|p| has_caps(&p)).unwrap_or(false));
        return Status { granted, method: "setcap", elevated: is_root() };
    }
    #[cfg(target_os = "macos")]
    {
        let granted = is_root()
            || (copy_is_current(app) && privileged_core(app).map(|p| has_setuid(&p)).unwrap_or(false));
        return Status { granted, method: "setuid", elevated: is_root() };
    }
    #[cfg(windows)]
    {
        let _ = app;
        let elevated = win::is_elevated();
        return Status { granted: elevated, method: "admin", elevated };
    }
    #[allow(unreachable_code)]
    Status { granted: false, method: "none", elevated: false }
}

/// Binary to launch for a TUN session. Falls back to the bundled one when we
/// already run as root / administrator.
#[allow(clippy::needless_return)]
pub fn tun_binary<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        if is_root() {
            return crate::core::bundled_core();
        }
        if !status(app).granted {
            return Err("privilege-required".into());
        }
        return privileged_core(app);
    }
    #[cfg(windows)]
    {
        if !win::is_elevated() {
            return Err("admin-required".into());
        }
        let _ = app;
        return crate::core::bundled_core();
    }
}

#[allow(clippy::needless_return)]
pub fn grant<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let path = refresh_copy(app)?;
        let p = path.to_string_lossy().to_string();
        let out = std::process::Command::new("pkexec")
            .args(["setcap", "cap_net_admin,cap_net_raw,cap_net_bind_service+ep", &p])
            .output()
            .map_err(|e| format!("pkexec unavailable ({e}). Run manually:\nsudo setcap cap_net_admin,cap_net_raw,cap_net_bind_service+ep '{p}'"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() { "authorization cancelled".into() } else { err });
        }
        return if has_caps(&path) { Ok(()) } else { Err("capabilities were not applied".into()) };
    }
    #[cfg(target_os = "macos")]
    {
        let path = refresh_copy(app)?;
        let p = path.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!(
            "do shell script \"chown root:wheel \" & quoted form of \"{p}\" & \" && chmod 4755 \" & quoted form of \"{p}\" with administrator privileges with prompt \"Tachyon needs administrator rights once to enable TUN mode.\""
        );
        let out = std::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.contains("-128") { "authorization cancelled".into() } else { err });
        }
        return if has_setuid(&path) { Ok(()) } else { Err("setuid bit was not applied".into()) };
    }
    #[cfg(windows)]
    {
        let _ = app;
        return win::relaunch_elevated();
    }
}

#[cfg(windows)]
pub mod win {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    pub fn is_elevated() -> bool {
        unsafe {
            let mut token: HANDLE = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
            let mut size = 0u32;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                &mut elevation as *mut _ as *mut _,
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut size,
            );
            CloseHandle(token);
            ok != 0 && elevation.TokenIsElevated != 0
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Start an elevated copy that first waits for us to exit (so the
    /// single-instance guard does not bounce it), then the caller exits.
    pub fn relaunch_elevated() -> Result<(), String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = format!("--wait-pid={}", std::process::id());
        let verb = wide("runas");
        let file = wide(&exe.to_string_lossy());
        let params = wide(&args);
        let r = unsafe {
            ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), params.as_ptr(), std::ptr::null(), SW_SHOWNORMAL)
        };
        if (r as isize) <= 32 {
            return Err("authorization cancelled".into());
        }
        Ok(())
    }

    pub fn wait_for_pid(pid: u32) {
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !h.is_null() {
                WaitForSingleObject(h, 8000);
                CloseHandle(h);
            }
        }
    }
}

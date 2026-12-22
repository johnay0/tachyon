mod core;
mod privilege;
mod proxy;
mod store;
#[cfg(windows)]
mod winjob;

use crate::core::{Core, Kind};
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, WindowEvent, Wry};

static CORE: LazyLock<Core> = LazyLock::new(Core::default);
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
static WINDOW_SHOWN: AtomicBool = AtomicBool::new(false);

struct TrayState {
    icon: TrayIcon<Wry>,
    show: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    status: MenuItem<Wry>,
    sysproxy: CheckMenuItem<Wry>,
    tun: CheckMenuItem<Wry>,
    mode: Submenu<Wry>,
    /// (mode id, item)
    modes: [(&'static str, CheckMenuItem<Wry>); 3],
    quit: MenuItem<Wry>,
    connected: Option<bool>,
}

static TRAY: LazyLock<Mutex<Option<TrayState>>> = LazyLock::new(|| Mutex::new(None));

const ICON_ON: &[u8] = include_bytes!("../icons/tray-on.png");
const ICON_OFF: &[u8] = include_bytes!("../icons/tray-off.png");

/// Some Linux desktops have no tray at all; hiding the window there would lose the app.
fn has_tray() -> bool {
    TRAY.lock().unwrap().is_some()
}

fn started_minimized() -> bool {
    std::env::args().any(|a| a == "--minimized")
}

fn show_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        WINDOW_SHOWN.store(true, Ordering::SeqCst);
    }
}

fn cleanup<R: Runtime>(app: &AppHandle<R>) {
    CORE.stop_all(app);
    proxy::restore_on_exit();
}

// ───────────────────────────── commands ─────────────────────────────

#[tauri::command]
async fn core_start(app: AppHandle, config: String, tun: bool) -> Result<u64, String> {
    let binary = if tun { privilege::tun_binary(&app)? } else { core::bundled_core()? };
    CORE.start(&app, Kind::Main, &config, binary)
}

#[tauri::command]
async fn core_stop(app: AppHandle, id: Option<u64>) {
    CORE.stop(&app, Kind::Main, id);
}

#[tauri::command]
async fn tester_start(app: AppHandle, config: String) -> Result<u64, String> {
    let binary = core::bundled_core()?;
    CORE.start(&app, Kind::Tester, &config, binary)
}

#[tauri::command]
async fn tester_stop(app: AppHandle, id: Option<u64>) {
    CORE.stop(&app, Kind::Tester, id);
}

#[tauri::command]
async fn core_version() -> Result<String, String> {
    core::version(&core::bundled_core()?)
}

#[tauri::command]
async fn core_check(app: AppHandle, config: String) -> Result<(), String> {
    core::check(&app, &core::bundled_core()?, &config)
}

#[tauri::command]
async fn store_read(app: AppHandle, name: String) -> Result<store::Loaded, String> {
    store::read(&core::data_dir(&app)?, &name)
}

#[tauri::command]
async fn store_write(app: AppHandle, name: String, data: String) -> Result<(), String> {
    store::write(&core::data_dir(&app)?, &name, &data)
}

#[derive(serde::Serialize)]
struct Paths {
    data: String,
    core: String,
    os: &'static str,
    arch: &'static str,
}

#[tauri::command]
fn app_paths(app: AppHandle) -> Result<Paths, String> {
    Ok(Paths {
        data: core::data_dir(&app)?.to_string_lossy().to_string(),
        core: core::bundled_core().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    })
}

#[tauri::command]
fn port_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

#[tauri::command]
fn random_port() -> Result<u16, String> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    Ok(l.local_addr().map_err(|e| e.to_string())?.port())
}

#[tauri::command]
async fn sysproxy_set(host: String, port: u16, bypass: Vec<String>) -> Result<(), String> {
    proxy::set(&host, port, &bypass)
}

#[tauri::command]
async fn sysproxy_clear() -> Result<(), String> {
    proxy::clear()
}

#[tauri::command]
async fn sysproxy_get() -> proxy::Current {
    proxy::get()
}

#[tauri::command]
fn tun_status(app: AppHandle) -> privilege::Status {
    privilege::status(&app)
}

#[tauri::command]
async fn tun_grant(app: AppHandle) -> Result<(), String> {
    privilege::grant(&app)?;
    #[cfg(windows)]
    {
        // An elevated copy is starting and waits for us to leave.
        cleanup(&app);
        app.exit(0);
    }
    Ok(())
}

fn rules_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = core::data_dir(app)?.join("rules");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(serde::Serialize)]
struct RuleFile {
    tag: String,
    size: u64,
    modified: u64,
    path: String,
}

#[tauri::command]
fn rules_list(app: AppHandle) -> Result<Vec<RuleFile>, String> {
    let dir = rules_path(&app)?;
    let mut out = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let path = e.path();
        let Some(ext) = path.extension().and_then(|x| x.to_str()) else { continue };
        if ext != "srs" && ext != "json" {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(RuleFile {
            tag: path.file_stem().unwrap_or_default().to_string_lossy().to_string(),
            size: meta.len(),
            modified,
            path: path.to_string_lossy().to_string(),
        });
    }
    Ok(out)
}

/// A captive portal or block page saved as a rule-set would stop the core from
/// starting, so check that the file is what it claims to be.
fn valid_rule_set(ext: &str, bytes: &[u8]) -> bool {
    match ext {
        "json" => serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|v| v.get("rules").is_some()),
        _ => bytes.starts_with(b"SRS"),
    }
}

#[tauri::command]
async fn rules_download(app: AppHandle, url: String, tag: String, proxy: Option<String>) -> Result<u64, String> {
    if !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '!' || c == '@') || tag.is_empty() {
        return Err("invalid rule-set tag".into());
    }
    use tauri_plugin_http::reqwest;
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .connect_timeout(std::time::Duration::from_secs(12))
        .user_agent(concat!("Tachyon/", env!("CARGO_PKG_VERSION")));
    if let Some(p) = proxy.filter(|p| !p.is_empty()) {
        builder = builder.proxy(reqwest::Proxy::all(&p).map_err(|e| e.to_string())?);
    } else {
        builder = builder.no_proxy();
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    let ext = if url.split('?').next().unwrap_or("").ends_with(".json") { "json" } else { "srs" };
    if !valid_rule_set(ext, &bytes) {
        return Err("the server did not return a sing-box rule-set".into());
    }
    let dir = rules_path(&app)?;
    let tmp = dir.join(format!("{tag}.{ext}.part"));
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join(format!("{tag}.{ext}"))).map_err(|e| e.to_string())?;
    Ok(bytes.len() as u64)
}

#[tauri::command]
async fn read_text_file(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > 32 * 1024 * 1024 {
        return Err("file too large".into());
    }
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_close_to_tray(value: bool) {
    CLOSE_TO_TRAY.store(value && has_tray(), Ordering::SeqCst);
}

/// The UI has rendered: cancel the safety-net timer and show the window
/// unless we were launched (or configured) to start in the tray.
#[tauri::command]
fn window_ready(app: AppHandle, show: bool) {
    WINDOW_SHOWN.store(true, Ordering::SeqCst);
    if (show && !started_minimized()) || !has_tray() {
        show_window(&app);
    }
}

/// Bring the window up, e.g. when a tray action needs the user's attention.
#[tauri::command]
fn window_show(app: AppHandle) {
    show_window(&app);
}

#[derive(Deserialize)]
struct TrayLabels {
    show: String,
    connect: String,
    disconnect: String,
    sysproxy: String,
    tun: String,
    mode: String,
    rule: String,
    global: String,
    direct: String,
    quit: String,
    status: String,
}

#[derive(Deserialize)]
struct TrayInfo {
    connected: bool,
    sysproxy: bool,
    tun: bool,
    mode: String,
    tooltip: String,
}

#[tauri::command]
fn tray_update(info: TrayInfo, labels: TrayLabels) {
    let mut guard = TRAY.lock().unwrap();
    let Some(t) = guard.as_mut() else { return };
    let _ = t.show.set_text(&labels.show);
    let _ = t.toggle.set_text(if info.connected { &labels.disconnect } else { &labels.connect });
    let _ = t.status.set_text(&labels.status);
    let _ = t.sysproxy.set_text(&labels.sysproxy);
    let _ = t.sysproxy.set_checked(info.sysproxy);
    let _ = t.tun.set_text(&labels.tun);
    let _ = t.tun.set_checked(info.tun);
    let _ = t.mode.set_text(&labels.mode);
    for ((id, item), label) in t.modes.iter().zip([&labels.rule, &labels.global, &labels.direct]) {
        let _ = item.set_text(label);
        let _ = item.set_checked(*id == info.mode);
    }
    let _ = t.quit.set_text(&labels.quit);
    let _ = t.icon.set_tooltip(Some(&info.tooltip));
    if t.connected != Some(info.connected) {
        t.connected = Some(info.connected);
        if let Ok(img) = Image::from_bytes(if info.connected { ICON_ON } else { ICON_OFF }) {
            let _ = t.icon.set_icon(Some(img));
        }
    }
}

// ───────────────────────────── tray ─────────────────────────────

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Tachyon", false, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Show Tachyon", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", "Connect", true, None::<&str>)?;
    let sysproxy = CheckMenuItem::with_id(app, "sysproxy", "System Proxy", true, false, None::<&str>)?;
    let tun = CheckMenuItem::with_id(app, "tun", "TUN Mode", true, false, None::<&str>)?;
    let mode_item = |id: &str, label: &str| CheckMenuItem::with_id(app, id, label, true, false, None::<&str>);
    let modes = [
        ("rule", mode_item("mode:rule", "Rule")?),
        ("global", mode_item("mode:global", "Global")?),
        ("direct", mode_item("mode:direct", "Direct")?),
    ];
    let mode = Submenu::with_items(app, "Mode", true, &[&modes[0].1, &modes[1].1, &modes[2].1])?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&status, &sep1, &toggle, &sysproxy, &tun, &mode, &sep2, &show, &sep3, &quit])?;

    let icon = TrayIconBuilder::with_id("main")
        .icon(Image::from_bytes(ICON_OFF)?)
        .tooltip("Tachyon")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_window(app),
            "quit" => {
                cleanup(app);
                app.exit(0);
            }
            id => {
                let _ = app.emit("tray-action", id.to_string());
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;

    *TRAY.lock().unwrap() = Some(TrayState { icon, show, toggle, status, sysproxy, tun, mode, modes, quit, connected: None });
    Ok(())
}

// ───────────────────────────── entry ─────────────────────────────

/// Logging out or shutting down ends us with a signal, not a window event. Without
/// this the system proxy would still point at a dead port after the next boot.
#[cfg(unix)]
fn exit_on_signals(app: AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    tauri::async_runtime::spawn(async move {
        let (Ok(mut term), Ok(mut int), Ok(mut hup)) =
            (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup()))
        else {
            return;
        };
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
            _ = hup.recv() => {}
        }
        cleanup(&app);
        app.exit(0);
    });
}

pub fn run() {
    #[cfg(windows)]
    if let Some(pid) = std::env::args().find_map(|a| a.strip_prefix("--wait-pid=").and_then(|p| p.parse::<u32>().ok())) {
        privilege::win::wait_for_pid(pid);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            core_start,
            core_stop,
            tester_start,
            tester_stop,
            core_version,
            core_check,
            store_read,
            store_write,
            app_paths,
            port_free,
            random_port,
            sysproxy_set,
            sysproxy_clear,
            sysproxy_get,
            tun_status,
            tun_grant,
            set_close_to_tray,
            rules_list,
            rules_download,
            read_text_file,
            window_ready,
            window_show,
            tray_update,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            core::lock_down_data_dir(&handle);
            core::sweep_stale(&handle);
            if let Err(e) = build_tray(&handle) {
                eprintln!("no tray icon: {e}");
                CLOSE_TO_TRAY.store(false, Ordering::SeqCst);
            }
            #[cfg(unix)]
            exit_on_signals(handle.clone());
            // Safety net: if the UI never reports ready, show the window anyway.
            if !started_minimized() {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(4));
                    if !WINDOW_SHOWN.load(Ordering::SeqCst) {
                        show_window(&h);
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if CLOSE_TO_TRAY.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Tachyon");

    app.run(|app, event| match event {
        RunEvent::Exit => cleanup(app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::valid_rule_set;

    #[test]
    fn only_accepts_real_rule_sets() {
        assert!(valid_rule_set("srs", b"SRS\x03rest"));
        assert!(!valid_rule_set("srs", b"<!doctype html><title>Blocked</title>"));
        assert!(!valid_rule_set("srs", b""));
        assert!(valid_rule_set("json", br#"{"version":3,"rules":[]}"#));
        assert!(!valid_rule_set("json", b"[]"));
    }
}

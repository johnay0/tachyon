mod core;
mod privilege;
mod proxy;
#[cfg(windows)]
mod winjob;

use crate::core::{Core, Kind};
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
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
    quit: MenuItem<Wry>,
    connected: Option<bool>,
}

static TRAY: LazyLock<Mutex<Option<TrayState>>> = LazyLock::new(|| Mutex::new(None));

const ICON_ON: &[u8] = include_bytes!("../icons/tray-on.png");
const ICON_OFF: &[u8] = include_bytes!("../icons/tray-off.png");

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
async fn core_stop(app: AppHandle) {
    CORE.stop(&app, Kind::Main);
}

#[tauri::command]
fn core_running() -> bool {
    CORE.is_running(Kind::Main)
}

#[tauri::command]
async fn tester_start(app: AppHandle, config: String) -> Result<u64, String> {
    let binary = core::bundled_core()?;
    CORE.start(&app, Kind::Tester, &config, binary)
}

#[tauri::command]
async fn tester_stop(app: AppHandle) {
    CORE.stop(&app, Kind::Tester);
}

#[tauri::command]
async fn core_version() -> Result<String, String> {
    core::version(&core::bundled_core()?)
}

#[tauri::command]
async fn core_check(app: AppHandle, config: String) -> Result<(), String> {
    core::check(&app, &core::bundled_core()?, &config)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() < 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[tauri::command]
async fn store_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    if !valid_name(&name) {
        return Err("invalid store name".into());
    }
    let path = core::data_dir(&app)?.join(format!("{name}.json"));
    match std::fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // fall back to the last good backup if the main file vanished mid-write
            Ok(std::fs::read_to_string(path.with_extension("json.bak")).ok())
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
async fn store_write(app: AppHandle, name: String, data: String) -> Result<(), String> {
    if !valid_name(&name) {
        return Err("invalid store name".into());
    }
    let dir = core::data_dir(&app)?;
    let path = dir.join(format!("{name}.json"));
    let tmp = dir.join(format!("{name}.json.tmp"));
    std::fs::write(&tmp, data.as_bytes()).map_err(|e| e.to_string())?;
    if path.exists() {
        let _ = std::fs::copy(&path, path.with_extension("json.bak"));
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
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

#[tauri::command]
fn rules_dir(app: AppHandle) -> Result<String, String> {
    Ok(rules_path(&app)?.to_string_lossy().to_string())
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
    if bytes.len() < 4 {
        return Err("empty rule-set".into());
    }
    let ext = if url.split('?').next().unwrap_or("").ends_with(".json") { "json" } else { "srs" };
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
    CLOSE_TO_TRAY.store(value, Ordering::SeqCst);
}

/// The UI has rendered: cancel the safety-net timer and show the window
/// unless we were launched (or configured) to start in the tray.
#[tauri::command]
fn window_ready(app: AppHandle, show: bool) {
    WINDOW_SHOWN.store(true, Ordering::SeqCst);
    if show && !started_minimized() {
        show_window(&app);
    }
}

#[tauri::command]
fn launched_minimized() -> bool {
    started_minimized()
}

#[tauri::command]
async fn quit_app(app: AppHandle) {
    cleanup(&app);
    app.exit(0);
}

#[derive(Deserialize)]
struct TrayLabels {
    show: String,
    connect: String,
    disconnect: String,
    sysproxy: String,
    tun: String,
    quit: String,
    status: String,
}

#[tauri::command]
fn tray_update(connected: bool, sysproxy: bool, tun: bool, tooltip: String, labels: TrayLabels) {
    let mut guard = TRAY.lock().unwrap();
    let Some(t) = guard.as_mut() else { return };
    let _ = t.show.set_text(&labels.show);
    let _ = t.toggle.set_text(if connected { &labels.disconnect } else { &labels.connect });
    let _ = t.status.set_text(&labels.status);
    let _ = t.sysproxy.set_text(&labels.sysproxy);
    let _ = t.sysproxy.set_checked(sysproxy);
    let _ = t.tun.set_text(&labels.tun);
    let _ = t.tun.set_checked(tun);
    let _ = t.quit.set_text(&labels.quit);
    let _ = t.icon.set_tooltip(Some(&tooltip));
    if t.connected != Some(connected) {
        t.connected = Some(connected);
        if let Ok(img) = Image::from_bytes(if connected { ICON_ON } else { ICON_OFF }) {
            let _ = t.icon.set_icon(Some(img));
        }
        #[cfg(target_os = "macos")]
        let _ = t.icon.set_icon_as_template(false);
    }
}

// ───────────────────────────── tray ─────────────────────────────

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Tachyon", false, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Show Tachyon", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", "Connect", true, None::<&str>)?;
    let sysproxy = CheckMenuItem::with_id(app, "sysproxy", "System Proxy", true, false, None::<&str>)?;
    let tun = CheckMenuItem::with_id(app, "tun", "TUN Mode", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&status, &sep1, &toggle, &sysproxy, &tun, &sep2, &show, &sep3, &quit])?;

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

    *TRAY.lock().unwrap() = Some(TrayState { icon, show, toggle, status, sysproxy, tun, quit, connected: None });
    Ok(())
}

// ───────────────────────────── entry ─────────────────────────────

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
            core_running,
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
            rules_dir,
            rules_list,
            rules_download,
            read_text_file,
            window_ready,
            launched_minimized,
            quit_app,
            tray_update,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            core::sweep_stale(&handle);
            build_tray(&handle)?;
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

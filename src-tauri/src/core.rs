//! sing-box process supervision.
//!
//! Tachyon runs the *unmodified* upstream sing-box binary as a child process.
//! Two independent slots exist: `main` (the running proxy) and `tester`
//! (a short-lived instance used for latency tests while disconnected).
//! Output lines are forwarded to the frontend in batches through the
//! `core-log` event, and an unexpected exit is reported through `core-exit`.

use serde::Serialize;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The official sing-box binary, shipped unmodified under a prefixed file name so
/// packages never collide with a system-wide `sing-box` (e.g. /usr/bin/sing-box).
pub const CORE_NAME: &str = if cfg!(windows) { "tachyon-sing-box.exe" } else { "tachyon-sing-box" };
#[cfg(unix)]
pub const CRONET_NAME: &str = if cfg!(target_os = "macos") {
    "libcronet.dylib"
} else {
    "libcronet.so"
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Main,
    Tester,
}

impl Kind {
    fn dir(self) -> &'static str {
        match self {
            Kind::Main => "run",
            Kind::Tester => "test",
        }
    }
}

struct Proc {
    child: Child,
    id: u64,
}

#[derive(Default)]
pub struct Core {
    main: Mutex<Option<Proc>>,
    tester: Mutex<Option<Proc>>,
    seq: AtomicU64,
}

#[derive(Serialize, Clone)]
struct LogEvent {
    kind: Kind,
    id: u64,
    lines: Vec<String>,
}

#[derive(Serialize, Clone)]
struct ExitEvent {
    kind: Kind,
    id: u64,
    code: Option<i32>,
}

impl Core {
    fn slot(&self, kind: Kind) -> &Mutex<Option<Proc>> {
        match kind {
            Kind::Main => &self.main,
            Kind::Tester => &self.tester,
        }
    }

    /// Stop the process in this slot. With an `id`, only if it is still that run, so a
    /// cancelled start cannot take down the one that replaced it.
    pub fn stop(&self, app: &AppHandle<impl Runtime>, kind: Kind, id: Option<u64>) {
        let proc = {
            let mut slot = self.slot(kind).lock().unwrap();
            if id.is_some() && slot.as_ref().map(|p| p.id) != id {
                return;
            }
            slot.take()
        };
        if let Some(mut p) = proc {
            terminate(&mut p.child);
        }
        if let Ok(dir) = work_dir(app, kind) {
            let _ = fs::remove_file(dir.join("core.pid"));
        }
    }

    pub fn stop_all(&self, app: &AppHandle<impl Runtime>) {
        self.stop(app, Kind::Tester, None);
        self.stop(app, Kind::Main, None);
    }

    pub fn start<R: Runtime>(
        &'static self,
        app: &AppHandle<R>,
        kind: Kind,
        config: &str,
        binary: PathBuf,
    ) -> Result<u64, String> {
        self.stop(app, kind, None);
        let dir = work_dir(app, kind)?;
        let config_path = dir.join("config.json");
        fs::write(&config_path, config).map_err(|e| format!("write config: {e}"))?;

        let mut cmd = Command::new(&binary);
        cmd.arg("run")
            .arg("-c")
            .arg(&config_path)
            .arg("-D")
            .arg(&dir)
            .arg("--disable-color")
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_env(app, &mut cmd, &binary);

        let mut child = cmd.spawn().map_err(|e| format!("spawn {}: {e}", binary.display()))?;
        #[cfg(windows)]
        crate::winjob::adopt(&child);

        let id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = fs::write(dir.join("core.pid"), child.id().to_string());
        let (out, err) = (child.stdout.take(), child.stderr.take());

        // Register the process before reading its output: a core that dies at once
        // must already be in its slot, or the exit would look like a deliberate stop.
        let replaced = self.slot(kind).lock().unwrap().replace(Proc { child, id });
        if let Some(mut old) = replaced {
            terminate(&mut old.child); // lost a race with a parallel start
        }

        if let Some(out) = out {
            let app = app.clone();
            thread::spawn(move || pump(app, kind, id, out, None));
        }
        if let Some(err) = err {
            let app = app.clone();
            thread::spawn(move || pump(app, kind, id, err, Some(self)));
        }
        Ok(id)
    }

    /// Called by the stderr pump once the pipe closes: report the exit if the
    /// process died on its own (i.e. it is still registered in its slot).
    fn reap<R: Runtime>(&self, app: &AppHandle<R>, kind: Kind, id: u64) {
        let deadline = Instant::now() + Duration::from_millis(1500);
        loop {
            {
                let mut slot = self.slot(kind).lock().unwrap();
                match slot.as_mut() {
                    Some(p) if p.id == id => {
                        if let Ok(Some(status)) = p.child.try_wait() {
                            slot.take();
                            let _ = app.emit(
                                "core-exit",
                                ExitEvent { kind, id, code: status.code() },
                            );
                            return;
                        }
                    }
                    _ => return, // stopped on purpose or replaced
                }
            }
            if Instant::now() > deadline {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Forward a pipe to the frontend. Lines that are already buffered are
/// coalesced into one event so a chatty debug log cannot flood the IPC.
fn pump<R: Runtime>(
    app: AppHandle<R>,
    kind: Kind,
    id: u64,
    pipe: impl Read,
    reaper: Option<&'static Core>,
) {
    let mut reader = BufReader::with_capacity(64 * 1024, pipe);
    let mut batch: Vec<String> = Vec::new();
    let mut buf = Vec::with_capacity(512);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim_end_matches(['\r', '\n']);
                if !line.is_empty() {
                    batch.push(line.to_string());
                }
                if reader.buffer().is_empty() || batch.len() >= 256 {
                    let _ = app.emit("core-log", LogEvent { kind, id, lines: std::mem::take(&mut batch) });
                }
            }
        }
    }
    if !batch.is_empty() {
        let _ = app.emit("core-log", LogEvent { kind, id, lines: batch });
    }
    if let Some(core) = reaper {
        core.reap(&app, kind, id);
    }
}

fn terminate(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    #[cfg(unix)]
    {
        // Ask politely first so sing-box can tear down routes and TUN.
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn apply_env<R: Runtime>(app: &AppHandle<R>, cmd: &mut Command, binary: &Path) {
    // libcronet (NaïveProxy) is looked up next to the binary, then in
    // LD_LIBRARY_PATH / PATH. Point those at every place we ship it.
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = binary.parent() {
        dirs.push(parent.to_path_buf());
    }
    if let Ok(res) = app.path().resource_dir() {
        dirs.push(res.clone());
        dirs.push(res.join("resources"));
    }
    #[cfg(target_os = "linux")]
    {
        let mut paths = dirs.clone();
        if let Some(old) = std::env::var_os("LD_LIBRARY_PATH") {
            paths.extend(std::env::split_paths(&old));
        }
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("LD_LIBRARY_PATH", joined);
        }
    }
    #[cfg(windows)]
    {
        let mut paths = dirs.clone();
        if let Some(old) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&old));
        }
        if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("PATH", joined);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(target_os = "linux")]
    unsafe {
        use std::os::unix::process::CommandExt;
        // Die with the parent (ignored by the kernel for setcap binaries, which
        // are covered by the stale-pid sweep on next launch instead).
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    #[cfg(target_os = "macos")]
    let _ = (cmd, dirs); // no libcronet on macOS; the core runs as-is
}

pub fn data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The data folder holds server credentials and the privileged core copy: keep
/// other local users out of it.
pub fn lock_down_data_dir<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(unix)]
    if let Ok(dir) = data_dir(app) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = app; // %APPDATA% is private to the user already
}

pub fn work_dir<R: Runtime>(app: &AppHandle<R>, kind: Kind) -> Result<PathBuf, String> {
    let dir = data_dir(app)?.join(kind.dir());
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Location of the bundled (unprivileged) sing-box sidecar.
pub fn bundled_core() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("no exe dir")?;
    let candidate = dir.join(CORE_NAME);
    if candidate.exists() {
        return Ok(candidate);
    }
    // `cargo run` without the Tauri CLI: fall back to src-tauri/binaries.
    let triple_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
    if let Ok(entries) = fs::read_dir(&triple_dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with("tachyon-sing-box-") {
                return Ok(e.path());
            }
        }
    }
    Err(format!("sing-box not found next to {}", exe.display()))
}

/// Locate a bundled libcronet, if this platform ships one (used when copying the core for TUN).
#[cfg(unix)]
pub fn bundled_cronet<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            candidates.push(d.join(CRONET_NAME));
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join(CRONET_NAME));
        candidates.push(res.join("resources").join(CRONET_NAME));
    }
    candidates.into_iter().find(|p| p.exists())
}

pub fn version(binary: &Path) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.arg("version").stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let first = text.lines().next().unwrap_or_default();
    Ok(first.trim_start_matches("sing-box version").trim().to_string())
}

pub fn check<R: Runtime>(app: &AppHandle<R>, binary: &Path, config: &str) -> Result<(), String> {
    let dir = work_dir(app, Kind::Tester)?;
    static SEQ: AtomicU64 = AtomicU64::new(0); // checks may overlap
    let path = dir.join(format!("check-{}.json", SEQ.fetch_add(1, Ordering::Relaxed)));
    fs::write(&path, config).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(binary);
    cmd.arg("check").arg("-c").arg(&path).arg("-D").arg(&dir).arg("--disable-color").stdin(Stdio::null());
    apply_env(app, &mut cmd, binary);
    let out = cmd.output().map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&path);
    if out.status.success() {
        Ok(())
    } else {
        let mut msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if msg.is_empty() {
            msg = String::from_utf8_lossy(&out.stdout).trim().to_string();
        }
        Err(msg)
    }
}

/// Kill a sing-box left behind by a previous crash (pid files are written on
/// start and removed on a clean stop).
pub fn sweep_stale<R: Runtime>(app: &AppHandle<R>) {
    for kind in [Kind::Main, Kind::Tester] {
        let Ok(dir) = work_dir(app, kind) else { continue };
        let pid_file = dir.join("core.pid");
        let Ok(text) = fs::read_to_string(&pid_file) else { continue };
        let _ = fs::remove_file(&pid_file);
        let Ok(pid) = text.trim().parse::<u32>() else { continue };
        if pid == 0 || pid == std::process::id() {
            continue;
        }
        #[cfg(unix)]
        if is_sing_box(pid) {
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }
            // Give it a moment to release its port before we connect again.
            let deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < deadline && is_sing_box(pid) {
                thread::sleep(Duration::from_millis(25));
            }
        }
        #[cfg(windows)]
        crate::winjob::kill_if_sing_box(pid);
    }
}

#[cfg(unix)]
fn is_sing_box(pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    {
        if let Ok(comm) = fs::read_to_string(format!("/proc/{pid}/comm")) {
            // comm is truncated to 15 bytes ("tachyon-sing-bo").
            let comm = comm.trim();
            return comm.starts_with("tachyon-sing") || comm.starts_with("sing-box");
        }
        false
    }
    #[cfg(not(target_os = "linux"))]
    {
        Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("sing-box"))
            .unwrap_or(false)
    }
}

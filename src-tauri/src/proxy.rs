//! System proxy management (HTTP + HTTPS + SOCKS pointing at the mixed inbound).
//!
//! Whatever the user had configured before (a company proxy, a PAC file, their own
//! exceptions) is captured the first time we take over and put back afterwards.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};

#[cfg(unix)]
use std::process::{Command, Stdio};

static SET_BY_US: AtomicBool = AtomicBool::new(false);
static SAVED: Mutex<Option<imp::Snapshot>> = Mutex::new(None);

#[derive(serde::Serialize, Default, Debug, Clone, PartialEq, Eq)]
pub struct Current {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
}

/// Leftovers of a crashed session must not be mistaken for the user's own proxy.
fn is_ours(cur: &Current, port: u16) -> bool {
    cur.enabled && cur.port == port && matches!(cur.host.as_str(), "127.0.0.1" | "localhost")
}

fn saved() -> MutexGuard<'static, Option<imp::Snapshot>> {
    SAVED.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(unix)]
fn run(cmd: &str, args: &[&str]) -> bool {
    Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn output(cmd: &str, args: &[&str]) -> Option<String> {
    Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
    let mut saved = saved();
    if saved.is_none() {
        *saved = Some(imp::snapshot(port));
    }
    // Even a half-applied change has to be undone on exit.
    SET_BY_US.store(true, Ordering::SeqCst);
    imp::set(host, port, bypass)
}

pub fn clear() -> Result<(), String> {
    let mut saved = saved();
    match saved.as_ref() {
        Some(s) => imp::restore(s)?,
        None => imp::clear()?,
    }
    // Only forget the old settings once they are back; otherwise the exit cleanup tries again.
    *saved = None;
    SET_BY_US.store(false, Ordering::SeqCst);
    Ok(())
}

pub fn get() -> Current {
    imp::get().unwrap_or_default()
}

/// Called on exit: never leave the user's machine pointing at a dead proxy.
pub fn restore_on_exit() {
    if SET_BY_US.load(Ordering::SeqCst) {
        let _ = clear();
    }
}

/// `10.*` → `10.0.0.0/8`. GNOME and KDE understand CIDR but not address globs.
#[cfg(any(target_os = "linux", test))]
fn glob_to_cidr(entry: &str) -> String {
    if let Some(prefix) = entry.strip_suffix(".*") {
        let octets: Vec<&str> = prefix.split('.').collect();
        if octets.len() <= 3 && octets.iter().all(|o| o.parse::<u8>().is_ok()) {
            let mut full = octets.clone();
            full.resize(4, "0");
            return format!("{}/{}", full.join("."), octets.len() * 8);
        }
    }
    entry.to_string()
}

/// Parse `networksetup -getwebproxy <service>` and friends.
#[cfg(any(target_os = "macos", test))]
fn parse_networksetup(out: &str) -> Current {
    let mut cur = Current::default();
    for line in out.lines() {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim() {
                "Enabled" => cur.enabled = v.trim() == "Yes",
                "Server" => cur.host = v.trim().to_string(),
                "Port" => cur.port = v.trim().parse().unwrap_or(0),
                _ => {}
            }
        }
    }
    cur
}

#[cfg(target_os = "linux")]
mod imp {
    use super::*;

    const GNOME: &str = "org.gnome.system.proxy";
    const KDE_KEYS: [&str; 5] = ["httpProxy", "httpsProxy", "socksProxy", "NoProxyFor", "ProxyType"];

    /// Raw values in restore order: the switch that activates them comes last.
    #[derive(Default)]
    pub struct Snapshot {
        gnome: Vec<(String, &'static str, String)>,
        kde: Vec<(&'static str, String)>,
    }

    fn which(bin: &str) -> bool {
        std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).any(|d| d.join(bin).is_file()))
            .unwrap_or(false)
    }

    fn kde_tool(names: [&'static str; 2]) -> Option<&'static str> {
        names.into_iter().find(|b| which(b))
    }

    fn kde_writer() -> Option<&'static str> {
        kde_tool(["kwriteconfig6", "kwriteconfig5"])
    }

    fn kde_write(tool: &str, key: &str, value: &str) -> bool {
        run(tool, &["--file", "kioslaverc", "--group", "Proxy Settings", "--key", key, value])
    }

    fn kde_notify() {
        run("dbus-send", &["--type=signal", "/KIO/Scheduler", "org.kde.KIO.Scheduler.reparseSlaveConfiguration", "string:"]);
    }

    pub fn snapshot(port: u16) -> Snapshot {
        let mut snap = Snapshot::default();
        if which("gsettings") {
            let mut keys: Vec<(String, &'static str)> = Vec::new();
            for scheme in ["http", "https", "socks"] {
                keys.push((format!("{GNOME}.{scheme}"), "host"));
                keys.push((format!("{GNOME}.{scheme}"), "port"));
            }
            keys.push((GNOME.into(), "ignore-hosts"));
            keys.push((GNOME.into(), "mode"));
            let stale = get().is_some_and(|c| is_ours(&c, port));
            for (schema, key) in keys {
                if key == "mode" && stale {
                    snap.gnome.push((schema, key, "'none'".into()));
                } else if let Some(v) = output("gsettings", &["get", &schema, key]) {
                    snap.gnome.push((schema, key, v));
                }
            }
        }
        if let (Some(_), Some(reader)) = (kde_writer(), kde_tool(["kreadconfig6", "kreadconfig5"])) {
            for key in KDE_KEYS {
                let v = output(reader, &["--file", "kioslaverc", "--group", "Proxy Settings", "--key", key]).unwrap_or_default();
                snap.kde.push((key, v));
            }
            let stale = snap.kde[0].1 == format!("http://127.0.0.1 {port}");
            if stale || snap.kde[4].1.is_empty() {
                snap.kde[4].1 = "0".into();
            }
        }
        snap
    }

    pub fn restore(snap: &Snapshot) -> Result<(), String> {
        if snap.gnome.is_empty() && snap.kde.is_empty() {
            return clear();
        }
        for (schema, key, value) in &snap.gnome {
            run("gsettings", &["set", schema, key, value]);
        }
        if let Some(w) = kde_writer() {
            for (key, value) in &snap.kde {
                kde_write(w, key, value);
            }
            if snap.kde.is_empty() {
                kde_write(w, "ProxyType", "0");
            }
            kde_notify();
        }
        Ok(())
    }

    pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
        let bypass: Vec<String> = bypass.iter().map(|b| glob_to_cidr(b)).collect();
        let mut ok = false;
        if which("gsettings") {
            let p = port.to_string();
            for scheme in ["http", "https", "socks"] {
                let key = format!("{GNOME}.{scheme}");
                run("gsettings", &["set", &key, "host", host]);
                run("gsettings", &["set", &key, "port", &p]);
            }
            let list = format!(
                "[{}]",
                bypass.iter().map(|h| format!("'{}'", h.replace(['\'', '\\'], ""))).collect::<Vec<_>>().join(", ")
            );
            run("gsettings", &["set", GNOME, "ignore-hosts", &list]);
            ok |= run("gsettings", &["set", GNOME, "mode", "manual"]);
        }
        if let Some(w) = kde_writer() {
            let http = format!("http://{host} {port}");
            let socks = format!("socks://{host} {port}");
            for (key, val) in [("httpProxy", http.as_str()), ("httpsProxy", http.as_str()), ("socksProxy", socks.as_str())] {
                kde_write(w, key, val);
            }
            kde_write(w, "NoProxyFor", &bypass.join(","));
            ok |= kde_write(w, "ProxyType", "1");
            kde_notify();
        }
        if ok {
            Ok(())
        } else {
            Err("no supported desktop proxy settings found (GNOME gsettings or KDE kwriteconfig)".into())
        }
    }

    pub fn clear() -> Result<(), String> {
        if which("gsettings") {
            run("gsettings", &["set", GNOME, "mode", "none"]);
        }
        if let Some(w) = kde_writer() {
            kde_write(w, "ProxyType", "0");
            kde_notify();
        }
        Ok(())
    }

    pub fn get() -> Option<Current> {
        let mode = output("gsettings", &["get", GNOME, "mode"])?;
        let host = output("gsettings", &["get", "org.gnome.system.proxy.http", "host"])?;
        let port = output("gsettings", &["get", "org.gnome.system.proxy.http", "port"])?;
        Some(Current {
            enabled: mode.trim_matches('\'') == "manual",
            host: host.trim_matches('\'').to_string(),
            port: port.parse().unwrap_or(0),
        })
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    const NS: &str = "/usr/sbin/networksetup";
    /// (get, set, set state) for each proxy kind we touch.
    const KINDS: [(&str, &str, &str); 3] = [
        ("-getwebproxy", "-setwebproxy", "-setwebproxystate"),
        ("-getsecurewebproxy", "-setsecurewebproxy", "-setsecurewebproxystate"),
        ("-getsocksfirewallproxy", "-setsocksfirewallproxy", "-setsocksfirewallproxystate"),
    ];

    struct Service {
        name: String,
        proxies: Vec<Current>,
        bypass: Option<Vec<String>>,
    }

    #[derive(Default)]
    pub struct Snapshot(Vec<Service>);

    fn services() -> Vec<String> {
        output(NS, &["-listallnetworkservices"])
            .map(|s| {
                s.lines()
                    .skip(1) // "An asterisk (*) denotes that a network service is disabled."
                    .filter(|l| !l.starts_with('*') && !l.trim().is_empty())
                    .map(|l| l.trim().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn set_bypass(svc: &str, list: &[String]) {
        let mut args: Vec<&str> = vec!["-setproxybypassdomains", svc];
        if list.is_empty() {
            args.push("Empty"); // networksetup's keyword for "no entries"
        }
        args.extend(list.iter().map(|s| s.as_str()));
        run(NS, &args);
    }

    pub fn snapshot(port: u16) -> Snapshot {
        let list = services().into_iter().map(|name| {
            let proxies = KINDS
                .iter()
                .map(|(get, _, _)| {
                    let mut cur = output(NS, &[get, &name]).map(|o| parse_networksetup(&o)).unwrap_or_default();
                    if is_ours(&cur, port) {
                        cur.enabled = false;
                    }
                    cur
                })
                .collect();
            // With no entries it prints "There aren't any bypass domains set on …".
            let bypass = output(NS, &["-getproxybypassdomains", &name]).map(|o| {
                if o.starts_with("There aren") {
                    Vec::new()
                } else {
                    o.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
                }
            });
            Service { name, proxies, bypass }
        });
        Snapshot(list.collect())
    }

    pub fn restore(snap: &Snapshot) -> Result<(), String> {
        // Services that appeared in the meantime were never ours to begin with, but
        // a proxy set on them by a later `set` still has to go: switch all off first.
        clear()?;
        let present = services();
        let mut ok = true;
        for svc in snap.0.iter().filter(|s| present.contains(&s.name)) {
            for (cur, (_, set, state)) in svc.proxies.iter().zip(KINDS) {
                if cur.host.is_empty() {
                    continue;
                }
                ok &= run(NS, &[set, &svc.name, &cur.host, &cur.port.to_string()]);
                if !cur.enabled {
                    ok &= run(NS, &[state, &svc.name, "off"]); // setting a proxy also enables it
                }
            }
            if let Some(list) = &svc.bypass {
                set_bypass(&svc.name, list);
            }
        }
        if ok { Ok(()) } else { Err("networksetup did not accept the previous proxy settings".into()) }
    }

    pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
        let p = port.to_string();
        let list = services();
        if list.is_empty() {
            return Err("no network services found".into());
        }
        for svc in &list {
            for (_, set, _) in KINDS {
                run(NS, &[set, svc, host, &p]);
            }
            set_bypass(svc, bypass);
        }
        Ok(())
    }

    pub fn clear() -> Result<(), String> {
        for svc in services() {
            for (_, _, state) in KINDS {
                run(NS, &[state, &svc, "off"]);
            }
        }
        Ok(())
    }

    pub fn get() -> Option<Current> {
        for svc in services() {
            let cur = parse_networksetup(&output(NS, &["-getwebproxy", &svc])?);
            if cur.enabled {
                return Some(cur);
            }
        }
        Some(Current::default())
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use sysproxy::Sysproxy;
    use windows_sys::Win32::Networking::WinInet::{
        InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
    };
    use winreg::{enums, RegKey};

    const SUB_KEY: &str = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    /// Raw registry values: `ProxyServer` may be a host name or a per-protocol
    /// list ("http=…;https=…"), which the sysproxy crate cannot represent.
    #[derive(Default)]
    pub struct Snapshot {
        enable: u32,
        server: Option<String>,
        bypass: Option<String>,
    }

    pub fn snapshot(port: u16) -> Snapshot {
        let Ok(key) = RegKey::predef(enums::HKEY_CURRENT_USER).open_subkey_with_flags(SUB_KEY, enums::KEY_READ) else {
            return Snapshot::default();
        };
        let stale = get().is_some_and(|c| is_ours(&c, port));
        Snapshot {
            enable: if stale { 0 } else { key.get_value("ProxyEnable").unwrap_or(0) },
            server: key.get_value("ProxyServer").ok(),
            bypass: key.get_value("ProxyOverride").ok(),
        }
    }

    pub fn restore(snap: &Snapshot) -> Result<(), String> {
        let key = RegKey::predef(enums::HKEY_CURRENT_USER)
            .open_subkey_with_flags(SUB_KEY, enums::KEY_SET_VALUE)
            .map_err(|e| e.to_string())?;
        key.set_value("ProxyEnable", &snap.enable).map_err(|e| e.to_string())?;
        for (name, value) in [("ProxyServer", &snap.server), ("ProxyOverride", &snap.bypass)] {
            match value {
                Some(v) => key.set_value(name, v).map_err(|e| e.to_string())?,
                None => {
                    let _ = key.delete_value(name);
                }
            }
        }
        // Tell running programs to re-read the settings.
        unsafe {
            InternetSetOptionW(std::ptr::null(), INTERNET_OPTION_SETTINGS_CHANGED, std::ptr::null(), 0);
            InternetSetOptionW(std::ptr::null(), INTERNET_OPTION_REFRESH, std::ptr::null(), 0);
        }
        Ok(())
    }

    pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
        let mut list: Vec<String> = bypass.to_vec();
        if !list.iter().any(|s| s == "<local>") {
            list.push("<local>".into());
        }
        Sysproxy { enable: true, host: host.into(), port, bypass: list.join(";") }
            .set_system_proxy()
            .map_err(|e| e.to_string())
    }

    pub fn clear() -> Result<(), String> {
        let mut snap = snapshot(0);
        snap.enable = 0;
        restore(&snap)
    }

    pub fn get() -> Option<Current> {
        Sysproxy::get_system_proxy().ok().map(|s| Current { enabled: s.enable, host: s.host, port: s.port })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_address_globs() {
        assert_eq!(glob_to_cidr("10.*"), "10.0.0.0/8");
        assert_eq!(glob_to_cidr("192.168.*"), "192.168.0.0/16");
        assert_eq!(glob_to_cidr("192.168.1.*"), "192.168.1.0/24");
        for same in ["*.local", "localhost", "::1", "10.0.0.0/8", "300.*", "example.*"] {
            assert_eq!(glob_to_cidr(same), same);
        }
    }

    #[test]
    fn parses_networksetup() {
        let cur = parse_networksetup("Enabled: Yes\nServer: proxy.corp.example\nPort: 8080\nAuthenticated Proxy Enabled: 0\n");
        assert_eq!(cur, Current { enabled: true, host: "proxy.corp.example".into(), port: 8080 });
        assert!(!parse_networksetup("Enabled: No\nServer: \nPort: 0\n").enabled);
    }

    #[test]
    fn recognizes_our_own_leftovers() {
        let cur = |host: &str, port| Current { enabled: true, host: host.into(), port };
        assert!(is_ours(&cur("127.0.0.1", 2080), 2080));
        assert!(!is_ours(&cur("127.0.0.1", 8888), 2080));
        assert!(!is_ours(&cur("proxy.corp.example", 2080), 2080));
    }

    /// Runs against a throwaway settings backend, never the real desktop:
    /// `GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME=<tmp> cargo test -- --ignored`
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs gsettings and an isolated XDG_CONFIG_HOME"]
    fn puts_the_previous_proxy_back() {
        assert_eq!(std::env::var("GSETTINGS_BACKEND").as_deref(), Ok("keyfile"), "refusing to touch real settings");
        let gs = |args: &[&str]| output("gsettings", args).unwrap();
        let mode = || gs(&["get", "org.gnome.system.proxy", "mode"]);
        gs(&["set", "org.gnome.system.proxy.http", "host", "proxy.corp.example"]);
        gs(&["set", "org.gnome.system.proxy.http", "port", "3128"]);
        gs(&["set", "org.gnome.system.proxy", "ignore-hosts", "['intranet.example']"]);
        gs(&["set", "org.gnome.system.proxy", "mode", "auto"]);

        set("127.0.0.1", 2080, &["10.*".into()]).unwrap();
        set("127.0.0.1", 2081, &["10.*".into()]).unwrap(); // a second call must not re-snapshot
        assert_eq!(get(), Current { enabled: true, host: "127.0.0.1".into(), port: 2081 });
        assert_eq!(gs(&["get", "org.gnome.system.proxy", "ignore-hosts"]), "['10.0.0.0/8']");

        clear().unwrap();
        assert_eq!(mode(), "'auto'");
        assert_eq!(gs(&["get", "org.gnome.system.proxy.http", "host"]), "'proxy.corp.example'");
        assert_eq!(gs(&["get", "org.gnome.system.proxy.http", "port"]), "3128");
        assert_eq!(gs(&["get", "org.gnome.system.proxy", "ignore-hosts"]), "['intranet.example']");

        // Left over from a crash: must end up off, not "restored" to a dead port.
        set("127.0.0.1", 2080, &[]).unwrap();
        *saved() = None;
        set("127.0.0.1", 2080, &[]).unwrap();
        clear().unwrap();
        assert_eq!(mode(), "'none'");
    }
}

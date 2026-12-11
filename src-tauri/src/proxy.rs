//! System proxy management (HTTP + HTTPS + SOCKS pointing at the mixed inbound).

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

static SET_BY_US: AtomicBool = AtomicBool::new(false);

#[derive(serde::Serialize, Default)]
pub struct Current {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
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
    imp::set(host, port, bypass)?;
    SET_BY_US.store(true, Ordering::SeqCst);
    Ok(())
}

pub fn clear() -> Result<(), String> {
    let r = imp::clear();
    SET_BY_US.store(false, Ordering::SeqCst);
    r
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

#[cfg(target_os = "linux")]
mod imp {
    use super::*;

    fn which(bin: &str) -> bool {
        std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).any(|d| d.join(bin).is_file()))
            .unwrap_or(false)
    }

    fn kde_writer() -> Option<&'static str> {
        ["kwriteconfig6", "kwriteconfig5"].into_iter().find(|b| which(b))
    }

    fn kde_notify() {
        run("dbus-send", &["--type=signal", "/KIO/Scheduler", "org.kde.KIO.Scheduler.reparseSlaveConfiguration", "string:"]);
    }

    pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
        let mut ok = false;
        if which("gsettings") {
            let p = port.to_string();
            for scheme in ["http", "https", "socks"] {
                let key = format!("org.gnome.system.proxy.{scheme}");
                run("gsettings", &["set", &key, "host", host]);
                run("gsettings", &["set", &key, "port", &p]);
            }
            let list = format!(
                "[{}]",
                bypass.iter().map(|h| format!("'{}'", h.replace('\'', ""))).collect::<Vec<_>>().join(", ")
            );
            run("gsettings", &["set", "org.gnome.system.proxy", "ignore-hosts", &list]);
            ok |= run("gsettings", &["set", "org.gnome.system.proxy", "mode", "manual"]);
        }
        if let Some(w) = kde_writer() {
            let rc = ["--file", "kioslaverc", "--group", "Proxy Settings"];
            let http = format!("http://{host} {port}");
            let socks = format!("socks://{host} {port}");
            for (key, val) in [("httpProxy", http.as_str()), ("httpsProxy", http.as_str()), ("socksProxy", socks.as_str())] {
                run(w, &[rc[0], rc[1], rc[2], rc[3], "--key", key, val]);
            }
            run(w, &[rc[0], rc[1], rc[2], rc[3], "--key", "NoProxyFor", &bypass.join(",")]);
            ok |= run(w, &[rc[0], rc[1], rc[2], rc[3], "--key", "ProxyType", "1"]);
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
            run("gsettings", &["set", "org.gnome.system.proxy", "mode", "none"]);
        }
        if let Some(w) = kde_writer() {
            run(w, &["--file", "kioslaverc", "--group", "Proxy Settings", "--key", "ProxyType", "0"]);
            kde_notify();
        }
        Ok(())
    }

    pub fn get() -> Option<Current> {
        let mode = output("gsettings", &["get", "org.gnome.system.proxy", "mode"])?;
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

    pub fn set(host: &str, port: u16, bypass: &[String]) -> Result<(), String> {
        let p = port.to_string();
        let list = services();
        if list.is_empty() {
            return Err("no network services found".into());
        }
        for svc in &list {
            run(NS, &["-setwebproxy", svc, host, &p]);
            run(NS, &["-setsecurewebproxy", svc, host, &p]);
            run(NS, &["-setsocksfirewallproxy", svc, host, &p]);
            let mut args: Vec<&str> = vec!["-setproxybypassdomains", svc];
            args.extend(bypass.iter().map(|s| s.as_str()));
            run(NS, &args);
        }
        Ok(())
    }

    pub fn clear() -> Result<(), String> {
        for svc in services() {
            run(NS, &["-setwebproxystate", &svc, "off"]);
            run(NS, &["-setsecurewebproxystate", &svc, "off"]);
            run(NS, &["-setsocksfirewallproxystate", &svc, "off"]);
        }
        Ok(())
    }

    pub fn get() -> Option<Current> {
        for svc in services() {
            let out = output(NS, &["-getwebproxy", &svc])?;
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
        let mut cur = Sysproxy::get_system_proxy().unwrap_or(Sysproxy {
            enable: false,
            host: String::new(),
            port: 0,
            bypass: String::new(),
        });
        cur.enable = false;
        cur.set_system_proxy().map_err(|e| e.to_string())
    }

    pub fn get() -> Option<Current> {
        let _ = output; // unused on Windows
        Sysproxy::get_system_proxy().ok().map(|s| Current { enabled: s.enable, host: s.host, port: s.port })
    }
}

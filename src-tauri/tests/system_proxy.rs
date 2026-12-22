//! Changes the real system proxy of this machine, so it is ignored by default and refuses to
//! run without TACHYON_TEST_SYSTEM_PROXY=1. CI does that on throwaway Windows and macOS
//! machines. Linux has the same test in src/proxy.rs, on an isolated settings backend.
#![cfg(any(windows, target_os = "macos"))]

#[allow(dead_code)]
#[path = "../src/proxy.rs"]
mod proxy;

use std::process::Command;

fn run(cmd: &str, args: &[&str]) -> String {
    let out = Command::new(cmd).args(args).output().unwrap();
    assert!(out.status.success(), "{cmd} {args:?}: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
#[ignore = "changes the real system proxy"]
fn puts_the_previous_proxy_back() {
    assert_eq!(std::env::var("TACHYON_TEST_SYSTEM_PROXY").as_deref(), Ok("1"), "refusing to touch real settings");
    prepare();
    let before = state();
    assert!(before.contains("proxy.corp.example"), "{before}");

    proxy::set("127.0.0.1", 2080, &["10.*".into(), "localhost".into()]).unwrap();
    proxy::set("127.0.0.1", 2081, &["10.*".into(), "localhost".into()]).unwrap(); // must not re-snapshot
    let cur = proxy::get();
    assert!(cur.enabled && cur.host == "127.0.0.1" && cur.port == 2081, "{}", state());
    assert!(state().contains("10.*") && !state().contains("proxy.corp.example"), "{}", state());

    proxy::clear().unwrap();
    assert_eq!(state(), before);
}

#[cfg(windows)]
const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

#[cfg(windows)]
fn prepare() {
    run("reg", &["add", KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f"]);
    run("reg", &["add", KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", "http=proxy.corp.example:3128;https=proxy.corp.example:3129", "/f"]);
    run("reg", &["add", KEY, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", "intranet.example;<local>", "/f"]);
}

/// The proxy values only: Windows keeps unrelated ones in the same key.
#[cfg(windows)]
fn state() -> String {
    let all = run("reg", &["query", KEY]);
    let mut lines: Vec<_> = all.lines().map(str::trim).filter(|l| l.starts_with("Proxy") || l.starts_with("AutoConfigURL")).collect();
    lines.sort_unstable();
    lines.join("\n")
}

#[cfg(target_os = "macos")]
fn service() -> String {
    let list = run("networksetup", &["-listallnetworkservices"]);
    list.lines().skip(1).find(|l| !l.starts_with('*')).unwrap().to_string()
}

#[cfg(target_os = "macos")]
fn prepare() {
    let s = service();
    run("networksetup", &["-setwebproxy", &s, "proxy.corp.example", "3128"]);
    run("networksetup", &["-setsecurewebproxy", &s, "proxy.corp.example", "3129"]);
    run("networksetup", &["-setsocksfirewallproxy", &s, "socks.corp.example", "1080"]);
    run("networksetup", &["-setsocksfirewallproxystate", &s, "off"]);
    run("networksetup", &["-setproxybypassdomains", &s, "intranet.example", "*.local"]);
}

#[cfg(target_os = "macos")]
fn state() -> String {
    let s = service();
    ["-getwebproxy", "-getsecurewebproxy", "-getsocksfirewallproxy", "-getproxybypassdomains"].map(|q| run("networksetup", &[q, &s])).join("\n--\n")
}

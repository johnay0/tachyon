// Thin bridge to the Rust shell. When the page runs in a plain browser (UI
// preview / screenshots) a small in-memory mock stands in for the shell.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { SINGBOX_VERSION } from "./presets";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface Paths {
  data: string;
  core: string;
  os: "windows" | "macos" | "linux" | string;
  arch: string;
}

export interface TunStatus {
  granted: boolean;
  method: "setcap" | "setuid" | "admin" | "none";
  elevated: boolean;
}

export interface TrayInfo {
  connected: boolean;
  sysproxy: boolean;
  tun: boolean;
  mode: string;
  tooltip: string;
}

export interface TrayLabels {
  show: string;
  connect: string;
  disconnect: string;
  sysproxy: string;
  tun: string;
  mode: string;
  rule: string;
  global: string;
  direct: string;
  quit: string;
  status: string;
}

type Handler<T> = (payload: T) => void;
const mockListeners = new Map<string, Set<Handler<any>>>();
const mockEmit = (event: string, payload: any) => mockListeners.get(event)?.forEach((h) => h(payload));

async function mock(cmd: string, args: any): Promise<any> {
  switch (cmd) {
    case "store_read":
      return { data: localStorage.getItem(`tachyon:${args.name}`), recovered: false };
    case "store_write":
      localStorage.setItem(`tachyon:${args.name}`, args.data);
      return;
    case "app_paths":
      return { data: "~/.local/share/tachyon", core: "sing-box", os: navigator.platform.toLowerCase().includes("mac") ? "macos" : "linux", arch: "x86_64" };
    case "core_version":
      return SINGBOX_VERSION;
    case "random_port":
      return 9090;
    case "port_free":
      return true;
    case "core_start":
      setTimeout(() => mockEmit("core-log", { kind: "main", id: 1, lines: ["INFO[0000] sing-box started (preview mode)"] }), 50);
      return 1;
    case "tester_start":
      return 2;
    case "tun_status":
      return { granted: true, method: "setcap", elevated: false };
    case "sysproxy_get":
      return { enabled: false, host: "", port: 0 };
    case "rules_list":
      return [];
    default:
      return null;
  }
}

export function invoke<T = any>(cmd: string, args?: Record<string, any>): Promise<T> {
  return isTauri ? tauriInvoke<T>(cmd, args) : (mock(cmd, args ?? {}) as Promise<T>);
}

export async function listen<T>(event: string, handler: Handler<T>): Promise<UnlistenFn> {
  if (isTauri) return tauriListen<T>(event, (e) => handler(e.payload));
  const set = mockListeners.get(event) ?? new Set();
  set.add(handler);
  mockListeners.set(event, set);
  return () => set.delete(handler);
}

export const native = {
  coreStart: (config: string, tun: boolean) => invoke<number>("core_start", { config, tun }),
  /** Stops the given run only; without an id, whatever is running. */
  coreStop: (id?: number) => invoke<void>("core_stop", { id: id ?? null }),
  testerStart: (config: string) => invoke<number>("tester_start", { config }),
  testerStop: (id?: number) => invoke<void>("tester_stop", { id: id ?? null }),
  coreVersion: () => invoke<string>("core_version"),
  coreCheck: (config: string) => invoke<void>("core_check", { config }),
  storeRead: (name: string) => invoke<{ data: string | null; recovered: boolean } | null>("store_read", { name }),
  storeWrite: (name: string, data: string) => invoke<void>("store_write", { name, data }),
  paths: () => invoke<Paths>("app_paths"),
  portFree: (port: number) => invoke<boolean>("port_free", { port }),
  randomPort: () => invoke<number>("random_port"),
  sysproxySet: (host: string, port: number, bypass: string[]) => invoke<void>("sysproxy_set", { host, port, bypass }),
  sysproxyClear: () => invoke<void>("sysproxy_clear"),
  sysproxyGet: () => invoke<{ enabled: boolean; host: string; port: number }>("sysproxy_get"),
  tunStatus: () => invoke<TunStatus>("tun_status"),
  tunGrant: () => invoke<void>("tun_grant"),
  setCloseToTray: (value: boolean) => invoke<void>("set_close_to_tray", { value }),
  windowReady: (show: boolean) => invoke<void>("window_ready", { show }),
  windowShow: () => invoke<void>("window_show"),
  trayUpdate: (info: TrayInfo, labels: TrayLabels) => invoke<void>("tray_update", { info, labels }),
  rulesDownload: (url: string, tag: string, proxy: string | null) => invoke<number>("rules_download", { url, tag, proxy }),
  rulesList: () => invoke<{ tag: string; size: number; modified: number; path: string }[]>("rules_list"),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
};

/** HTTP that bypasses CORS (Rust side) with optional proxy. Falls back to window.fetch. */
export async function httpFetch(url: string, init: RequestInit & { proxy?: string; timeout?: number } = {}): Promise<Response> {
  const { proxy, timeout = 20000, ...rest } = init;
  if (!isTauri) return fetch(url, { ...rest, signal: AbortSignal.timeout(timeout) });
  const { fetch: tfetch } = await import("@tauri-apps/plugin-http");
  return tfetch(url, {
    ...rest,
    signal: AbortSignal.timeout(timeout),
    connectTimeout: Math.min(timeout, 15000),
    ...(proxy ? { proxy: { all: proxy } } : {}),
  } as any);
}

export async function clipboardRead(): Promise<string> {
  if (isTauri) {
    const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
    return (await readText()) ?? "";
  }
  return navigator.clipboard.readText();
}

export async function clipboardWrite(text: string): Promise<void> {
  if (isTauri) {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    return writeText(text);
  }
  return navigator.clipboard.writeText(text);
}

export async function openUrl(url: string) {
  if (isTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    return openUrl(url);
  }
  window.open(url, "_blank");
}

export async function openPath(path: string) {
  if (isTauri) {
    const { openPath } = await import("@tauri-apps/plugin-opener");
    return openPath(path);
  }
}

export async function windowAction(action: "minimize" | "maximize" | "close" | "drag") {
  if (!isTauri) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  if (action === "minimize") return w.minimize();
  if (action === "maximize") return w.toggleMaximize();
  if (action === "close") return w.close();
  if (action === "drag") return w.startDragging();
}

export async function autostart(enable?: boolean): Promise<boolean> {
  if (!isTauri) return false;
  const a = await import("@tauri-apps/plugin-autostart");
  if (enable === true) await a.enable();
  if (enable === false) await a.disable();
  return a.isEnabled();
}

export async function pickFile(): Promise<string | null> {
  if (!isTauri) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const r = await open({ multiple: false, directory: false });
  return typeof r === "string" ? r : null;
}

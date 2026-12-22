import { createEffect, createSignal, Match, onMount, Show, Switch as Sw, lazy, Suspense } from "solid-js";
import { Icon } from "./components/Icon";
import { ConfirmHost, MenuHost, modalOpen, Toasts } from "./components/ui";
import { TunDialog } from "./components/TunDialog";
import { connections, pendingRestart, platform, settings, speed, status, coreVersion } from "./lib/store";
import { page, setPage, type Page } from "./lib/ui";
import { isRtl, t } from "./lib/i18n";
import { formatSpeed } from "./lib/util";
import { importFromClipboard, restart } from "./lib/engine";
import { installUpdate, updateProgress, updateReady } from "./lib/updater";
import { isTauri, windowAction } from "./lib/native";
import { APP_VERSION } from "./lib/presets";
import Home from "./pages/Home";
import Profiles from "./pages/Profiles";
import logo from "../assets/logo.svg";

const Routing = lazy(() => import("./pages/Routing"));
const Connections = lazy(() => import("./pages/Connections"));
const Logs = lazy(() => import("./pages/Logs"));
const Settings = lazy(() => import("./pages/Settings"));

const NAV: { id: Page; icon: string; label: string }[] = [
  { id: "home", icon: "gauge", label: "Dashboard" },
  { id: "profiles", icon: "servers", label: "Servers" },
  { id: "routing", icon: "route", label: "Routing" },
  { id: "connections", icon: "activity", label: "Connections" },
  { id: "logs", icon: "terminal", label: "Logs" },
  { id: "settings", icon: "settings", label: "Settings" },
];

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function applyTheme(theme: string, accent: string) {
  const root = document.documentElement;
  const sys = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  const resolved = theme === "system" ? sys : theme;
  root.dataset.theme = resolved;
  try {
    localStorage.setItem("tachyon:theme", resolved); // read before the first paint
  } catch {}
  const [r, g, b] = hexToRgb(accent);
  const mix = (c: number, to: number, k: number) => Math.round(c + (to - c) * k);
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-soft", `rgba(${r},${g},${b},${resolved === "light" ? 0.11 : 0.14})`);
  root.style.setProperty("--accent-glow", `rgba(${r},${g},${b},0.45)`);
  root.style.setProperty("--accent-line", `rgba(${r},${g},${b},0.5)`);
  root.style.setProperty("--accent-mid", `rgb(${mix(r, 255, 0.28)},${mix(g, 255, 0.28)},${mix(b, 255, 0.28)})`);
  root.style.setProperty("--accent-deep", `rgb(${mix(r, 0, 0.35)},${mix(g, 0, 0.35)},${mix(b, 0, 0.35)})`);
  return resolved;
}

export const [resolvedTheme, setResolvedTheme] = createSignal("dark");

export default function App() {
  createEffect(() => setResolvedTheme(applyTheme(settings.theme, settings.accent)));
  createEffect(() => {
    document.documentElement.dir = isRtl() ? "rtl" : "ltr";
    document.documentElement.lang = settings.lang;
  });
  onMount(() => {
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => setResolvedTheme(applyTheme(settings.theme, settings.accent)));
    // Ctrl/Cmd + 1…6 pages, V import from anywhere, F search. `code` rather than `key`
    // for letters, so they work on Cyrillic and Persian layouts too.
    window.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || modalOpen()) return;
      const typing = !!(e.target as HTMLElement | null)?.closest?.("input, textarea, select");
      if (e.key >= "1" && e.key <= "6") setPage(NAV[parseInt(e.key, 10) - 1].id);
      else if (e.code === "KeyV" && !typing) void importFromClipboard();
      else if (e.code === "KeyF") document.querySelector<HTMLInputElement>(".search input")?.focus();
      else return;
      e.preventDefault();
    });
    // no browser context menu outside inputs
    window.addEventListener("contextmenu", (e) => {
      const el = e.target as HTMLElement;
      if (!el.closest("input, textarea, .selectable, .logs")) e.preventDefault();
    });
  });

  const dotClass = () => ({ running: "on", starting: "busy", stopping: "busy", error: "err", idle: "" })[status()];
  const showControls = () => isTauri && platform() !== "macos";

  return (
    <div class={`app platform-${platform()}`}>
      <aside class="sidebar">
        <div class="brand" data-tauri-drag-region>
          <img src={logo} alt="" draggable={false} />
          <span class="brand-name">Tachyon</span>
          <span class="brand-ver">{APP_VERSION}</span>
        </div>
        <nav class="nav">
          {NAV.map((n) => (
            <button class="nav-item" classList={{ active: page() === n.id }} onClick={() => setPage(n.id)}>
              <Icon name={n.icon} size={18} />
              {t(n.label)}
              <Show when={n.id === "connections" && status() === "running" && connections().length > 0}>
                <span class="badge">{connections().length}</span>
              </Show>
            </button>
          ))}
        </nav>
        <div class="side-foot">
          <div class="mini-status">
            <div class="mini-row">
              <span class="row" style={{ gap: "8px" }}>
                <span class={`dot ${dotClass()}`} />
                <span style={{ "font-weight": 600 }}>
                  {status() === "running" ? t("Connected") : status() === "starting" ? t("Connecting…") : status() === "error" ? t("Error") : t("Offline")}
                </span>
              </span>
              <span class="faint" style={{ "font-size": "11px" }}>
                {settings.tun ? "TUN" : settings.systemProxy ? t("Proxy") : t("Manual")}
              </span>
            </div>
            <div class="mini-row">
              <span class="mini-speed" style={{ color: "var(--down)" }}>
                <Icon name="arrowDown" size={13} stroke={2.5} />
                {formatSpeed(speed().down)}
              </span>
              <span class="mini-speed" style={{ color: "var(--up)" }}>
                <Icon name="arrowUp" size={13} stroke={2.5} />
                {formatSpeed(speed().up)}
              </span>
            </div>
          </div>
          <div class="faint" style={{ "font-size": "11px", padding: "0 6px" }}>
            sing-box {coreVersion() || "…"}
          </div>
        </div>
      </aside>
      <div class="main">
        <header class="titlebar" data-tauri-drag-region>
          <div class="drag" data-tauri-drag-region />
          <Show when={updateReady()}>
            <button class="pill-btn accent" onClick={() => installUpdate()} disabled={updateProgress() !== null}>
              <Icon name="download" size={13} stroke={2.5} />
              {updateProgress() !== null ? `${t("Downloading update…")} ${updateProgress()}%` : `${t("Update to")} ${updateReady()}`}
            </button>
          </Show>
          <Show when={pendingRestart()}>
            <button class="pill-btn" onClick={() => restart()}>
              <Icon name="refresh" size={13} stroke={2.5} />
              {t("Restart to apply changes")}
            </button>
          </Show>
          <Show when={showControls()}>
            <div class="win-controls">
              <button class="win-btn" onClick={() => windowAction("minimize")} aria-label={t("Minimize")}>
                <Icon name="minus" size={15} />
              </button>
              <button class="win-btn" onClick={() => windowAction("maximize")} aria-label={t("Maximize")}>
                <Icon name="square" size={12} />
              </button>
              <button class="win-btn close" onClick={() => windowAction("close")} aria-label={t("Close")}>
                <Icon name="x" size={16} />
              </button>
            </div>
          </Show>
        </header>
        <Suspense>
          <Sw>
            <Match when={page() === "home"}>
              <Home />
            </Match>
            <Match when={page() === "profiles"}>
              <Profiles />
            </Match>
            <Match when={page() === "routing"}>
              <Routing />
            </Match>
            <Match when={page() === "connections"}>
              <Connections />
            </Match>
            <Match when={page() === "logs"}>
              <Logs />
            </Match>
            <Match when={page() === "settings"}>
              <Settings />
            </Match>
          </Sw>
        </Suspense>
      </div>
      <Toasts />
      <ConfirmHost />
      <MenuHost />
      <TunDialog />
    </div>
  );
}

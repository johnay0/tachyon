import { createResource, createSignal, For } from "solid-js";
import { Icon } from "../components/Icon";
import { NumberInput, Seg, Setting, Switch } from "../components/ui";
import { coreVersion, dataDir, platform, setSettings, settings, status } from "../lib/store";
import { ACCENTS, APP_VERSION, DEFAULT_SETTINGS, UA_PRESETS } from "../lib/presets";
import { LANGS, t } from "../lib/i18n";
import { autostart, clipboardWrite, isTauri, native, openPath, openUrl } from "../lib/native";
import { buildCurrent, proxyUrl, setAutoSelect, setBypass } from "../lib/engine";
import { checkForUpdate, updateProgress } from "../lib/updater";
import { toast } from "../lib/ui";
import { splitList } from "../lib/util";

export const REPO_URL = "https://github.com/johnay0/tachyon";

export default function Settings() {
  const [auto, { mutate: setAuto }] = createResource(() => autostart().catch(() => false));
  const [checking, setChecking] = createSignal(false);

  const copyConfig = async () => {
    try {
      const config = buildCurrent({ port: 9090, secret: "<secret>" });
      await clipboardWrite(JSON.stringify(config, null, 2));
      toast("success", t("Generated config copied"), t("Paste it into a file to inspect or run it with sing-box directly."));
    } catch (e: any) {
      toast("error", t("Could not build config"), String(e?.message ?? e));
    }
  };

  const copyShellCommand = async () => {
    const url = proxyUrl();
    await clipboardWrite(
      platform() === "windows"
        ? `$env:HTTP_PROXY="${url}"; $env:HTTPS_PROXY="${url}"`
        : `export http_proxy="${url}" https_proxy="${url}" all_proxy="${url.replace(/^http/, "socks5h")}"`,
    );
    toast("success", t("Copied to clipboard"), t("Paste it into a terminal to send its programs through the proxy."));
  };
  const open = (p: Promise<unknown>) => p.catch((e) => toast("error", t("Could not open it"), String(e?.message ?? e)));

  return (
    <div class="content fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Settings")}</h1>
          <div class="page-sub">{status() === "running" ? t("Changes to proxy, TUN and core settings apply after a restart.") : t("Everything is saved automatically.")}</div>
        </div>
      </div>

      <div class="settings-grid">
        <div class="col" style={{ gap: "16px" }}>
          <div class="card">
            <div class="card-title">
              <Icon name="sparkles" size={14} />
              {t("Appearance")}
            </div>
            <Setting wide title={t("Theme")}>
              <Seg
                value={settings.theme}
                onChange={(v) => setSettings({ theme: v })}
                options={[
                  { value: "dark", label: t("Dark"), icon: "moon" },
                  { value: "light", label: t("Light"), icon: "sun" },
                  { value: "system", label: t("Auto"), icon: "monitor" },
                ]}
              />
            </Setting>
            <Setting wide title={t("Accent")}>
              <div class="swatches">
                <For each={ACCENTS}>
                  {(c) => <button class="swatch" classList={{ on: settings.accent === c }} style={{ background: c, color: c }} onClick={() => setSettings({ accent: c })} aria-label={c} />}
                </For>
              </div>
            </Setting>
            <Setting title={t("Language")}>
              <select class="select" style={{ width: "160px" }} value={settings.lang} onChange={(e) => setSettings({ lang: e.currentTarget.value })}>
                <For each={LANGS}>{(l) => <option value={l.id}>{l.label}</option>}</For>
              </select>
            </Setting>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="power" size={14} />
              {t("Startup & window")}
            </div>
            <Setting title={t("Launch at login")} desc={t("Starts quietly in the tray")}>
              <Switch
                on={!!auto()}
                disabled={!isTauri}
                onChange={async (v) => {
                  try {
                    setAuto(await autostart(v));
                  } catch (e) {
                    toast("error", t("Could not change autostart"), String(e));
                  }
                }}
              />
            </Setting>
            <Setting title={t("Connect on launch")}>
              <Switch on={settings.autoConnect} onChange={(v) => setSettings({ autoConnect: v })} />
            </Setting>
            <Setting title={t("Start minimized")} desc={t("Open to the tray instead of a window")}>
              <Switch on={settings.startMinimized} onChange={(v) => setSettings({ startMinimized: v })} />
            </Setting>
            <Setting title={t("Close button hides to tray")} desc={t("Quit from the tray menu")}>
              <Switch
                on={settings.closeToTray}
                onChange={(v) => {
                  setSettings({ closeToTray: v });
                  native.setCloseToTray(v).catch(() => {});
                }}
              />
            </Setting>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="zap" size={14} />
              {t("Latency test")}
            </div>
            <div class="field" style={{ "margin-bottom": "6px" }}>
              <label>{t("Test URL")}</label>
              <input class="input mono" value={settings.testUrl} onChange={(e) => setSettings({ testUrl: e.currentTarget.value.trim() || DEFAULT_SETTINGS.testUrl }, true)} />
            </div>
            <Setting title={t("Timeout (ms)")}>
              <NumberInput value={settings.testTimeout} min={500} max={30000} onChange={(v) => setSettings({ testTimeout: v })} />
            </Setting>
            <Setting title={t("Parallel tests")}>
              <NumberInput value={settings.testConcurrency} min={1} max={128} onChange={(v) => setSettings({ testConcurrency: v })} />
            </Setting>
            <Setting title={t("Auto option")} desc={t("Adds “Auto” — always the fastest server of the group")}>
              <Switch on={settings.autoSelect} onChange={setAutoSelect} />
            </Setting>
            <Setting title={t("Drop connections on switch")} desc={t("Existing connections move to the new server immediately")}>
              <Switch on={settings.closeOnSwitch} onChange={(v) => setSettings({ closeOnSwitch: v }, true)} />
            </Setting>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="link" size={14} />
              {t("Subscriptions")}
            </div>
            <div class="field" style={{ "margin-bottom": "6px" }}>
              <label>{t("Default User-Agent")}</label>
              <input class="input" list="ua-list" value={settings.subUA} onChange={(e) => setSettings({ subUA: e.currentTarget.value.trim() || DEFAULT_SETTINGS.subUA })} />
              <datalist id="ua-list">
                <For each={UA_PRESETS}>{(u) => <option value={u} />}</For>
              </datalist>
            </div>
            <Setting title={t("Update through the proxy")} desc={t("When connected, fetch subscriptions via the active server")}>
              <Switch on={settings.subUpdateViaProxy} onChange={(v) => setSettings({ subUpdateViaProxy: v })} />
            </Setting>
          </div>
        </div>

        <div class="col" style={{ gap: "16px" }}>
          <div class="card">
            <div class="card-title">
              <Icon name="monitor" size={14} />
              {t("Local proxy")}
            </div>
            <Setting title={t("Mixed port")} desc={t("HTTP + SOCKS5 on one port")}>
              <NumberInput value={settings.mixedPort} min={1} max={65535} onChange={(v) => setSettings({ mixedPort: v }, true)} />
            </Setting>
            <Setting title={t("Allow LAN connections")} desc={t("Let other devices use this proxy")}>
              <Switch on={settings.allowLan} onChange={(v) => setSettings({ allowLan: v }, true)} />
            </Setting>
            <Setting wide title={t("Authentication")} desc={t("Optional username and password")}>
              <input class="input" style={{ width: "110px" }} placeholder={t("user")} value={settings.authUser} onChange={(e) => setSettings({ authUser: e.currentTarget.value.trim() }, true)} />
              <input class="input" style={{ width: "110px" }} placeholder={t("password")} value={settings.authPass} onChange={(e) => setSettings({ authPass: e.currentTarget.value }, true)} />
            </Setting>
            <div class="field" style={{ "margin-top": "10px" }}>
              <label>{t("System proxy bypass")}</label>
              <input class="input mono" value={settings.bypass.join(", ")} onChange={(e) => setBypass(splitList(e.currentTarget.value))} />
            </div>
            <div class="row wrap" style={{ "margin-top": "12px" }}>
              <button class="btn sm" onClick={copyShellCommand}>
                <Icon name="terminal" size={14} />
                {t("Copy terminal command")}
              </button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="shield" size={14} />
              {t("TUN mode")}
            </div>
            <Setting wide title={t("Network stack")} desc={t("Mixed: system TCP + gVisor UDP. Use gVisor if others misbehave.")}>
              <Seg
                value={settings.tunStack}
                onChange={(v) => setSettings({ tunStack: v }, true)}
                options={[
                  { value: "mixed", label: "Mixed" },
                  { value: "system", label: "System" },
                  { value: "gvisor", label: "gVisor" },
                ]}
              />
            </Setting>
            <Setting title="MTU">
              <NumberInput value={settings.tunMtu} min={1280} max={65535} onChange={(v) => setSettings({ tunMtu: v }, true)} />
            </Setting>
            <Setting title={t("Strict route")} desc={t("Prevent leaks by forcing all traffic through TUN")}>
              <Switch on={settings.tunStrictRoute} onChange={(v) => setSettings({ tunStrictRoute: v }, true)} />
            </Setting>
            <Setting title="IPv6">
              <Switch on={settings.tunIpv6} onChange={(v) => setSettings({ tunIpv6: v }, true)} />
            </Setting>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="cpu" size={14} />
              {t("Core")}
            </div>
            <Setting title={t("Protocol sniffing")} desc={t("Recover domains from TLS/HTTP/QUIC for better routing")}>
              <Switch on={settings.sniff} onChange={(v) => setSettings({ sniff: v }, true)} />
            </Setting>
            <Setting title={t("Log level")}>
              <select class="select" style={{ width: "120px" }} value={settings.logLevel} onChange={(e) => setSettings({ logLevel: e.currentTarget.value as any }, true)}>
                <For each={["trace", "debug", "info", "warn", "error"]}>{(l) => <option value={l}>{l}</option>}</For>
              </select>
            </Setting>
            <div class="row wrap" style={{ "margin-top": "12px", gap: "8px" }}>
              <button class="btn sm" onClick={copyConfig}>
                <Icon name="file" size={14} />
                {t("Copy generated config")}
              </button>
              <button class="btn sm" disabled={!isTauri} onClick={() => open(openPath(dataDir()))}>
                <Icon name="folder" size={14} />
                {t("Open data folder")}
              </button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">
              <Icon name="info" size={14} />
              {t("About")}
            </div>
            <div class="row" style={{ gap: "14px", "align-items": "flex-start" }}>
              <div class="grow">
                <div style={{ "font-weight": 700, "font-size": "15px" }}>Tachyon {APP_VERSION}</div>
                <div class="faint" style={{ "font-size": "12px", "margin-top": "2px" }}>
                  sing-box {coreVersion() || "?"} · {platform()}
                </div>
                <div class="faint" style={{ "font-size": "12px", "margin-top": "6px" }}>
                  {t("Powered by the official, unmodified sing-box core. Inspired by Throne.")}
                </div>
              </div>
            </div>
            <div class="row wrap" style={{ "margin-top": "12px", gap: "8px" }}>
              <button
                class="btn sm primary"
                disabled={checking() || updateProgress() !== null || !isTauri}
                onClick={async () => {
                  setChecking(true);
                  await checkForUpdate(false);
                  setChecking(false);
                }}
              >
                <Icon name="refresh" size={14} class={checking() ? "spin" : ""} />
                {updateProgress() !== null ? `${t("Downloading update…")} ${updateProgress()}%` : t("Check for updates")}
              </button>
              <button class="btn sm" onClick={() => open(openUrl(REPO_URL))}>
                <Icon name="github" size={14} />
                GitHub
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

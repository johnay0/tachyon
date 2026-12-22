import { createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { Seg, Switch, Latency } from "../components/ui";
import { TrafficChart } from "../components/Chart";
import {
  autoNow, connections, exitInfo, exitLoading, findProfile, groupOfProfile, history, isAuto, lastError, memory, runningInbound, runningTun,
  selectedProfile, settings, speed, startedAt, status, testing, totals,
} from "../lib/store";
import { connect, profileName, refreshExitInfo, setMode, setSystemProxy, setTun, testProfiles, toggle } from "../lib/engine";
import { setPage } from "../lib/ui";
import { t } from "../lib/i18n";
import { flagEmoji, formatBytes, formatDuration, formatSpeed, nameFlag } from "../lib/util";
import { PROTOCOL_LABEL, describe } from "../lib/links";
import { resolvedTheme } from "../App";

export default function Home() {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));

  const p = selectedProfile;
  const flagOf = (name: string) => nameFlag(name);
  /** The real server behind the selection: Auto resolves to whatever it uses right now. */
  const actual = () => (isAuto(settings.selectedProfile) ? findProfile(autoNow()) : p());
  const running = () => status() === "running";
  const busy = () => status() === "starting" || status() === "stopping";

  const statusText = () =>
    ({
      running: t("Connected"),
      starting: t("Connecting…"),
      stopping: t("Disconnecting…"),
      error: t("Connection failed"),
      idle: t("Not connected"),
    })[status()];

  return (
    <div class="content fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Dashboard")}</h1>
          <div class="page-sub">{running() ? `${t("Routing")}: ${t(settings.mode === "rule" ? "Rule-based" : settings.mode === "global" ? "Global" : "Direct")} · ${runningTun() ? "TUN" : t("Mixed proxy")} 127.0.0.1:${runningInbound()?.port ?? settings.mixedPort}` : t("Fast, private, under your control.")}</div>
        </div>
      </div>
      <div class="home">
        <div class="card hero" classList={{ on: running() }}>
          <button
            class="power"
            classList={{ on: running(), busy: busy() }}
            onClick={() => toggle()}
            aria-label={running() ? t("Disconnect") : t("Connect")}
            disabled={status() === "stopping"}
          >
            <span class="ring" />
            <span class="ring live" />
            <span class="disc" />
            <Icon name="power" size={46} stroke={2.2} />
          </button>
          <div class="status-line">
            <div class="status-big">{statusText()}</div>
            <div class="status-small">
              <Show
                when={running()}
                fallback={
                  <Show when={status() === "error" && lastError()} fallback={<span>{t("Click to connect")}</span>}>
                    <span style={{ color: "var(--err)" }} class="ellipsis" title={lastError()}>
                      {lastError().slice(0, 90)}
                    </span>
                  </Show>
                }
              >
                {formatDuration(now() - startedAt())}
              </Show>
            </div>
          </div>

          <Show
            when={p()}
            fallback={
              <button class="current" onClick={() => setPage("profiles")}>
                <div class="flag">
                  <Icon name="plus" size={18} />
                </div>
                <div class="grow">
                  <div style={{ "font-weight": 600 }}>{t("Add your first server")}</div>
                  <div class="faint" style={{ "font-size": "12px" }}>
                    {t("Paste a share link or a subscription URL")}
                  </div>
                </div>
                <Icon name="chevronRight" size={16} class="faint" />
              </button>
            }
          >
            {(prof) => (
              <button class="current" onClick={() => setPage("profiles")}>
                <div class="flag">{flagOf(actual()?.name ?? "") ?? <Icon name={isAuto(prof().id) ? "zap" : "globe"} size={18} />}</div>
                <div class="grow" style={{ "min-width": 0 }}>
                  <div class="ellipsis" style={{ "font-weight": 600 }}>
                    {isAuto(prof().id)
                      ? `${t("Auto")}${actual() ? ` · ${actual()!.name.replace(flagOf(actual()!.name) ?? "", "").trim()}` : ""}`
                      : profileName(prof().id).replace(flagOf(prof().name) ?? "", "").trim()}
                  </div>
                  <div class="row" style={{ gap: "6px", "margin-top": "3px" }}>
                    <Show when={actual()}>
                      {(a) => (
                        <>
                          <span class="badge accent">{PROTOCOL_LABEL[a().outbound.type] ?? a().outbound.type}</span>
                          <For each={describe(a().outbound).slice(0, 2)}>{(d) => <span class="badge">{d}</span>}</For>
                        </>
                      )}
                    </Show>
                    <span class="faint ellipsis" style={{ "font-size": "11.5px" }}>
                      {groupOfProfile(prof().id)?.name}
                    </span>
                  </div>
                </div>
                <Show when={actual()}>
                  {(a) => (
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        testProfiles([a().id]);
                      }}
                      title={t("Test latency")}
                    >
                      <Latency value={a().latency} testing={testing().has(a().id)} />
                    </span>
                  )}
                </Show>
              </button>
            )}
          </Show>

          <Seg
            value={settings.mode}
            onChange={(m) => setMode(m)}
            options={[
              { value: "rule", label: t("Rule"), icon: "route" },
              { value: "global", label: t("Global"), icon: "globe" },
              { value: "direct", label: t("Direct"), icon: "arrowRight" },
            ]}
          />

          <div class="toggles">
            <div class="toggle-card" classList={{ on: settings.systemProxy }} onClick={() => setSystemProxy(!settings.systemProxy)}>
              <div class="ic">
                <Icon name="monitor" size={16} />
              </div>
              <div class="grow">
                <div class="tc-title">{t("System Proxy")}</div>
                <div class="tc-sub">{t("Apps that respect it")}</div>
              </div>
              <Switch on={settings.systemProxy} onChange={(v) => setSystemProxy(v)} />
            </div>
            <div class="toggle-card" classList={{ on: settings.tun }} onClick={() => setTun(!settings.tun)}>
              <div class="ic">
                <Icon name="shield" size={16} />
              </div>
              <div class="grow">
                <div class="tc-title">{t("TUN Mode")}</div>
                <div class="tc-sub">{t("Capture everything")}</div>
              </div>
              <Switch on={settings.tun} onChange={(v) => setTun(v)} />
            </div>
          </div>
        </div>

        <div class="card chart-card">
          <div class="card-title">
            <Icon name="activity" size={14} />
            {t("Traffic")}
          </div>
          <div class="chart-legend">
            <div class="legend-item">
              <span class="legend-label">
                <span class="legend-swatch" style={{ background: "var(--down)" }} />
                {t("Download")}
              </span>
              <span class="legend-value">{formatSpeed(speed().down)}</span>
            </div>
            <div class="legend-item">
              <span class="legend-label">
                <span class="legend-swatch" style={{ background: "var(--up)" }} />
                {t("Upload")}
              </span>
              <span class="legend-value">{formatSpeed(speed().up)}</span>
            </div>
          </div>
          <TrafficChart up={history().up} down={history().down} theme={resolvedTheme()} />
        </div>

        <div class="col" style={{ gap: "12px" }}>
          <div class="stat-grid">
            <div class="stat">
              <div class="stat-label">
                <Icon name="download" size={13} />
                {t("Downloaded")}
              </div>
              <div class="stat-value">{formatBytes(totals().down)}</div>
            </div>
            <div class="stat">
              <div class="stat-label">
                <Icon name="upload" size={13} />
                {t("Uploaded")}
              </div>
              <div class="stat-value">{formatBytes(totals().up)}</div>
            </div>
            <div class="stat">
              <div class="stat-label">
                <Icon name="network" size={13} />
                {t("Connections")}
              </div>
              <div class="stat-value">{running() ? connections().length : "—"}</div>
            </div>
            <div class="stat">
              <div class="stat-label">
                <Icon name="cpu" size={13} />
                {t("Core memory")}
              </div>
              <div class="stat-value">{running() && memory() ? formatBytes(memory()) : "—"}</div>
            </div>
          </div>
          <div class="stat row" style={{ gap: "12px" }}>
            <div class="flag" style={{ "font-size": "22px" }}>
              {exitInfo() ? flagEmoji(exitInfo()!.cc) : <Icon name="globe" size={18} />}
            </div>
            <div class="grow" style={{ "min-width": 0 }}>
              <div class="stat-label">{t("Exit IP")}</div>
              <div class="row" style={{ gap: "8px", "margin-top": "2px" }}>
                <span class="selectable mono" style={{ "font-size": "14px", "font-weight": 650 }}>
                  {running() ? (exitInfo()?.ip ?? (exitLoading() ? t("Checking…") : t("Unknown"))) : "—"}
                </span>
              </div>
              <div class="faint ellipsis" style={{ "font-size": "11.5px" }}>
                {exitInfo() ? [exitInfo()!.city, exitInfo()!.country, exitInfo()!.org].filter(Boolean).join(" · ") : running() ? "" : t("Connect to see where you appear from")}
              </div>
            </div>
            <button class="btn ghost icon sm" disabled={!running()} onClick={() => refreshExitInfo()} title={t("Refresh")}>
              <Icon name="refresh" size={15} class={exitLoading() ? "spin" : ""} />
            </button>
          </div>
          <Show when={status() === "error"}>
            <button class="btn" onClick={() => connect()}>
              <Icon name="refresh" size={15} />
              {t("Try again")}
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
}

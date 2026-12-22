import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { openMenu, type MenuItem } from "../components/ui";
import { connections, findProfile, platform, status } from "../lib/store";
import { addQuickRule, clash } from "../lib/engine";
import { t } from "../lib/i18n";
import { clipboardWrite } from "../lib/native";
import { toast } from "../lib/ui";
import { clone, formatBytes, formatDuration } from "../lib/util";
import type { Connection } from "../lib/types";

type Key = "host" | "process" | "chain" | "download" | "upload" | "time";

const host = (c: Connection) => `${c.metadata.host || c.metadata.destinationIP}:${c.metadata.destinationPort}`;
/** Program name. On Linux sing-box appends the user: "/usr/bin/curl (john)". */
const proc = (c: Connection) => {
  const path = c.metadata.processPath ?? "";
  return (platform() === "linux" ? path.replace(/ \([^()]*\)$/, "") : path).split(/[\\/]/).pop() ?? "";
};
const chainName = (c: Connection) => {
  const tag = c.chains?.[0] ?? "";
  const p = findProfile(tag.split("~")[0]);
  return p?.name ?? tag;
};

const rowMenu = (c: Connection): MenuItem[] => {
  const target = c.metadata.host ? `suffix:${c.metadata.host}` : `ip:${c.metadata.destinationIP}`;
  const app = proc(c);
  return [
    { label: t("Copy address"), icon: "copy", run: async () => (await clipboardWrite(host(c)), toast("success", t("Copied to clipboard"))) },
    { sep: true, label: "" },
    { label: t("Always through the proxy"), icon: "zap", run: () => addQuickRule(target, "proxy") },
    { label: t("Always direct"), icon: "arrowRight", run: () => addQuickRule(target, "direct") },
    { label: t("Always block"), icon: "ban", run: () => addQuickRule(target, "block") },
    ...(app
      ? [
          { sep: true, label: "" },
          { label: `${app}: ${t("through the proxy")}`, icon: "zap", run: () => addQuickRule(`process:${app}`, "proxy") },
          { label: `${app}: ${t("direct")}`, icon: "arrowRight", run: () => addQuickRule(`process:${app}`, "direct") },
        ]
      : []),
    { sep: true, label: "" },
    { label: t("Close connection"), icon: "x", danger: true, run: () => closeOne(c.id) },
  ];
};

const closeOne = (id: string) => void clash()?.close(id).catch(() => {});

export default function Connections() {
  const [query, setQuery] = createSignal("");
  const [sort, setSort] = createSignal<{ key: Key; desc: boolean }>({ key: "time", desc: true });
  const [paused, setPaused] = createSignal<Connection[] | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));

  const src = () => paused() ?? connections();
  const rows = createMemo(() => {
    const q = query().trim().toLowerCase();
    let list = src();
    if (q) list = list.filter((c) => `${host(c)} ${proc(c)} ${chainName(c)} ${c.rule} ${c.metadata.network}`.toLowerCase().includes(q));
    const { key, desc } = sort();
    const val = (c: Connection): string | number => {
      switch (key) {
        case "host":
          return host(c);
        case "process":
          return proc(c);
        case "chain":
          return chainName(c);
        case "download":
          return c.download;
        case "upload":
          return c.upload;
        case "time":
          return new Date(c.start).getTime();
      }
    };
    return [...list].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const r = typeof x === "number" ? (x as number) - (y as number) : String(x).localeCompare(String(y));
      return desc ? -r : r;
    });
  });

  const th = (key: Key, label: string, cls = "") => (
    <th class={`sortable ${cls}`} onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : true }))}>
      {label}
      <Show when={sort().key === key}>
        <Icon name={sort().desc ? "chevronDown" : "chevronUp"} size={12} style={{ "vertical-align": "-2px", "margin-inline-start": "3px" }} />
      </Show>
    </th>
  );

  return (
    <div class="content fill fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Connections")}</h1>
          <div class="page-sub">
            {src().length} {t("active")} · {t("right-click a row to make a rule")}
          </div>
        </div>
        <div class="search" style={{ width: "260px" }}>
          <Icon name="search" size={15} />
          <input class="input" placeholder={t("Filter by host, process, rule…")} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
        <button class="btn" onClick={() => setPaused(paused() ? null : clone(connections()))}>
          <Icon name={paused() ? "play" : "pause"} size={15} />
          {paused() ? t("Resume") : t("Pause")}
        </button>
        <button class="btn danger" disabled={status() !== "running" || !connections().length} onClick={() => void clash()?.closeAll().catch(() => {})}>
          <Icon name="x" size={15} />
          {t("Close all")}
        </button>
      </div>
      <div class="list" style={{ overflow: "auto" }}>
        <Show
          when={rows().length}
          fallback={
            <div class="empty">
              <div class="empty-icon">
                <Icon name="activity" size={26} />
              </div>
              <h3>{status() === "running" ? t("No connections") : t("Not connected")}</h3>
              <p>{status() === "running" ? t("Open something in your browser and it will show up here.") : t("Connect to see live connections.")}</p>
            </div>
          }
        >
          <table class="table">
            <thead>
              <tr>
                {th("host", t("Destination"))}
                {th("process", t("Process"))}
                <th>{t("Rule")}</th>
                {th("chain", t("Via"))}
                <th>{t("Net")}</th>
                {th("download", t("Down"), "num")}
                {th("upload", t("Up"), "num")}
                {th("time", t("Time"), "num")}
                <th />
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(c) => (
                  <tr onContextMenu={(e) => openMenu(e, rowMenu(c))}>
                    <td class="selectable" title={host(c)} style={{ "font-weight": 550 }}>
                      {host(c)}
                    </td>
                    <td class="muted" title={c.metadata.processPath}>
                      {proc(c) || "—"}
                    </td>
                    <td class="faint" title={`${c.rule} ${c.rulePayload ?? ""}`} style={{ "max-width": "160px" }}>
                      {c.rule}
                    </td>
                    <td style={{ "max-width": "200px" }}>
                      <span class={`badge ${c.chains?.[0] === "direct" ? "ok" : "accent"}`} style={{ "max-width": "190px", overflow: "hidden" }}>
                        <span class="ellipsis">{chainName(c)}</span>
                      </span>
                    </td>
                    <td class="faint">{c.metadata.network.toUpperCase()}</td>
                    <td class="num">{formatBytes(c.download)}</td>
                    <td class="num">{formatBytes(c.upload)}</td>
                    <td class="num faint">{formatDuration(now() - new Date(c.start).getTime())}</td>
                    <td style={{ width: "40px" }}>
                      <button class="btn ghost icon sm" title={t("Close")} onClick={() => closeOne(c.id)}>
                        <Icon name="x" size={14} />
                      </button>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </div>
    </div>
  );
}

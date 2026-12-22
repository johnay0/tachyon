import { createMemo, createSignal, For, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { Latency, openMenu, VirtualList, type MenuItem } from "../components/ui";
import { ProfileEditor } from "../components/ProfileEditor";
import { GroupDialog, ImportDialog, ShareDialog } from "../components/Dialogs";
import { activeGroup, autoAvailable, autoId, autoNow, brokenReason, data, findProfile, mutateData, runningGroup, setSettings, settings, status, testing, updatingGroups } from "../lib/store";
import { cancelTests, deleteGroup, deleteProfiles, importFromClipboard, selectProfile, sortGroup, testProfiles, updateSubscription, useProfile } from "../lib/engine";
import { ago, t } from "../lib/i18n";
import { describe, PROTOCOL_LABEL, toLink } from "../lib/links";
import { clipboardWrite, openUrl } from "../lib/native";
import type { Group, Profile } from "../lib/types";
import { confirmDialog, toast } from "../lib/ui";
import { clone, formatBytes, uid } from "../lib/util";

const PROTO_COLORS: Record<string, string> = {
  vless: "#8b7bff",
  vmess: "#60a5fa",
  trojan: "#f472b6",
  shadowsocks: "#34d399",
  hysteria2: "#fb923c",
  hysteria: "#fb923c",
  tuic: "#facc15",
  anytls: "#5eeaff",
  wireguard: "#a78bfa",
  chain: "#f87171",
};

function protoStyle(type: string) {
  const c = PROTO_COLORS[type];
  if (!c) return {};
  const n = parseInt(c.slice(1), 16);
  return { color: c, background: `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},0.13)` };
}

export function address(p: Profile): string {
  const o = p.outbound;
  if (o.type === "chain") return (p.chain ?? []).map((id) => findProfile(id)?.name ?? "?").join(" → ");
  const host = o.server ?? o.peers?.[0]?.address ?? "";
  const port = o.server_ports?.length ? o.server_ports.join(",") : (o.server_port ?? o.peers?.[0]?.port ?? "");
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export default function Profiles() {
  const totalServers = createMemo(() => data.groups.reduce((n, g) => n + g.profiles.length, 0));
  const [query, setQuery] = createSignal("");
  const [editing, setEditing] = createSignal<{ profile?: Profile } | null>(null);
  const [sharing, setSharing] = createSignal<Profile | null>(null);
  const [importing, setImporting] = createSignal(false);
  const [groupDlg, setGroupDlg] = createSignal<{ group?: Group; subscription?: boolean } | null>(null);

  const group = () => activeGroup();
  const list = createMemo(() => {
    const g = group();
    if (!g) return [];
    const q = query().trim().toLowerCase();
    if (!q) return g.profiles;
    return g.profiles.filter((p) => p.name.toLowerCase().includes(q) || address(p).toLowerCase().includes(q) || p.outbound.type.includes(q));
  });
  const selectedIndex = createMemo(() => list().findIndex((p) => p.id === settings.selectedProfile));
  const auto = () => autoId(group()?.id ?? "");
  const anyTesting = () => testing().size > 0;

  const rowMenu = (p: Profile): MenuItem[] => {
    const link = toLink(p);
    return [
      { label: t("Use this server"), icon: "zap", run: () => useProfile(p.id) },
      { label: t("Test latency"), icon: "activity", run: () => testProfiles([p.id]) },
      { sep: true, label: "" },
      { label: t("Edit"), icon: "edit", run: () => setEditing({ profile: p }) },
      { label: t("Share / QR code"), icon: "qr", run: () => setSharing(p) },
      ...(link ? [{ label: t("Copy link"), icon: "copy", run: async () => (await clipboardWrite(link), toast("success", t("Link copied"))) }] : []),
      {
        label: t("Duplicate"),
        icon: "layers",
        run: () =>
          mutateData((d) => {
            const g = d.groups.find((x) => x.id === group()!.id)!;
            const i = g.profiles.findIndex((x) => x.id === p.id);
            g.profiles.splice(i + 1, 0, { ...clone(p), id: uid(), name: `${p.name} (copy)`, latency: undefined });
          }, runningGroup() === group()!.id),
      },
      { sep: true, label: "" },
      { label: t("Delete"), icon: "trash", danger: true, run: () => deleteProfiles([p.id]) },
    ];
  };

  const groupMenu = (): MenuItem[] => {
    const g = group();
    if (!g) return [];
    return [
      ...(g.url ? [{ label: t("Update subscription"), icon: "refresh", run: () => updateSubscription(g.id) }] : []),
      { label: g.url ? t("Edit subscription") : t("Rename group"), icon: "edit", run: () => setGroupDlg({ group: g }) },
      { sep: true, label: "" },
      { label: t("Sort by latency"), icon: "sort", run: () => sortGroup(g.id, "latency") },
      { label: t("Sort by name"), icon: "sort", run: () => sortGroup(g.id, "name") },
      {
        label: t("Remove timed-out servers"),
        icon: "ban",
        run: () => {
          const dead = g.profiles.filter((p) => p.latency === -1).map((p) => p.id);
          if (!dead.length) return toast("info", t("No timed-out servers"));
          deleteProfiles(dead);
        },
      },
      {
        label: t("Remove duplicates"),
        icon: "layers",
        run: () => {
          const seen = new Set<string>();
          const dup = g.profiles.filter((p) => {
            const k = JSON.stringify(p.outbound);
            if (seen.has(k)) return true;
            seen.add(k);
            return false;
          });
          if (!dup.length) return toast("info", t("No duplicates"));
          deleteProfiles(dup.map((p) => p.id));
        },
      },
      { label: t("Copy all links"), icon: "copy", run: async () => (await clipboardWrite(g.profiles.map(toLink).filter(Boolean).join("\n")), toast("success", t("Links copied"))) },
      { sep: true, label: "" },
      {
        label: t("Delete group"),
        icon: "trash",
        danger: true,
        run: async () => {
          if (await confirmDialog({ title: t("Delete group?"), body: `“${g.name}” ${t("and its")} ${g.profiles.length} ${t("servers will be removed.")}`, confirm: t("Delete"), danger: true }))
            deleteGroup(g.id);
        },
      },
    ];
  };

  const addMenu = (): MenuItem[] => [
    { label: t("Paste from clipboard"), icon: "clipboard", run: importFromClipboard },
    { label: t("Import links / file…"), icon: "download", run: () => setImporting(true) },
    { label: t("Add server manually"), icon: "edit", run: () => setEditing({}) },
    { sep: true, label: "" },
    { label: t("Add subscription"), icon: "link", run: () => setGroupDlg({ subscription: true }) },
    { label: t("New group"), icon: "folder", run: () => setGroupDlg({}) },
  ];

  const subInfo = () => group()?.info;
  const usagePct = () => {
    const i = subInfo();
    if (!i?.total) return 0;
    return Math.min(100, (((i.upload ?? 0) + (i.download ?? 0)) / i.total) * 100);
  };
  const expiry = () => {
    const e = subInfo()?.expire;
    if (!e) return null;
    const days = Math.floor((e * 1000 - Date.now()) / 86_400_000);
    if (days > 3650) return null; // how providers say "never"
    return days < 0 ? t("Expired") : `${days} ${t("days left")}`;
  };

  return (
    <div class="content fill fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Servers")}</h1>
          <div class="page-sub">
            {totalServers()} {t(totalServers() === 1 ? "server in" : "servers in")} {data.groups.length} {t(data.groups.length === 1 ? "group" : "groups")}
          </div>
        </div>
        <button class="btn" onClick={importFromClipboard} title="Ctrl+V">
          <Icon name="clipboard" size={15} />
          {t("Paste")}
        </button>
        <button class="btn primary" onClick={(e) => openMenu(e, addMenu())}>
          <Icon name="plus" size={16} />
          {t("Add")}
        </button>
      </div>

      <div class="groups">
        <For each={data.groups}>
          {(g) => (
            <button class="group-tab" classList={{ active: g.id === group()?.id }} onClick={() => setSettings({ selectedGroup: g.id })} onContextMenu={(e) => (setSettings({ selectedGroup: g.id }), openMenu(e, groupMenu()))}>
              <Show when={g.url} fallback={<Icon name="folder" size={14} />}>
                <Icon name={updatingGroups().has(g.id) ? "refresh" : "link"} size={14} class={updatingGroups().has(g.id) ? "spin" : ""} />
              </Show>
              {g.name}
              <span class="count">{g.profiles.length}</span>
              <Show when={g.id === runningGroup() && status() === "running"}>
                <span class="dot on" style={{ width: "6px", height: "6px" }} />
              </Show>
            </button>
          )}
        </For>
        <button class="group-tab" onClick={() => setGroupDlg({ subscription: true })} title={t("Add subscription")}>
          <Icon name="plus" size={14} />
        </button>
      </div>

      <Show when={group()?.url}>
        <div class="sub-banner">
          <div class="usage">
            <div class="row" style={{ "justify-content": "space-between" }}>
              <span style={{ "font-weight": 600 }} class="ellipsis">
                {subInfo()?.title ?? group()!.name}
              </span>
              <span class="faint" style={{ "font-size": "12px" }}>
                <Show when={subInfo()?.total} fallback={<span>{t("Updated")} {ago(group()!.updatedAt)}</span>}>
                  {formatBytes((subInfo()!.upload ?? 0) + (subInfo()!.download ?? 0))} / {formatBytes(subInfo()!.total!)}
                </Show>
              </span>
            </div>
            <Show when={subInfo()?.total}>
              <div class="usage-bar">
                <div style={{ width: `${usagePct()}%` }} />
              </div>
            </Show>
            <Show when={subInfo()?.announce}>
              <div class="faint selectable" style={{ "font-size": "12px", "margin-top": "4px", "white-space": "pre-line" }}>
                {subInfo()!.announce!.slice(0, 300)}
              </div>
            </Show>
            <Show when={group()!.error}>
              <div style={{ color: "var(--err)", "font-size": "12px", "margin-top": "4px" }} class="ellipsis">
                {group()!.error}
              </div>
            </Show>
          </div>
          <Show when={expiry()}>
            <span class={`badge ${expiry() === t("Expired") ? "err" : "accent"}`}>{expiry()}</span>
          </Show>
          <Show when={subInfo()?.total}>
            <span class="faint" style={{ "font-size": "12px", "white-space": "nowrap" }}>
              {t("Updated")} {ago(group()!.updatedAt)}
            </span>
          </Show>
          <Show when={/^https?:\/\//i.test(subInfo()?.webPage ?? "")}>
            <button class="btn ghost icon sm" onClick={() => openUrl(subInfo()!.webPage!)} title={t("Open the provider's website")}>
              <Icon name="globe" size={14} />
            </button>
          </Show>
          <button class="btn sm" onClick={() => updateSubscription(group()!.id)} disabled={updatingGroups().has(group()!.id)}>
            <Icon name="refresh" size={14} class={updatingGroups().has(group()!.id) ? "spin" : ""} />
            {t("Update")}
          </button>
        </div>
      </Show>

      <div class="toolbar">
        <div class="search grow" style={{ "max-width": "340px" }}>
          <Icon name="search" size={15} />
          <input class="input" placeholder={t("Search servers")} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
        <div class="grow" />
        <Show
          when={!anyTesting()}
          fallback={
            <button class="btn" onClick={cancelTests}>
              <Icon name="x" size={15} />
              {t("Stop")} ({testing().size})
            </button>
          }
        >
          <button class="btn" onClick={() => testProfiles(list().map((p) => p.id))} disabled={!list().length}>
            <Icon name="zap" size={15} />
            {t("Test all")}
          </button>
        </Show>
        <button class="btn icon" onClick={(e) => openMenu(e, groupMenu())} title={t("Group actions")}>
          <Icon name="more" size={17} />
        </button>
      </div>

      <Show
        when={list().length}
        fallback={
          <div class="list">
            <div class="empty">
              <div class="empty-icon">
                <Icon name={query() ? "search" : "servers"} size={26} />
              </div>
              <h3>{query() ? t("No matches") : t("No servers here yet")}</h3>
              <p>{query() ? t("Try a different search.") : t("Copy a share link or subscription URL and press Paste — or add one manually.")}</p>
              <Show when={!query()}>
                <div class="row" style={{ "margin-top": "6px" }}>
                  <button class="btn primary" onClick={importFromClipboard}>
                    <Icon name="clipboard" size={15} />
                    {t("Paste from clipboard")}
                  </button>
                  <button class="btn" onClick={() => setGroupDlg({ subscription: true })}>
                    <Icon name="link" size={15} />
                    {t("Add subscription")}
                  </button>
                </div>
              </Show>
            </div>
          </div>
        }
      >
        <Show when={autoAvailable(group()) && !query()}>
          <div class="prow auto-row" classList={{ selected: settings.selectedProfile === auto() }} onClick={() => selectProfile(auto())} onDblClick={() => useProfile(auto())}>
            <span class="radio" />
            <span class="badge proto accent">
              <Icon name="zap" size={12} />
            </span>
            <div class="grow">
              <div class="pname">{t("Auto")}</div>
              <div class="paddr ellipsis">
                {settings.selectedProfile === auto() && autoNow() ? `${t("Using")} ${findProfile(autoNow())?.name ?? ""}` : t("Always the fastest server of this group")}
              </div>
            </div>
          </div>
        </Show>
        <VirtualList items={list()} rowHeight={52} class="list" scrollTo={selectedIndex()}>
          {(p, i) => (
            <div
              class="prow"
              classList={{ selected: p()?.id === settings.selectedProfile }}
              style={{ top: `${i * 52}px` }}
              onClick={() => p() && selectProfile(p()!.id)}
              onDblClick={() => p() && useProfile(p()!.id)}
              onContextMenu={(e) => p() && openMenu(e, rowMenu(p()!))}
            >
              <Show when={p()}>
                {(pr) => (
                  <>
                    <span class="radio" />
                    <span class="badge proto" style={protoStyle(pr().outbound.type)}>
                      {PROTOCOL_LABEL[pr().outbound.type] ?? pr().outbound.type}
                    </span>
                    <div class="grow">
                      <div class="pname ellipsis">{pr().name}</div>
                      <div class="paddr ellipsis">{address(pr())}</div>
                    </div>
                    <div class="tags">
                      <Show when={brokenReason(pr())}>
                        <span class="badge err" title={brokenReason(pr())}>
                          {t("unusable")}
                        </span>
                      </Show>
                      <For each={describe(pr().outbound).slice(0, 3)}>{(d) => <span class="badge">{d}</span>}</For>
                    </div>
                    <div class="row-actions">
                      <button class="btn ghost icon sm" title={t("Test latency")} onClick={(e) => (e.stopPropagation(), testProfiles([pr().id]))}>
                        <Icon name="zap" size={14} />
                      </button>
                      <button class="btn ghost icon sm" title={t("Share")} onClick={(e) => (e.stopPropagation(), setSharing(pr()))}>
                        <Icon name="qr" size={14} />
                      </button>
                      <button class="btn ghost icon sm" title={t("Edit")} onClick={(e) => (e.stopPropagation(), setEditing({ profile: pr() }))}>
                        <Icon name="edit" size={14} />
                      </button>
                      <button class="btn ghost icon sm" title={t("More")} onClick={(e) => openMenu(e, rowMenu(pr()))}>
                        <Icon name="more" size={14} />
                      </button>
                    </div>
                    <Latency value={pr().latency} testing={testing().has(pr().id)} />
                  </>
                )}
              </Show>
            </div>
          )}
        </VirtualList>
      </Show>

      <Show when={editing()}>
        {(e) => (
          <ProfileEditor
            groupId={e().profile || !group()!.url ? group()!.id : (data.groups.find((g) => !g.url)?.id ?? group()!.id)}
            profile={e().profile}
            onClose={() => setEditing(null)}
          />
        )}
      </Show>
      <Show when={sharing()}>{(p) => <ShareDialog profile={p()} onClose={() => setSharing(null)} />}</Show>
      <Show when={importing()}>
        <ImportDialog onClose={() => setImporting(false)} />
      </Show>
      <Show when={groupDlg()}>{(g) => <GroupDialog group={g().group} subscription={g().subscription} onClose={() => setGroupDlg(null)} />}</Show>
    </div>
  );
}

import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { Modal, Seg, Setting, Switch } from "../components/ui";
import { data, mutateData, setRouting, status } from "../lib/store";
import { DEFAULT_ROUTING, DIRECT_DNS_PRESETS, MATCHERS, PRESETS, presetRules, REMOTE_DNS_PRESETS } from "../lib/presets";
import { refreshRuleFiles, updateAllRuleSets } from "../lib/engine";
import { isDnsAddress, parseMatcher, requiredRuleSets } from "../lib/config";
import { ago, t } from "../lib/i18n";
import type { RouteRule, RoutingPreset } from "../lib/types";
import { confirmDialog, toast } from "../lib/ui";
import { formatBytes, uid } from "../lib/util";

const OUT_BADGE: Record<RouteRule["outbound"], string> = { proxy: "accent", direct: "ok", block: "err" };

function RuleEditor(props: { rule?: RouteRule; onClose: () => void }) {
  const [name, setName] = createSignal(props.rule?.name ?? "");
  const [out, setOut] = createSignal<RouteRule["outbound"]>(props.rule?.outbound ?? "direct");
  const [text, setText] = createSignal((props.rule?.match ?? []).join("\n"));
  const save = () => {
    const match = text()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!match.length) return toast("warn", t("Add at least one matcher"));
    const bad = match.filter((m) => parseMatcher(m)?.kind === "unknown");
    if (bad.length) return toast("warn", t("This matcher is not valid"), bad.slice(0, 3).join("\n"));
    mutateData((d) => {
      const rule: RouteRule = { id: props.rule?.id ?? uid(), enabled: props.rule?.enabled ?? true, name: name().trim() || undefined, outbound: out(), match };
      const i = d.routing.rules.findIndex((r) => r.id === rule.id);
      if (i >= 0) d.routing.rules[i] = rule;
      else d.routing.rules.push(rule);
      d.routing.preset = "custom";
    });
    props.onClose();
  };
  return (
    <Modal
      title={props.rule ? t("Edit rule") : t("New rule")}
      onClose={props.onClose}
      onSubmit={save}
      footer={
        <>
          <button class="btn" onClick={props.onClose}>
            {t("Cancel")}
          </button>
          <button class="btn primary" onClick={save}>
            <Icon name="check" size={15} />
            {t("Save")}
          </button>
        </>
      }
    >
      <div class="grid2" style={{ "grid-template-columns": "minmax(0, 1fr) auto" }}>
        <div class="field">
          <label>{t("Name")}</label>
          <input class="input" value={name()} placeholder={t("e.g. Streaming")} onInput={(e) => setName(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label>{t("Send matching traffic")}</label>
          <Seg
            value={out()}
            onChange={setOut}
            options={[
              { value: "proxy", label: t("Proxy"), icon: "zap" },
              { value: "direct", label: t("Direct"), icon: "arrowRight" },
              { value: "block", label: t("Block"), icon: "ban" },
            ]}
          />
        </div>
      </div>
      <div class="field">
        <label>{t("Matchers — one per line, any of them matches")}</label>
        <textarea
          class="textarea"
          style={{ "min-height": "170px" }}
          spellcheck={false}
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
          placeholder={"suffix:netflix.com\ngeosite:openai\nip:1.1.1.0/24\nprocess:Telegram"}
        />
        <span class="hint">{t("network: and protocol: narrow the other lines instead, e.g. geosite:youtube + network:udp.")}</span>
      </div>
      <div class="grid2" style={{ gap: "4px 14px" }}>
        <For each={MATCHERS}>
          {(m) => (
            <div
              class="row hint"
              style={{ gap: "8px", cursor: "pointer" }}
              onClick={() => setText((v) => (v && !v.endsWith("\n") ? v + "\n" : v) + m.prefix + ":")}
            >
              <span class="kbd">{m.prefix}:</span>
              <span>{t(m.label)}</span>
            </div>
          )}
        </For>
      </div>
    </Modal>
  );
}

export default function Routing() {
  const [editing, setEditing] = createSignal<{ rule?: RouteRule } | null>(null);
  const [updating, setUpdating] = createSignal(false);
  const r = () => data.routing;
  const needed = createMemo(() => requiredRuleSets(r()));
  const [files, { refetch }] = createResource(
    () => needed().map((n) => n.tag).join() || "none",
    () => refreshRuleFiles(),
  );

  const applyPreset = async (id: RoutingPreset) => {
    if (id === r().preset) return;
    const custom = r().rules.length > 0 && r().preset === "custom";
    if (
      custom &&
      !(await confirmDialog({
        title: t("Replace your rules?"),
        body: t("Applying a preset replaces your custom rules."),
        confirm: t("Apply preset"),
        danger: true,
      }))
    )
      return;
    const info = PRESETS.find((p) => p.id === id)!;
    mutateData((d) => {
      d.routing.preset = id;
      d.routing.rules = presetRules(id);
      d.routing.bypassLan = id !== "global";
      d.routing.final = "proxy";
      // follow the preset unless the user picked a server of their own
      const dns = d.routing.dns;
      if (dns.direct === DEFAULT_ROUTING.dns.direct || PRESETS.some((p) => p.directDns === dns.direct)) dns.direct = info.directDns ?? DEFAULT_ROUTING.dns.direct;
    });
    toast("success", `${t("Routing")}: ${t(info.title)}`);
  };

  const setDns = (key: "remote" | "direct", el: HTMLInputElement) => {
    const value = el.value.trim() || DEFAULT_ROUTING.dns[key];
    if (!isDnsAddress(value)) {
      toast("warn", t("This DNS address is not valid"), value);
      el.value = r().dns[key];
      return;
    }
    el.value = value;
    if (value !== r().dns[key]) setRouting({ dns: { ...r().dns, [key]: value } });
  };

  const move = (i: number, dir: -1 | 1) =>
    mutateData((d) => {
      const j = i + dir;
      if (j < 0 || j >= d.routing.rules.length) return;
      const rules = d.routing.rules;
      [rules[i], rules[j]] = [rules[j], rules[i]];
      d.routing.preset = "custom";
    });

  const fileFor = (tag: string) => files()?.find((f) => f.tag === tag);

  return (
    <div class="content fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Routing")}</h1>
          <div class="page-sub">{t("Decide what goes through the proxy, what goes direct and what gets blocked.")}</div>
        </div>
        <Show when={status() === "running"}>
          <span class="faint" style={{ "font-size": "12px" }}>
            {t("Changes apply after restart")}
          </span>
        </Show>
      </div>

      <div class="presets">
        <For each={PRESETS}>
          {(p) => (
            <button class="preset" classList={{ on: r().preset === p.id }} onClick={() => applyPreset(p.id)}>
              <span class="pf">{p.flag}</span>
              <span class="pt">{t(p.title)}</span>
              <span class="pd">{t(p.desc)}</span>
            </button>
          )}
        </For>
      </div>

      <div style={{ "margin-top": "16px" }}>
        <div class="card" style={{ padding: "0" }}>
          <div class="row" style={{ padding: "16px 18px 10px" }}>
            <div class="card-title grow" style={{ margin: 0 }}>
              <Icon name="gitBranch" size={14} />
              {t("Rules")}
              <span class="badge">{r().rules.length}</span>
            </div>
            <button class="btn sm primary" onClick={() => setEditing({})}>
              <Icon name="plus" size={14} />
              {t("Add rule")}
            </button>
          </div>
          <Show
            when={r().rules.length}
            fallback={
              <div class="empty" style={{ padding: "26px 20px 30px" }}>
                <p>{t("No custom rules. Pick a preset or add your own — first match wins.")}</p>
              </div>
            }
          >
            <div style={{ "border-top": "1px solid var(--line)" }}>
              <For each={r().rules}>
                {(rule, i) => (
                  <div class="rule" classList={{ disabled: !rule.enabled }}>
                    <Switch on={rule.enabled} onChange={(v) => mutateData((d) => (d.routing.rules[i()].enabled = v))} />
                    <span class={`badge rule-out ${OUT_BADGE[rule.outbound]}`}>
                      {t(rule.outbound === "proxy" ? "Proxy" : rule.outbound === "direct" ? "Direct" : "Block")}
                    </span>
                    <div class="grow" style={{ "min-width": 0 }}>
                      <Show when={rule.name}>
                        <div style={{ "font-weight": 600, "margin-bottom": "5px" }}>{rule.name}</div>
                      </Show>
                      <div class="rule-match">
                        <For each={rule.match.slice(0, 8)}>
                          {(m) => {
                            const k = m.indexOf(":");
                            return (
                              <span class="chip">
                                <Show when={k > 0}>
                                  <b>{m.slice(0, k)}</b>
                                </Show>
                                <span class="ellipsis">{k > 0 ? m.slice(k + 1) : m}</span>
                              </span>
                            );
                          }}
                        </For>
                        <Show when={rule.match.length > 8}>
                          <span class="chip">+{rule.match.length - 8}</span>
                        </Show>
                      </div>
                    </div>
                    <div class="rule-actions">
                      <button class="btn ghost icon sm" disabled={i() === 0} title={t("Move up")} onClick={() => move(i(), -1)}>
                        <Icon name="chevronUp" size={15} />
                      </button>
                      <button class="btn ghost icon sm" disabled={i() === r().rules.length - 1} title={t("Move down")} onClick={() => move(i(), 1)}>
                        <Icon name="chevronDown" size={15} />
                      </button>
                      <button class="btn ghost icon sm" title={t("Edit")} onClick={() => setEditing({ rule })}>
                        <Icon name="edit" size={14} />
                      </button>
                      <button
                        class="btn ghost icon sm danger"
                        title={t("Delete")}
                        onClick={() => mutateData((d) => ((d.routing.rules = d.routing.rules.filter((x) => x.id !== rule.id)), (d.routing.preset = "custom")))}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
      <div class="routing-grid">
        <div class="col" style={{ gap: "16px" }}>
          <div class="card">
            <div class="card-title">
              <Icon name="shield" size={14} />
              {t("Basics")}
            </div>
            <Setting title={t("Bypass local network")} desc={t("192.168.x.x, 10.x.x.x and other private addresses go direct")}>
              <Switch on={r().bypassLan} onChange={(v) => setRouting({ bypassLan: v })} />
            </Setting>
            <Setting title={t("Block ads & trackers")} desc="geosite:category-ads-all">
              <Switch on={r().blockAds} onChange={(v) => setRouting({ blockAds: v })} />
            </Setting>
            <Setting title={t("Resolve domains for IP rules")} desc={t("More accurate GeoIP matching at the cost of an extra DNS lookup")}>
              <Switch on={r().resolveIp} onChange={(v) => setRouting({ resolveIp: v })} />
            </Setting>
            <Setting wide title={t("Everything else")} desc={t("Traffic that matches no rule")}>
              <Seg
                value={r().final}
                onChange={(v) => setRouting({ final: v })}
                options={[
                  { value: "proxy", label: t("Proxy") },
                  { value: "direct", label: t("Direct") },
                ]}
              />
            </Setting>
          </div>

          <div class="card">
            <div class="row" style={{ "margin-bottom": "10px" }}>
              <div class="card-title grow" style={{ margin: 0 }}>
                <Icon name="layers" size={14} />
                {t("Rule-sets")}
              </div>
              <select
                class="select"
                style={{ width: "130px", height: "28px" }}
                value={r().mirror}
                onChange={(e) => setRouting({ mirror: e.currentTarget.value as any })}
                title={t("Download mirror")}
              >
                <option value="github">GitHub</option>
                <option value="jsdelivr">jsDelivr</option>
                <option value="fastly">Fastly CDN</option>
              </select>
              <button
                class="btn sm"
                disabled={updating() || !needed().length}
                onClick={async () => {
                  setUpdating(true);
                  await updateAllRuleSets();
                  await refetch();
                  setUpdating(false);
                }}
              >
                <Icon name="refresh" size={14} class={updating() ? "spin" : ""} />
                {t("Update")}
              </button>
            </div>
            <Show
              when={needed().length}
              fallback={<div class="hint">{t("Rule-sets (geosite:/geoip:) are downloaded automatically when a rule uses them.")}</div>}
            >
              <div class="col" style={{ gap: "6px" }}>
                <For each={needed()}>
                  {(ref) => (
                    <div class="row" style={{ "font-size": "12.5px" }}>
                      <span class={`dot ${fileFor(ref.tag) ? "on" : ""}`} style={{ width: "6px", height: "6px", "box-shadow": "none" }} />
                      <span class="mono grow ellipsis">{ref.tag}</span>
                      <span class="faint">
                        {fileFor(ref.tag) ? `${formatBytes(fileFor(ref.tag)!.size)} · ${ago(fileFor(ref.tag)!.modified)}` : t("not downloaded")}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
        <div class="col" style={{ gap: "16px" }}>
          <div class="card">
            <div class="card-title">
              <Icon name="globe" size={14} />
              DNS
            </div>
            <div class="col" style={{ gap: "12px" }}>
              <div class="field">
                <label>{t("Remote DNS (through proxy)")}</label>
                <input
                  class="input mono"
                  list="dns-remote"
                  value={r().dns.remote}
                  onChange={(e) => setDns("remote", e.currentTarget)}
                />
                <datalist id="dns-remote">
                  <For each={REMOTE_DNS_PRESETS}>{(d) => <option value={d} />}</For>
                </datalist>
              </div>
              <div class="field">
                <label>{t("Direct DNS")}</label>
                <input
                  class="input mono"
                  list="dns-direct"
                  value={r().dns.direct}
                  onChange={(e) => setDns("direct", e.currentTarget)}
                />
                <datalist id="dns-direct">
                  <For each={DIRECT_DNS_PRESETS}>{(d) => <option value={d} />}</For>
                </datalist>
                <span class="hint">{t("Formats: local, dhcp://auto, 1.1.1.1, tcp://, tls://, https://host/dns-query, h3://, quic://")}</span>
              </div>
              <Setting title={t("FakeIP")} desc={t("Faster DNS in TUN mode; answers with placeholder addresses")}>
                <Switch on={r().dns.fakeip} onChange={(v) => setRouting({ dns: { ...r().dns, fakeip: v } })} />
              </Setting>
              <Setting title={t("Address strategy")}>
                <select
                  class="select"
                  style={{ width: "170px" }}
                  value={r().dns.strategy}
                  onChange={(e) => setRouting({ dns: { ...r().dns, strategy: e.currentTarget.value as any } })}
                >
                  <option value="">{t("Default")}</option>
                  <option value="prefer_ipv4">{t("Prefer IPv4")}</option>
                  <option value="prefer_ipv6">{t("Prefer IPv6")}</option>
                  <option value="ipv4_only">{t("IPv4 only")}</option>
                  <option value="ipv6_only">{t("IPv6 only")}</option>
                </select>
              </Setting>
            </div>
          </div>
        </div>
      </div>
      <Show when={editing()}>{(e) => <RuleEditor rule={e().rule} onClose={() => setEditing(null)} />}</Show>
    </div>
  );
}

import { createMemo, createSignal, For, Match, Show, Switch as Sw } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import { Modal, Seg, Switch } from "./ui";
import { Icon } from "./Icon";
import type { Outbound, Profile } from "../lib/types";
import { t } from "../lib/i18n";
import { data } from "../lib/store";
import { upsertProfile } from "../lib/engine";
import { native, isTauri } from "../lib/native";
import { buildTestConfig } from "../lib/config";
import { defaultName, PROTOCOL_LABEL } from "../lib/links";
import { prune, splitList, uid } from "../lib/util";
import { toast } from "../lib/ui";

type Kind = "text" | "password" | "number" | "select" | "bool" | "list" | "textarea";
interface F {
  path: string;
  label: string;
  kind?: Kind;
  options?: string[];
  placeholder?: string;
  wide?: boolean;
  when?: (o: any) => boolean;
}

const SS_METHODS = [
  "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305", "aes-128-gcm", "aes-192-gcm", "aes-256-gcm",
  "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305", "none",
];
const FINGERPRINTS = ["", "chrome", "firefox", "safari", "edge", "ios", "android", "360", "qq", "random", "randomized"];

export const TYPES = ["vless", "vmess", "trojan", "shadowsocks", "hysteria2", "tuic", "anytls", "hysteria", "wireguard", "socks", "http", "naive", "ssh", "shadowtls", "chain"];

const SERVER: F[] = [
  { path: "server", label: "Server", placeholder: "example.com" },
  { path: "server_port", label: "Port", kind: "number", placeholder: "443" },
];

const FIELDS: Record<string, F[]> = {
  vless: [...SERVER, { path: "uuid", label: "UUID", wide: true }, { path: "flow", label: "Flow", kind: "select", options: ["", "xtls-rprx-vision"] }, { path: "packet_encoding", label: "Packet encoding", kind: "select", options: ["", "xudp", "packetaddr"] }],
  vmess: [
    ...SERVER,
    { path: "uuid", label: "UUID", wide: true },
    { path: "security", label: "Cipher", kind: "select", options: ["auto", "aes-128-gcm", "chacha20-poly1305", "none", "zero"] },
    { path: "alter_id", label: "Alter ID", kind: "number" },
    { path: "packet_encoding", label: "Packet encoding", kind: "select", options: ["", "xudp", "packetaddr"] },
    { path: "global_padding", label: "Global padding", kind: "bool" },
  ],
  trojan: [...SERVER, { path: "password", label: "Password", kind: "password", wide: true }],
  shadowsocks: [
    ...SERVER,
    { path: "method", label: "Method", kind: "select", options: SS_METHODS },
    { path: "password", label: "Password", kind: "password" },
    { path: "plugin", label: "Plugin", kind: "select", options: ["", "obfs-local", "v2ray-plugin"] },
    { path: "plugin_opts", label: "Plugin options", placeholder: "obfs=http;obfs-host=example.com", when: (o) => !!o.plugin },
    { path: "udp_over_tcp", label: "UDP over TCP", kind: "bool" },
  ],
  hysteria2: [
    ...SERVER,
    { path: "password", label: "Password", kind: "password" },
    { path: "server_ports", label: "Port hopping ranges", kind: "list", placeholder: "20000:30000" },
    { path: "up_mbps", label: "Up (Mbps)", kind: "number" },
    { path: "down_mbps", label: "Down (Mbps)", kind: "number" },
    { path: "obfs.type", label: "Obfuscation", kind: "select", options: ["", "salamander"] },
    { path: "obfs.password", label: "Obfuscation password", kind: "password", when: (o) => !!o.obfs?.type },
  ],
  hysteria: [
    ...SERVER,
    { path: "auth_str", label: "Auth", kind: "password" },
    { path: "obfs", label: "Obfuscation", kind: "password" },
    { path: "up_mbps", label: "Up (Mbps)", kind: "number" },
    { path: "down_mbps", label: "Down (Mbps)", kind: "number" },
  ],
  tuic: [
    ...SERVER,
    { path: "uuid", label: "UUID" },
    { path: "password", label: "Password", kind: "password" },
    { path: "congestion_control", label: "Congestion control", kind: "select", options: ["cubic", "new_reno", "bbr"] },
    { path: "udp_relay_mode", label: "UDP relay mode", kind: "select", options: ["", "native", "quic"] },
    { path: "zero_rtt_handshake", label: "0-RTT handshake", kind: "bool" },
  ],
  anytls: [...SERVER, { path: "password", label: "Password", kind: "password", wide: true }],
  socks: [...SERVER, { path: "version", label: "Version", kind: "select", options: ["5", "4a", "4"] }, { path: "username", label: "Username" }, { path: "password", label: "Password", kind: "password" }],
  http: [...SERVER, { path: "username", label: "Username" }, { path: "password", label: "Password", kind: "password" }, { path: "path", label: "Path" }],
  naive: [...SERVER, { path: "username", label: "Username" }, { path: "password", label: "Password", kind: "password" }, { path: "quic", label: "Use QUIC", kind: "bool" }],
  ssh: [...SERVER, { path: "user", label: "User" }, { path: "password", label: "Password", kind: "password" }, { path: "private_key", label: "Private key", kind: "textarea", wide: true }, { path: "host_key", label: "Host keys", kind: "list", wide: true }],
  shadowtls: [...SERVER, { path: "version", label: "Version", kind: "select", options: ["3", "2", "1"] }, { path: "password", label: "Password", kind: "password" }],
  wireguard: [
    { path: "peers.0.address", label: "Server", placeholder: "162.159.192.1" },
    { path: "peers.0.port", label: "Port", kind: "number", placeholder: "51820" },
    { path: "private_key", label: "Private key", kind: "password", wide: true },
    { path: "peers.0.public_key", label: "Peer public key", wide: true },
    { path: "address", label: "Local addresses", kind: "list", placeholder: "172.16.0.2/32, fd01::2/128", wide: true },
    { path: "peers.0.pre_shared_key", label: "Pre-shared key", kind: "password" },
    { path: "peers.0.reserved", label: "Reserved", kind: "list", placeholder: "0,0,0" },
    { path: "mtu", label: "MTU", kind: "number", placeholder: "1408" },
  ],
};

const TLS_TYPES = new Set(["vless", "vmess", "trojan", "http", "anytls", "hysteria", "hysteria2", "tuic", "naive", "shadowtls"]);
const ALWAYS_TLS = new Set(["anytls", "hysteria", "hysteria2", "tuic", "naive", "shadowtls"]);
const TRANSPORT_TYPES = new Set(["vless", "vmess", "trojan"]);
const MUX_TYPES = new Set(["vless", "vmess", "trojan", "shadowsocks"]);

const TLS_FIELDS: F[] = [
  { path: "tls.server_name", label: "SNI", placeholder: "example.com" },
  { path: "tls.alpn", label: "ALPN", kind: "list", placeholder: "h2, http/1.1" },
  { path: "tls.utls.fingerprint", label: "uTLS fingerprint", kind: "select", options: FINGERPRINTS },
  { path: "tls.insecure", label: "Allow insecure", kind: "bool" },
  { path: "tls.reality.public_key", label: "Reality public key", wide: true },
  { path: "tls.reality.short_id", label: "Reality short ID" },
];

const TRANSPORT_FIELDS: F[] = [
  { path: "transport.path", label: "Path", placeholder: "/", when: (o) => ["ws", "http", "httpupgrade"].includes(o.transport?.type) },
  { path: "transport.headers.Host", label: "Host header", when: (o) => o.transport?.type === "ws" },
  { path: "transport.host", label: "Host", when: (o) => o.transport?.type === "httpupgrade" },
  { path: "transport.host", label: "Hosts", kind: "list", when: (o) => o.transport?.type === "http" },
  { path: "transport.service_name", label: "Service name", when: (o) => o.transport?.type === "grpc" },
  { path: "transport.max_early_data", label: "Max early data", kind: "number", when: (o) => o.transport?.type === "ws" },
];

const MUX_FIELDS: F[] = [
  { path: "multiplex.protocol", label: "Protocol", kind: "select", options: ["smux", "yamux", "h2mux"] },
  { path: "multiplex.max_connections", label: "Max connections", kind: "number" },
  { path: "multiplex.padding", label: "Padding", kind: "bool" },
];

function getPath(o: any, path: string): any {
  return path.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
}

function setPathIn(o: any, path: string, value: any) {
  const keys = path.split(".");
  let cur = o;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    const nextIsIndex = /^\d+$/.test(keys[i + 1]);
    if (cur[k] == null || typeof cur[k] !== "object") cur[k] = nextIsIndex ? [] : {};
    cur = cur[k];
  }
  const last = keys[keys.length - 1];
  if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) delete cur[last];
  else cur[last] = value;
}

function template(type: string): Outbound {
  switch (type) {
    case "vless":
      return { type, server: "", server_port: 443, uuid: "", tls: { enabled: true }, packet_encoding: "xudp" };
    case "vmess":
      return { type, server: "", server_port: 443, uuid: "", security: "auto", alter_id: 0 };
    case "trojan":
      return { type, server: "", server_port: 443, password: "", tls: { enabled: true } };
    case "shadowsocks":
      return { type, server: "", server_port: 8388, method: "2022-blake3-aes-128-gcm", password: "" };
    case "hysteria2":
      return { type, server: "", server_port: 443, password: "", tls: { enabled: true } };
    case "hysteria":
      return { type, server: "", server_port: 443, up_mbps: 50, down_mbps: 100, tls: { enabled: true, alpn: ["hysteria"] } };
    case "tuic":
      return { type, server: "", server_port: 443, uuid: "", password: "", congestion_control: "bbr", tls: { enabled: true, alpn: ["h3"] } };
    case "anytls":
      return { type, server: "", server_port: 443, password: "", tls: { enabled: true } };
    case "socks":
      return { type, server: "", server_port: 1080, version: "5" };
    case "http":
      return { type, server: "", server_port: 8080 };
    case "naive":
      return { type, server: "", server_port: 443, username: "", password: "", tls: { enabled: true } };
    case "ssh":
      return { type, server: "", server_port: 22, user: "root" };
    case "shadowtls":
      return { type, server: "", server_port: 443, version: 3, password: "", tls: { enabled: true } };
    case "wireguard":
      return { type, mtu: 1408, address: ["172.16.0.2/32"], private_key: "", peers: [{ address: "", port: 51820, public_key: "", allowed_ips: ["0.0.0.0/0", "::/0"] }] };
    case "chain":
      return { type };
  }
  return { type };
}

/** Make the object a valid sing-box outbound: implied `enabled` flags, numbers, cleanup. */
function normalize(o: any): Outbound {
  const out = structuredClone(unwrap(o));
  if (out.tls) {
    if (ALWAYS_TLS.has(out.type)) out.tls.enabled = true;
    if (out.tls.utls) out.tls.utls.enabled = !!out.tls.utls.fingerprint;
    if (out.tls.utls && !out.tls.utls.enabled) delete out.tls.utls;
    if (out.tls.reality) {
      out.tls.reality.enabled = !!out.tls.reality.public_key;
      if (!out.tls.reality.enabled) delete out.tls.reality;
      else if (!out.tls.utls) out.tls.utls = { enabled: true, fingerprint: "chrome" };
    }
    if (!out.tls.enabled && !ALWAYS_TLS.has(out.type)) delete out.tls;
  }
  if (out.transport && !out.transport.type) delete out.transport;
  if (out.multiplex && !out.multiplex.enabled) delete out.multiplex;
  if (out.obfs && typeof out.obfs === "object" && !out.obfs.type) delete out.obfs;
  if (out.type === "wireguard" && out.peers?.[0]) {
    const r = out.peers[0].reserved;
    if (Array.isArray(r)) out.peers[0].reserved = r.map((x: any) => parseInt(x, 10)).filter((x: number) => !isNaN(x));
    out.peers[0].allowed_ips ??= ["0.0.0.0/0", "::/0"];
  }
  if (out.type === "shadowtls" && out.version) out.version = parseInt(out.version, 10);
  return prune(out);
}

function FieldInput(props: { f: F; obj: any; set: (path: string, v: any) => void }) {
  const v = () => getPath(props.obj, props.f.path);
  const kind = props.f.kind ?? "text";
  return (
    <div class="field" classList={{ span2: props.f.wide || kind === "textarea" }}>
      <label>{t(props.f.label)}</label>
      <Sw>
        <Match when={kind === "bool"}>
          <div style={{ height: "34px", display: "flex", "align-items": "center" }}>
            <Switch on={!!v()} onChange={(b) => props.set(props.f.path, b || undefined)} />
          </div>
        </Match>
        <Match when={kind === "select"}>
          <select class="select" value={String(v() ?? "")} onChange={(e) => props.set(props.f.path, e.currentTarget.value || undefined)}>
            <For each={props.f.options}>{(o) => <option value={o}>{o || t("None")}</option>}</For>
          </select>
        </Match>
        <Match when={kind === "number"}>
          <input
            class="input"
            type="number"
            value={v() ?? ""}
            placeholder={props.f.placeholder}
            onInput={(e) => props.set(props.f.path, e.currentTarget.value === "" ? undefined : Number(e.currentTarget.value))}
          />
        </Match>
        <Match when={kind === "list"}>
          <input
            class="input"
            value={Array.isArray(v()) ? v().join(", ") : (v() ?? "")}
            placeholder={props.f.placeholder}
            onChange={(e) => props.set(props.f.path, splitList(e.currentTarget.value))}
          />
        </Match>
        <Match when={kind === "textarea"}>
          <textarea class="textarea" value={v() ?? ""} onInput={(e) => props.set(props.f.path, e.currentTarget.value)} />
        </Match>
        <Match when={true}>
          <input
            class="input"
            type={kind === "password" ? "text" : "text"}
            spellcheck={false}
            value={v() ?? ""}
            placeholder={props.f.placeholder}
            onInput={(e) => props.set(props.f.path, e.currentTarget.value)}
          />
        </Match>
      </Sw>
    </div>
  );
}

export function ProfileEditor(props: { groupId: string; profile?: Profile; onClose: () => void }) {
  const isNew = !props.profile;
  const [name, setName] = createSignal(props.profile?.name ?? "");
  const [chain, setChain] = createSignal<string[]>(props.profile?.chain ?? []);
  const [ob, setOb] = createStore<any>(structuredClone(unwrap(props.profile?.outbound) ?? template("vless")));
  const [tab, setTab] = createSignal<"form" | "json">("form");
  const [json, setJson] = createSignal("");
  const [jsonErr, setJsonErr] = createSignal("");
  const [checking, setChecking] = createSignal(false);

  const set = (path: string, v: any) => setOb(produce((o: any) => setPathIn(o, path, v)));
  const type = () => ob.type as string;
  const visible = (fs: F[]) => fs.filter((f) => !f.when || f.when(ob));

  const allProfiles = createMemo(() => data.groups.flatMap((g) => g.profiles.filter((p) => p.outbound.type !== "chain" && p.id !== props.profile?.id).map((p) => ({ p, g: g.name }))));

  const changeType = (tp: string) => {
    const keep = { server: ob.server, server_port: ob.server_port };
    const tpl = template(tp);
    if (tp !== "wireguard" && tp !== "chain" && keep.server) Object.assign(tpl, { server: keep.server });
    setOb(reconcile(tpl));
  };

  const toJsonTab = () => {
    setJson(JSON.stringify(normalize(ob), null, 2));
    setJsonErr("");
    setTab("json");
  };
  const toFormTab = () => {
    if (!applyJson()) return;
    setTab("form");
  };
  const applyJson = (): boolean => {
    if (tab() !== "json") return true;
    try {
      const parsed = JSON.parse(json());
      if (!parsed || typeof parsed.type !== "string") throw new Error(t("JSON must be an object with a type"));
      delete parsed.tag;
      setOb(reconcile(parsed));
      setJsonErr("");
      return true;
    } catch (e: any) {
      setJsonErr(e.message);
      return false;
    }
  };

  const result = (): Profile | null => {
    if (!applyJson()) return null;
    const outbound = type() === "chain" ? { type: "chain" } : normalize(ob);
    return {
      id: props.profile?.id ?? uid(),
      name: name().trim() || (type() === "chain" ? t("Chain") : defaultName(outbound)),
      outbound,
      chain: type() === "chain" ? chain() : undefined,
      latency: props.profile && JSON.stringify(props.profile.outbound) === JSON.stringify(outbound) ? props.profile.latency : undefined,
    };
  };

  const validate = async () => {
    const p = result();
    if (!p) return;
    if (!isTauri) return toast("success", t("Looks valid"));
    setChecking(true);
    try {
      const lookup = (id: string) => (id === p.id ? p : data.groups.flatMap((g) => g.profiles).find((x) => x.id === id));
      const { config } = buildTestConfig([p], lookup, { port: 1, secret: "x" });
      delete config.experimental;
      await native.coreCheck(JSON.stringify(config));
      toast("success", t("sing-box accepts this server"));
    } catch (e: any) {
      toast("error", t("sing-box rejected this server"), String(e?.message ?? e).replace(/^.*?(outbound|endpoint)\[\d+\][:.]?\s*/, ""));
    } finally {
      setChecking(false);
    }
  };

  const save = () => {
    const p = result();
    if (!p) return;
    if (type() === "chain" && chain().length < 2) return toast("warn", t("A chain needs at least two hops"));
    if (type() !== "chain" && type() !== "wireguard" && (!p.outbound.server || !p.outbound.server_port)) return toast("warn", t("Server and port are required"));
    upsertProfile(props.groupId, p);
    props.onClose();
  };

  return (
    <Modal
      title={isNew ? t("New server") : t("Edit server")}
      size="wide"
      onClose={props.onClose}
      footer={
        <>
          <button class="btn ghost" onClick={validate} disabled={checking() || type() === "chain"}>
            <Icon name={checking() ? "refresh" : "checkCircle"} size={15} class={checking() ? "spin" : ""} />
            {t("Validate")}
          </button>
          <div class="grow" />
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
      <div class="grid3">
        <div class="field span2">
          <label>{t("Name")}</label>
          <input class="input" value={name()} placeholder={t("My server")} onInput={(e) => setName(e.currentTarget.value)} />
        </div>
        <div class="field">
          <label>{t("Protocol")}</label>
          <select class="select" value={type()} onChange={(e) => changeType(e.currentTarget.value)}>
            <For each={TYPES}>{(tp) => <option value={tp}>{PROTOCOL_LABEL[tp] ?? tp}</option>}</For>
          </select>
        </div>
      </div>

      <Show when={type() !== "chain"}>
        <Seg
          value={tab()}
          onChange={(v) => (v === "json" ? toJsonTab() : toFormTab())}
          options={[
            { value: "form", label: t("Form"), icon: "edit" },
            { value: "json", label: "JSON", icon: "file" },
          ]}
        />
      </Show>

      <Sw>
        <Match when={type() === "chain"}>
          <div class="col">
            <div class="hint">{t("Traffic flows through each hop in order: your device → hop 1 → hop 2 → … → internet.")}</div>
            <For each={chain()}>
              {(id, i) => (
                <div class="row">
                  <span class="badge accent" style={{ width: "26px", "justify-content": "center" }}>
                    {i() + 1}
                  </span>
                  <select class="select grow" value={id} onChange={(e) => setChain((c) => c.map((x, j) => (j === i() ? e.currentTarget.value : x)))}>
                    <For each={allProfiles()}>{(x) => <option value={x.p.id}>{`${x.p.name}  ·  ${x.g}`}</option>}</For>
                  </select>
                  <button class="btn ghost icon sm" onClick={() => setChain((c) => c.filter((_, j) => j !== i()))}>
                    <Icon name="x" size={15} />
                  </button>
                </div>
              )}
            </For>
            <button class="btn" style={{ "align-self": "flex-start" }} disabled={!allProfiles().length} onClick={() => setChain((c) => [...c, allProfiles()[0].p.id])}>
              <Icon name="plus" size={15} />
              {t("Add hop")}
            </button>
          </div>
        </Match>
        <Match when={tab() === "json"}>
          <textarea class="textarea" style={{ "min-height": "320px" }} spellcheck={false} value={json()} onInput={(e) => setJson(e.currentTarget.value)} />
          <Show when={jsonErr()}>
            <div class="banner err">
              <Icon name="alert" size={15} />
              {jsonErr()}
            </div>
          </Show>
        </Match>
        <Match when={true}>
          <div class="grid2">
            <For each={visible(FIELDS[type()] ?? SERVER)}>{(f) => <FieldInput f={f} obj={ob} set={set} />}</For>
          </div>

          <Show when={TRANSPORT_TYPES.has(type())}>
            <div class="card-title" style={{ margin: "6px 0 0" }}>
              {t("Transport")}
            </div>
            <div class="grid2">
              <div class="field">
                <label>{t("Type")}</label>
                <select class="select" value={ob.transport?.type ?? ""} onChange={(e) => set("transport", e.currentTarget.value ? { type: e.currentTarget.value } : undefined)}>
                  <For each={["", "ws", "grpc", "http", "httpupgrade", "quic"]}>{(o) => <option value={o}>{o ? o.toUpperCase() : "TCP"}</option>}</For>
                </select>
              </div>
              <For each={visible(TRANSPORT_FIELDS)}>{(f) => <FieldInput f={f} obj={ob} set={set} />}</For>
            </div>
          </Show>

          <Show when={TLS_TYPES.has(type())}>
            <div class="row" style={{ margin: "6px 0 0" }}>
              <div class="card-title grow" style={{ margin: 0 }}>
                TLS
              </div>
              <Show when={!ALWAYS_TLS.has(type())}>
                <Switch on={!!ob.tls?.enabled} onChange={(v) => set("tls.enabled", v || undefined)} />
              </Show>
            </div>
            <Show when={ob.tls?.enabled || ALWAYS_TLS.has(type())}>
              <div class="grid2">
                <For each={visible(TLS_FIELDS).filter((f) => !f.path.includes("reality") || ["vless", "trojan"].includes(type()))}>{(f) => <FieldInput f={f} obj={ob} set={set} />}</For>
              </div>
            </Show>
          </Show>

          <Show when={MUX_TYPES.has(type())}>
            <div class="row" style={{ margin: "6px 0 0" }}>
              <div class="card-title grow" style={{ margin: 0 }}>
                {t("Multiplex")}
              </div>
              <Switch on={!!ob.multiplex?.enabled} onChange={(v) => set("multiplex", v ? { enabled: true, protocol: "h2mux" } : undefined)} />
            </div>
            <Show when={ob.multiplex?.enabled}>
              <div class="grid3">
                <For each={MUX_FIELDS}>{(f) => <FieldInput f={f} obj={ob} set={set} />}</For>
              </div>
            </Show>
          </Show>
        </Match>
      </Sw>
    </Modal>
  );
}

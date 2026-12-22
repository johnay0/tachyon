// Share-link parsing and generation. Every parser produces a native sing-box
// outbound object, so the rest of the app never needs protocol-specific glue.
import type { Outbound, Profile } from "./types";
import { b64decode, b64decodeBytes, b64encode, safeDecode, splitList, tryB64, uid, prune } from "./util";

export interface ParsedURI {
  scheme: string;
  userinfo: string;
  user: string;
  pass: string;
  host: string;
  port: number;
  /** Extra ports of a multi-port address such as `host:443,20000-30000` (Hysteria2). */
  portRanges?: string;
  path: string;
  params: Record<string, string>;
  name: string;
}

export function parseURI(raw: string): ParsedURI {
  const s = raw.trim();
  const se = s.indexOf("://");
  if (se < 0) throw new Error("not a URI");
  const scheme = s.slice(0, se).toLowerCase();
  let rest = s.slice(se + 3);
  let name = "";
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    name = safeDecode(rest.slice(hash + 1));
    rest = rest.slice(0, hash);
  }
  let query = "";
  const q = rest.indexOf("?");
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  let userinfo = "";
  // Web addresses may have an "@" in their path; share links may have a "/" in their password.
  const end = /^https?$/.test(scheme) ? rest.indexOf("/") : -1;
  const at = rest.lastIndexOf("@", end < 0 ? undefined : end);
  if (at >= 0) {
    userinfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let path = "";
  const slash = rest.indexOf("/");
  if (slash >= 0) {
    path = rest.slice(slash);
    rest = rest.slice(0, slash);
  }
  let host = rest;
  let portText = "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    const after = host.slice(end + 1);
    host = host.slice(1, end);
    if (after.startsWith(":")) portText = after.slice(1);
  } else {
    const c = host.lastIndexOf(":");
    if (c >= 0) {
      portText = host.slice(c + 1);
      host = host.slice(0, c);
    }
  }
  const port = parseInt(portText, 10);
  const params: Record<string, string> = {};
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const k = safeDecode(eq >= 0 ? part.slice(0, eq) : part);
    const v = eq >= 0 ? safeDecode(part.slice(eq + 1).replace(/\+/g, "%20")) : "";
    params[k] = v;
    params[k.toLowerCase()] ??= v;
  }
  let user = userinfo;
  let pass = "";
  const colon = userinfo.indexOf(":");
  if (colon >= 0) {
    user = userinfo.slice(0, colon);
    pass = userinfo.slice(colon + 1);
  }
  return {
    scheme,
    userinfo: safeDecode(userinfo),
    user: safeDecode(user),
    pass: safeDecode(pass),
    host: safeDecode(host),
    port: isNaN(port) ? 0 : port,
    portRanges: /^\d+([,-]\d+)+$/.test(portText) ? portText : undefined,
    path: safeDecode(path),
    params,
    name,
  };
}

const truthy = (v?: string) => v !== undefined && ["1", "true", "yes", "on"].includes(v.toLowerCase());

function p(u: ParsedURI, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = u.params[k] ?? u.params[k.toLowerCase()];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

/** v2ray-style transport parameters → sing-box transport. Returns null for unsupported ones. */
export function buildTransport(
  net: string | undefined,
  o: { host?: string; path?: string; serviceName?: string; headerType?: string; method?: string },
): any | null | undefined {
  const type = (net || "tcp").toLowerCase();
  switch (type) {
    case "tcp":
    case "raw":
    case "":
      if (o.headerType === "http") {
        return prune({ type: "http", host: splitList(o.host), path: o.path || undefined, method: o.method });
      }
      return undefined;
    case "ws":
    case "websocket": {
      let path = o.path || "/";
      let max_early_data: number | undefined;
      let early_data_header_name: string | undefined;
      const m = path.match(/[?&]ed=(\d+)/);
      if (m) {
        max_early_data = parseInt(m[1], 10);
        early_data_header_name = "Sec-WebSocket-Protocol";
        path = path.replace(/[?&]ed=\d+/, "").replace(/\?$/, "") || "/";
      }
      return prune({
        type: "ws",
        path,
        headers: o.host ? { Host: o.host } : undefined,
        max_early_data,
        early_data_header_name,
      });
    }
    case "grpc":
      return prune({ type: "grpc", service_name: o.serviceName || o.path?.replace(/^\//, "") || "" });
    case "h2":
    case "http":
      return prune({ type: "http", host: splitList(o.host), path: o.path || undefined, method: o.method });
    case "httpupgrade":
      return prune({ type: "httpupgrade", host: o.host, path: o.path || "/" });
    case "quic":
      return { type: "quic" };
    default:
      return null; // xhttp, kcp, splithttp … not supported by sing-box
  }
}

const FINGERPRINTS = ["chrome", "firefox", "safari", "edge", "ios", "android", "360", "qq", "randomized", "random"];

/**
 * Map a client fingerprint to one sing-box knows. Subscriptions use many spellings
 * ("none", "HelloChrome_Auto", "chrome120"), and an unknown one is a fatal config error.
 */
export function utlsFingerprint(fp: unknown): string | undefined {
  const s = String(fp ?? "").toLowerCase().replace(/^hello/, "");
  return FINGERPRINTS.find((f) => s.startsWith(f));
}

/** `ech=` carries a raw base64 ECHConfigList, or a DNS hint when it is not one. */
function buildEch(v: string): any {
  const raw = v.replace(/\s/g, "");
  try {
    const bytes = b64decodeBytes(raw);
    if (bytes.length > 4 && ((bytes[0] << 8) | bytes[1]) === bytes.length - 2)
      return { enabled: true, config: ["-----BEGIN ECH CONFIGS-----", ...(raw.match(/.{1,64}/g) ?? []), "-----END ECH CONFIGS-----"] };
  } catch {}
  return { enabled: true }; // sing-box then looks the config up in DNS
}

function echParam(tls: any): string | undefined {
  if (!tls?.ech?.enabled) return undefined;
  return [tls.ech.config ?? []].flat().filter((l: string) => !l.startsWith("-----")).join("") || undefined;
}

export function buildTls(u: {
  security?: string;
  sni?: string;
  alpn?: string;
  fp?: string;
  insecure?: boolean;
  pbk?: string;
  sid?: string;
  ech?: string;
}): any | undefined {
  const sec = (u.security || "").toLowerCase();
  if (sec !== "tls" && sec !== "reality" && sec !== "xtls") return undefined;
  const tls: any = { enabled: true };
  if (u.sni) tls.server_name = u.sni;
  if (u.insecure) tls.insecure = true;
  const alpn = splitList(u.alpn);
  if (alpn.length) tls.alpn = alpn;
  const fp = utlsFingerprint(u.fp);
  if (sec === "reality") {
    tls.reality = prune({ enabled: true, public_key: u.pbk, short_id: u.sid });
    tls.utls = { enabled: true, fingerprint: fp || "chrome" };
  } else if (fp) {
    tls.utls = { enabled: true, fingerprint: fp };
  }
  if (u.ech) tls.ech = buildEch(u.ech);
  return tls;
}

function std(u: ParsedURI) {
  const net = p(u, "type", "net", "network");
  const transport = buildTransport(net, {
    host: p(u, "host"),
    path: p(u, "path"),
    serviceName: p(u, "serviceName", "service_name"),
    headerType: p(u, "headerType"),
    method: p(u, "method"),
  });
  const tls = buildTls({
    security: p(u, "security") || (truthy(p(u, "tls")) ? "tls" : undefined),
    sni: p(u, "sni", "peer", "servername"),
    alpn: p(u, "alpn"),
    fp: p(u, "fp", "fingerprint"),
    insecure: truthy(p(u, "allowInsecure", "insecure", "skip-cert-verify", "allow_insecure")),
    pbk: p(u, "pbk", "publicKey"),
    sid: p(u, "sid", "shortId"),
    ech: p(u, "ech"),
  });
  return { transport, tls, net };
}

export class UnsupportedError extends Error {}

function vless(u: ParsedURI): Outbound {
  const { transport, tls, net } = std(u);
  if (transport === null) throw new UnsupportedError(`transport "${net}" is not supported by sing-box`);
  const flow = p(u, "flow");
  return prune({
    type: "vless",
    server: u.host,
    server_port: u.port || 443,
    uuid: u.userinfo,
    flow: flow && flow !== "none" ? flow.replace(/-udp443$/, "") : undefined,
    tls,
    transport,
    packet_encoding: p(u, "packetEncoding", "packet_encoding") ?? "xudp",
  });
}

function trojan(u: ParsedURI): Outbound {
  const { transport, tls, net } = std(u);
  if (transport === null) throw new UnsupportedError(`transport "${net}" is not supported by sing-box`);
  const security = p(u, "security");
  return prune({
    type: "trojan",
    server: u.host,
    server_port: u.port || 443,
    password: u.userinfo,
    // trojan defaults to TLS unless explicitly disabled
    tls: tls ?? (security === "none" ? undefined : { enabled: true, server_name: p(u, "sni", "peer") }),
    transport,
  });
}

function vmess(raw: string): { ob: Outbound; name: string } {
  const body = raw.slice("vmess://".length).split("#")[0];
  const decoded = tryB64(body);
  if (decoded && decoded.trim().startsWith("{")) {
    const j = JSON.parse(decoded);
    const net = String(j.net || "tcp");
    const transport = buildTransport(net, { host: j.host, path: j.path, serviceName: j.path, headerType: j.type });
    if (transport === null) throw new UnsupportedError(`transport "${net}" is not supported by sing-box`);
    const tls = buildTls({
      security: j.tls,
      sni: j.sni || (j.tls && j.host ? String(j.host).split(",")[0] : undefined),
      alpn: j.alpn,
      fp: j.fp,
      insecure: truthy(String(j.allowInsecure ?? j.insecure ?? "")),
    });
    let name = String(j.ps || "");
    const frag = raw.indexOf("#");
    if (!name && frag > 0) name = safeDecode(raw.slice(frag + 1));
    return {
      name,
      ob: prune({
        type: "vmess",
        server: String(j.add),
        server_port: parseInt(j.port, 10) || 443,
        uuid: String(j.id),
        security: j.scy || "auto",
        alter_id: parseInt(j.aid, 10) || 0,
        tls,
        transport,
        packet_encoding: "xudp",
      }),
    };
  }
  const u = parseURI(raw);
  const { transport, tls, net } = std(u);
  if (transport === null) throw new UnsupportedError(`transport "${net}" is not supported by sing-box`);
  return {
    name: u.name,
    ob: prune({
      type: "vmess",
      server: u.host,
      server_port: u.port || 443,
      uuid: u.userinfo,
      security: p(u, "encryption", "scy") || "auto",
      alter_id: parseInt(p(u, "aid", "alterId") || "0", 10),
      tls,
      transport,
      packet_encoding: "xudp",
    }),
  };
}

const SS_PLUGINS: Record<string, string> = {
  "obfs-local": "obfs-local",
  "simple-obfs": "obfs-local",
  obfs: "obfs-local",
  "v2ray-plugin": "v2ray-plugin",
};

function shadowsocks(raw: string): { ob: Outbound; name: string } {
  let s = raw.trim();
  let name = "";
  const h = s.indexOf("#");
  if (h >= 0) {
    name = safeDecode(s.slice(h + 1));
    s = s.slice(0, h);
  }
  let body = s.slice("ss://".length);
  // legacy: ss://BASE64(method:password@host:port)
  if (!body.includes("@")) {
    const q = body.indexOf("?");
    const decoded = tryB64(q >= 0 ? body.slice(0, q) : body);
    // Decoded text is not percent-encoded, so the password may hold any URI delimiter.
    const m = decoded?.match(/^([^:]+):(.*)@(\[[^\]]+\]|[^@:]+):(\d+)\/?$/s);
    if (!m) throw new Error("invalid shadowsocks link");
    body = `${encodeURIComponent(m[1])}:${encodeURIComponent(m[2])}@${m[3]}:${m[4]}${q >= 0 ? body.slice(q) : ""}`;
  }
  const u = parseURI("ss://" + body);
  let method = u.user;
  let password = u.pass;
  if (!u.userinfo.includes(":")) {
    const dec = tryB64(u.userinfo) ?? b64decode(u.userinfo);
    const c = dec.indexOf(":");
    method = dec.slice(0, c);
    password = dec.slice(c + 1);
  }
  let plugin: string | undefined;
  let plugin_opts: string | undefined;
  const pl = p(u, "plugin");
  if (pl) {
    const [pn, ...opts] = pl.split(";");
    plugin = SS_PLUGINS[pn] ?? pn;
    plugin_opts = opts.join(";") || undefined;
  }
  return {
    name: name || u.name,
    ob: prune({
      type: "shadowsocks",
      server: u.host,
      server_port: u.port,
      method: method.toLowerCase(),
      password,
      plugin,
      plugin_opts,
      udp_over_tcp: truthy(p(u, "uot", "udp-over-tcp")) || undefined,
    }),
  };
}

function hysteria2(u: ParsedURI): Outbound {
  const mport = p(u, "mport", "ports") ?? u.portRanges;
  const obfs = p(u, "obfs");
  const pin = p(u, "pinSHA256", "pinsha256");
  // Hysteria pins the whole certificate, sing-box only its public key. A link that
  // relies on a pin we cannot check must not fall back to accepting any certificate.
  const keyPin = pin && /^[A-Za-z0-9+/]{43}=$/.test(pin) ? pin : undefined;
  const ports = mport
    ? mport
        .split(",")
        .map((r) => r.trim().replace("-", ":"))
        .filter(Boolean)
        .map((r) => (r.includes(":") ? r : `${r}:${r}`))
    : undefined;
  return prune({
    type: "hysteria2",
    server: u.host,
    server_port: ports ? undefined : u.port || 443,
    server_ports: ports,
    password: u.userinfo || p(u, "auth", "password"),
    up_mbps: p(u, "upmbps", "up") ? parseInt(p(u, "upmbps", "up")!, 10) : undefined,
    down_mbps: p(u, "downmbps", "down") ? parseInt(p(u, "downmbps", "down")!, 10) : undefined,
    obfs: obfs && obfs !== "none" ? { type: obfs, password: p(u, "obfs-password", "obfs_password", "obfsParam") } : undefined,
    tls: prune({
      enabled: true,
      server_name: p(u, "sni", "peer") || undefined,
      insecure: (truthy(p(u, "insecure", "allowInsecure")) && (!pin || !!keyPin)) || undefined,
      alpn: splitList(p(u, "alpn")),
      certificate_public_key_sha256: keyPin ? [keyPin] : undefined,
    }),
  });
}

function hysteria(u: ParsedURI): Outbound {
  const up = parseInt(p(u, "upmbps", "up") || "100", 10);
  const down = parseInt(p(u, "downmbps", "down") || "100", 10);
  return prune({
    type: "hysteria",
    server: u.host,
    server_port: u.port || 443,
    up_mbps: up,
    down_mbps: down,
    auth_str: p(u, "auth", "auth_str"),
    obfs: p(u, "obfsParam", "obfs-password") ?? (p(u, "obfs") !== "xplus" ? p(u, "obfs") : undefined),
    tls: prune({
      enabled: true,
      server_name: p(u, "peer", "sni"),
      insecure: truthy(p(u, "insecure", "allowInsecure")) || undefined,
      alpn: splitList(p(u, "alpn") || "hysteria"),
    }),
  });
}

function tuic(u: ParsedURI): Outbound {
  return prune({
    type: "tuic",
    server: u.host,
    server_port: u.port || 443,
    uuid: u.user,
    password: u.pass || p(u, "password"),
    congestion_control: p(u, "congestion_control", "congestion-control", "cc") || "bbr",
    udp_relay_mode: p(u, "udp_relay_mode", "udp-relay-mode"),
    zero_rtt_handshake: truthy(p(u, "reduce_rtt", "zero_rtt_handshake")) || undefined,
    tls: prune({
      enabled: true,
      server_name: p(u, "sni", "peer"),
      insecure: truthy(p(u, "allow_insecure", "insecure", "allowInsecure")) || undefined,
      disable_sni: truthy(p(u, "disable_sni")) || undefined,
      alpn: splitList(p(u, "alpn") || "h3"),
    }),
  });
}

function anytls(u: ParsedURI): Outbound {
  return prune({
    type: "anytls",
    server: u.host,
    server_port: u.port || 443,
    password: u.userinfo,
    tls: prune({
      enabled: true,
      server_name: p(u, "sni", "peer"),
      insecure: truthy(p(u, "insecure", "allowInsecure")) || undefined,
      alpn: splitList(p(u, "alpn")),
      utls: utlsFingerprint(p(u, "fp")) ? { enabled: true, fingerprint: utlsFingerprint(p(u, "fp")) } : undefined,
    }),
  });
}

function socks(u: ParsedURI): Outbound {
  let user = u.user;
  let pass = u.pass;
  if (u.userinfo && !u.userinfo.includes(":")) {
    const dec = tryB64(u.userinfo);
    if (dec && dec.includes(":")) [user, pass] = [dec.slice(0, dec.indexOf(":")), dec.slice(dec.indexOf(":") + 1)];
  }
  const version = u.scheme === "socks4" ? "4" : u.scheme === "socks4a" ? "4a" : "5";
  return prune({ type: "socks", server: u.host, server_port: u.port || 1080, version, username: user, password: pass });
}

/** `http(s)://` with credentials, or a bare host:port, is a proxy; anything else is a web page. */
export function isProxyUrl(u: ParsedURI): boolean {
  return !!u.userinfo || (!!u.port && (u.path === "" || u.path === "/") && !Object.keys(u.params).length);
}

function http(u: ParsedURI): Outbound {
  // Subscriptions are full of ordinary web links ("https://t.me/channel").
  if (!isProxyUrl(u)) throw new UnsupportedError("a web address, not a proxy link");
  return prune({
    type: "http",
    server: u.host,
    server_port: u.port || (u.scheme === "https" ? 443 : 80),
    username: u.user,
    password: u.pass,
    tls: u.scheme === "https" ? prune({ enabled: true, server_name: p(u, "sni"), insecure: truthy(p(u, "insecure")) || undefined }) : undefined,
  });
}

function wireguard(u: ParsedURI): Outbound {
  const reserved = p(u, "reserved");
  let res: number[] | undefined;
  if (reserved) {
    if (/^\d+(,\d+){2}$/.test(reserved)) res = reserved.split(",").map(Number);
    else {
      try {
        const bin = atob(reserved);
        res = [...bin].map((c) => c.charCodeAt(0)).slice(0, 3);
      } catch {}
    }
  }
  const address = splitList(p(u, "address", "ip")).map((a) => (a.includes("/") ? a : a.includes(":") ? `${a}/128` : `${a}/32`));
  return prune({
    type: "wireguard",
    mtu: parseInt(p(u, "mtu") || "1408", 10),
    address: address.length ? address : ["172.16.0.2/32"],
    private_key: u.userinfo || p(u, "privatekey", "secretKey"),
    peers: [
      prune({
        address: u.host,
        port: u.port || 51820,
        public_key: p(u, "publickey", "publicKey", "peer_public_key"),
        pre_shared_key: p(u, "presharedkey", "psk", "pre_shared_key"),
        allowed_ips: ["0.0.0.0/0", "::/0"],
        reserved: res,
        persistent_keepalive_interval: p(u, "keepalive") ? parseInt(p(u, "keepalive")!, 10) : undefined,
      }),
    ],
  });
}

function ssh(u: ParsedURI): Outbound {
  return prune({
    type: "ssh",
    server: u.host,
    server_port: u.port || 22,
    user: u.user || "root",
    password: u.pass,
    private_key: p(u, "private_key", "pk"),
    host_key: splitList(p(u, "host_key")),
  });
}

function naive(u: ParsedURI): Outbound {
  const quic = u.scheme === "naive+quic";
  return prune({
    type: "naive",
    server: u.host,
    server_port: u.port || 443,
    username: u.user,
    password: u.pass,
    quic: quic || undefined,
    tls: prune({ enabled: true, server_name: p(u, "sni") }),
  });
}

export interface ParseResult {
  profiles: Profile[];
  skipped: { line: string; reason: string }[];
}

export function defaultName(ob: Outbound): string {
  const server = ob.server ?? ob.peers?.[0]?.address ?? "";
  const port = ob.server_port ?? ob.peers?.[0]?.port ?? "";
  return server ? `${server}:${port}` : ob.type;
}

export function parseLink(line: string): Profile {
  const raw = line.trim();
  const scheme = raw.slice(0, raw.indexOf("://")).toLowerCase();
  let ob: Outbound;
  let name = "";
  switch (scheme) {
    case "vmess": {
      const r = vmess(raw);
      ob = r.ob;
      name = r.name;
      break;
    }
    case "ss": {
      const r = shadowsocks(raw);
      ob = r.ob;
      name = r.name;
      break;
    }
    default: {
      const u = parseURI(raw);
      name = u.name;
      switch (scheme) {
        case "vless":
          ob = vless(u);
          break;
        case "trojan":
          ob = trojan(u);
          break;
        case "hysteria2":
        case "hy2":
          ob = hysteria2(u);
          break;
        case "hysteria":
          ob = hysteria(u);
          break;
        case "tuic":
          ob = tuic(u);
          break;
        case "anytls":
          ob = anytls(u);
          break;
        case "socks":
        case "socks5":
        case "socks5h":
        case "socks4":
        case "socks4a":
          ob = socks(u);
          break;
        case "http":
        case "https":
          ob = http(u);
          break;
        case "wireguard":
        case "wg":
          ob = wireguard(u);
          break;
        case "ssh":
          ob = ssh(u);
          break;
        case "naive+https":
        case "naive+quic":
          ob = naive(u);
          break;
        default:
          throw new UnsupportedError(`unsupported scheme "${scheme}"`);
      }
    }
  }
  return { id: uid(), name: name.trim() || defaultName(ob), outbound: ob };
}

export const LINK_RE = /^(vmess|vless|trojan|ss|hysteria2?|hy2|tuic|anytls|socks[45]?a?h?|https?|wireguard|wg|ssh|naive\+https|naive\+quic):\/\//i;

// ───────────────────────────── generation ─────────────────────────────

function q(params: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "" || v === false) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v === true ? "1" : String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

const hostPort = (h: string, port: number) => `${h.includes(":") ? `[${h}]` : h}:${port}`;

function transportParams(t: any): Record<string, string | undefined> {
  if (!t) return { type: "tcp" };
  switch (t.type) {
    case "ws": {
      let path = t.path || "/";
      if (t.max_early_data) path += `${path.includes("?") ? "&" : "?"}ed=${t.max_early_data}`;
      return { type: "ws", path, host: t.headers?.Host ?? t.headers?.host };
    }
    case "grpc":
      return { type: "grpc", serviceName: t.service_name };
    case "http":
      return { type: "http", path: t.path, host: Array.isArray(t.host) ? t.host.join(",") : t.host };
    case "httpupgrade":
      return { type: "httpupgrade", path: t.path, host: t.host };
    case "quic":
      return { type: "quic" };
  }
  return { type: "tcp" };
}

function tlsParams(tls: any): Record<string, string | boolean | undefined> {
  if (!tls?.enabled) return { security: "none" };
  return {
    security: tls.reality?.enabled ? "reality" : "tls",
    sni: tls.server_name,
    alpn: tls.alpn?.join(","),
    fp: tls.utls?.enabled ? tls.utls.fingerprint : undefined,
    pbk: tls.reality?.public_key,
    sid: tls.reality?.short_id,
    allowInsecure: tls.insecure ? "1" : undefined,
    ech: echParam(tls),
  };
}

export function toLink(pr: Profile): string | null {
  const o = pr.outbound;
  const frag = `#${encodeURIComponent(pr.name)}`;
  switch (o.type) {
    case "vless":
      return `vless://${encodeURIComponent(o.uuid)}@${hostPort(o.server, o.server_port)}${q({
        encryption: "none",
        flow: o.flow,
        ...tlsParams(o.tls),
        ...transportParams(o.transport),
      })}${frag}`;
    case "trojan":
      return `trojan://${encodeURIComponent(o.password)}@${hostPort(o.server, o.server_port)}${q({
        ...tlsParams(o.tls),
        ...transportParams(o.transport),
      })}${frag}`;
    case "vmess": {
      const t = transportParams(o.transport);
      const j = {
        v: "2",
        ps: pr.name,
        add: o.server,
        port: String(o.server_port),
        id: o.uuid,
        aid: String(o.alter_id ?? 0),
        scy: o.security ?? "auto",
        net: t.type,
        type: o.transport?.type === "http" && !o.tls?.enabled ? "http" : "none",
        host: t.host ?? "",
        path: t.type === "grpc" ? t.serviceName ?? "" : t.path ?? "",
        tls: o.tls?.enabled ? "tls" : "",
        sni: o.tls?.server_name ?? "",
        alpn: o.tls?.alpn?.join(",") ?? "",
        fp: o.tls?.utls?.fingerprint ?? "",
      };
      return `vmess://${b64encode(JSON.stringify(j))}`;
    }
    case "shadowsocks": {
      const user = o.method.startsWith("2022-")
        ? `${encodeURIComponent(o.method)}:${encodeURIComponent(o.password)}`
        : b64encode(`${o.method}:${o.password}`, true);
      const plugin = o.plugin ? `${o.plugin}${o.plugin_opts ? `;${o.plugin_opts}` : ""}` : undefined;
      return `ss://${user}@${hostPort(o.server, o.server_port)}${q({ plugin })}${frag}`;
    }
    case "hysteria2":
      return `hysteria2://${encodeURIComponent(o.password ?? "")}@${hostPort(o.server, o.server_port ?? 443)}${q({
        sni: o.tls?.server_name,
        insecure: o.tls?.insecure ? "1" : undefined,
        obfs: o.obfs?.type,
        "obfs-password": o.obfs?.password,
        pinSHA256: o.tls?.certificate_public_key_sha256?.[0],
        mport: o.server_ports?.map((r: string) => r.replace(":", "-")).join(","),
        alpn: o.tls?.alpn?.join(","),
      })}${frag}`;
    case "hysteria":
      return `hysteria://${hostPort(o.server, o.server_port)}${q({
        auth: o.auth_str,
        peer: o.tls?.server_name,
        insecure: o.tls?.insecure ? "1" : undefined,
        upmbps: o.up_mbps,
        downmbps: o.down_mbps,
        alpn: o.tls?.alpn?.join(","),
        obfs: o.obfs ? "xplus" : undefined,
        obfsParam: o.obfs,
      })}${frag}`;
    case "tuic":
      return `tuic://${encodeURIComponent(o.uuid)}:${encodeURIComponent(o.password ?? "")}@${hostPort(o.server, o.server_port)}${q({
        sni: o.tls?.server_name,
        congestion_control: o.congestion_control,
        udp_relay_mode: o.udp_relay_mode,
        alpn: o.tls?.alpn?.join(","),
        allow_insecure: o.tls?.insecure ? "1" : undefined,
      })}${frag}`;
    case "anytls":
      return `anytls://${encodeURIComponent(o.password)}@${hostPort(o.server, o.server_port)}${q({
        sni: o.tls?.server_name,
        insecure: o.tls?.insecure ? "1" : undefined,
        alpn: o.tls?.alpn?.join(","),
        fp: o.tls?.utls?.enabled ? o.tls.utls.fingerprint : undefined,
      })}${frag}`;
    case "socks": {
      const auth = o.username ? `${encodeURIComponent(o.username)}:${encodeURIComponent(o.password ?? "")}@` : "";
      const scheme = o.version === "4" ? "socks4" : o.version === "4a" ? "socks4a" : "socks5";
      return `${scheme}://${auth}${hostPort(o.server, o.server_port)}${frag}`;
    }
    case "http": {
      const auth = o.username ? `${encodeURIComponent(o.username)}:${encodeURIComponent(o.password ?? "")}@` : "";
      return `${o.tls?.enabled ? "https" : "http"}://${auth}${hostPort(o.server, o.server_port)}${frag}`;
    }
    case "wireguard": {
      const peer = o.peers?.[0] ?? {};
      return `wireguard://${encodeURIComponent(o.private_key)}@${hostPort(peer.address, peer.port)}${q({
        publickey: peer.public_key,
        presharedkey: peer.pre_shared_key,
        address: o.address?.join(","),
        mtu: o.mtu,
        reserved: peer.reserved?.join(","),
      })}${frag}`;
    }
    case "naive": {
      const auth = o.username ? `${encodeURIComponent(o.username)}:${encodeURIComponent(o.password ?? "")}@` : "";
      return `naive+${o.quic ? "quic" : "https"}://${auth}${hostPort(o.server, o.server_port)}${frag}`;
    }
    case "ssh": {
      const auth = `${encodeURIComponent(o.user ?? "root")}${o.password ? `:${encodeURIComponent(o.password)}` : ""}@`;
      return `ssh://${auth}${hostPort(o.server, o.server_port)}${frag}`;
    }
  }
  return null;
}

/** Short human summary: "WS · TLS", "Reality · Vision", "gRPC". */
export function describe(o: Outbound): string[] {
  const tags: string[] = [];
  const t = o.transport?.type;
  if (t) tags.push({ ws: "WS", grpc: "gRPC", http: "H2", httpupgrade: "HTTPUpgrade", quic: "QUIC" }[t as string] ?? t);
  if (o.tls?.reality?.enabled) tags.push("Reality");
  else if (o.tls?.enabled && !["hysteria", "hysteria2", "tuic", "anytls", "naive"].includes(o.type)) tags.push("TLS");
  if (o.flow) tags.push("Vision");
  if (o.plugin) tags.push(o.plugin);
  if (o.obfs) tags.push("obfs");
  if (o.server_ports) tags.push("hop");
  if (o.multiplex?.enabled) tags.push("mux");
  return tags;
}

export const PROTOCOL_LABEL: Record<string, string> = {
  vless: "VLESS",
  vmess: "VMess",
  trojan: "Trojan",
  shadowsocks: "SS",
  hysteria2: "Hy2",
  hysteria: "Hy",
  tuic: "TUIC",
  anytls: "AnyTLS",
  socks: "SOCKS",
  http: "HTTP",
  wireguard: "WG",
  ssh: "SSH",
  naive: "Naïve",
  shadowtls: "ShadowTLS",
  chain: "Chain",
  tor: "Tor",
};

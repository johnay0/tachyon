// Subscription / import body parsing: share-link lists (plain or base64),
// sing-box JSON (full config, outbound arrays, single outbound), SIP008, and
// Clash / mihomo YAML.
import { boolCoreTag, FAILSAFE_SCHEMA, load as yamlLoad, mergeTag, nullCoreTag, Schema } from "js-yaml";
import type { Outbound, Profile, SubInfo } from "./types";
import { LINK_RE, parseLink, parseURI, isProxyUrl, defaultName, buildTransport, utlsFingerprint, UnsupportedError, type ParseResult } from "./links";
import { b64decode, prune, safeDecode, tryB64, uid } from "./util";

const PROXY_TYPES = new Set([
  "socks", "http", "shadowsocks", "vmess", "trojan", "naive", "wireguard", "hysteria",
  "shadowtls", "vless", "tuic", "hysteria2", "anytls", "tor", "ssh",
]);

/**
 * Clash files are read with scalars kept as text. Passwords, UUIDs and Reality short IDs
 * are often unquoted, and as YAML numbers `00123456` or `12e4` would come out changed.
 */
const CLASH_SCHEMA = new Schema([...FAILSAFE_SCHEMA.tags, nullCoreTag, boolCoreTag, mergeTag]);

export function parseImport(body: string): ParseResult {
  const text = body.replace(/^﻿/, "").replace(/\u0000/g, "").trim();
  const res: ParseResult = { profiles: [], skipped: [] };
  if (!text) return res;

  // JSON (sing-box / SIP008)
  const json = text.replace(/^(?:(?:\/\/|#)[^\n]*\n\s*|\/\*[^]*?\*\/\s*)+/, ""); // may open with comments
  if (json.startsWith("{") || json.startsWith("[")) {
    try {
      let j: any;
      try {
        j = JSON.parse(json);
      } catch {
        j = JSON.parse(stripJsonComments(json));
      }
      if (fromJson(j, res)) return res;
    } catch {}
  }

  // Clash YAML
  if (/^\s*proxies\s*:/m.test(text)) {
    try {
      const y: any = yamlLoad(text, { schema: CLASH_SCHEMA });
      if (y && Array.isArray(y.proxies)) {
        for (const p of y.proxies) {
          try {
            const pr = fromClash(p);
            if (pr) res.profiles.push(pr);
          } catch (e: any) {
            res.skipped.push({ line: String(p?.name ?? p?.type), reason: e.message });
          }
        }
        return res;
      }
    } catch {}
  }

  // Whole body base64 (recursively)
  if (!LINK_RE.test(text)) {
    const decoded = tryB64(text);
    if (decoded && decoded !== text) return parseImport(decoded);
  }

  // One link per line
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    if (!line.includes("://")) {
      const dec = tryB64(line);
      if (dec && dec.includes("://")) {
        const inner = parseImport(dec);
        res.profiles.push(...inner.profiles);
        res.skipped.push(...inner.skipped);
        continue;
      }
      res.skipped.push({ line: line.slice(0, 80), reason: "not a share link" });
      continue;
    }
    try {
      res.profiles.push(parseLink(line));
    } catch (e: any) {
      res.skipped.push({ line: line.slice(0, 80), reason: e instanceof UnsupportedError ? e.message : `invalid: ${e.message}` });
    }
  }
  return res;
}

/** Turn JSON-with-comments into JSON. Text inside strings is left alone. */
export function stripJsonComments(s: string): string {
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      const start = i++;
      while (i < s.length && s[i] !== '"') i += s[i] === "\\" ? 2 : 1;
      out.push(s.slice(start, i + 1));
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end < 0 ? s.length : end + 1;
    } else if (/\s/.test(c)) {
      continue; // insignificant between tokens
    } else {
      if ((c === "}" || c === "]") && out.at(-1) === ",") out.pop(); // trailing comma
      out.push(c);
    }
  }
  return out.join("");
}

function fromJson(j: any, res: ParseResult): boolean {
  const take = (ob: any) => {
    if (!ob || typeof ob !== "object" || !PROXY_TYPES.has(ob.type)) return;
    const { tag, ...rest } = ob;
    // dial-field detours to other tags cannot survive the import
    delete rest.detour;
    res.profiles.push({ id: uid(), name: String(tag || defaultName(rest)), outbound: rest });
  };
  if (Array.isArray(j)) {
    j.forEach(take);
    return res.profiles.length > 0;
  }
  if (Array.isArray(j.outbounds) || Array.isArray(j.endpoints)) {
    (j.outbounds ?? []).forEach(take);
    (j.endpoints ?? []).forEach(take);
    return true;
  }
  if (Array.isArray(j.servers)) {
    // SIP008
    for (const s of j.servers) {
      res.profiles.push({
        id: uid(),
        name: s.remarks || `${s.server}:${s.server_port}`,
        outbound: prune({
          type: "shadowsocks",
          server: s.server,
          server_port: Number(s.server_port),
          method: s.method,
          password: s.password,
          plugin: s.plugin,
          plugin_opts: s.plugin_opts,
        }),
      });
    }
    return true;
  }
  if (typeof j.type === "string" && PROXY_TYPES.has(j.type)) {
    take(j);
    return true;
  }
  return false;
}

// ───────────────────────────── Clash ─────────────────────────────

function clashTls(p: any, forceOn = false): any {
  const on = forceOn || p.tls === true;
  if (!on) return undefined;
  const tls: any = { enabled: true };
  const sni = p.servername ?? p.sni;
  if (sni) tls.server_name = sni;
  // Clash pins the whole certificate, which sing-box cannot do. As with Hysteria2 links, a
  // server that relies on a pin must not end up accepting any certificate.
  const pinned = /^([0-9a-f]{2}:?){32}$/i.test(String(p.fingerprint ?? ""));
  if (p["skip-cert-verify"] && !pinned) tls.insecure = true;
  if (Array.isArray(p.alpn) && p.alpn.length) tls.alpn = p.alpn;
  const fp = utlsFingerprint(p["client-fingerprint"]);
  if (p["reality-opts"]) {
    tls.reality = prune({ enabled: true, public_key: p["reality-opts"]["public-key"], short_id: p["reality-opts"]["short-id"] ?? undefined });
    tls.utls = { enabled: true, fingerprint: fp || "chrome" };
  } else if (fp) tls.utls = { enabled: true, fingerprint: fp };
  return tls;
}

function clashTransport(p: any): any {
  const net = p.network;
  if (!net || net === "tcp") return undefined;
  const ws = p["ws-opts"] ?? {};
  const grpc = p["grpc-opts"] ?? {};
  const h2 = p["h2-opts"] ?? {};
  const http = p["http-opts"] ?? {};
  let t: any;
  switch (net) {
    case "ws": {
      t = buildTransport("ws", { path: ws.path, host: ws.headers?.Host ?? ws.headers?.host });
      if (ws["max-early-data"]) {
        t.max_early_data = Number(ws["max-early-data"]);
        t.early_data_header_name = ws["early-data-header-name"] || "Sec-WebSocket-Protocol";
      }
      if (ws["v2ray-http-upgrade"]) t = prune({ type: "httpupgrade", path: ws.path, host: ws.headers?.Host });
      return t;
    }
    case "grpc":
      return buildTransport("grpc", { serviceName: grpc["grpc-service-name"] });
    case "h2":
      return buildTransport("h2", { host: (h2.host ?? []).join(","), path: h2.path });
    case "http":
      return prune({ type: "http", host: http.headers?.Host, path: Array.isArray(http.path) ? http.path[0] : http.path, method: http.method });
  }
  throw new UnsupportedError(`network "${net}" is not supported by sing-box`);
}

const cidr = (ip: string | undefined, bits: number) => (ip ? (ip.includes("/") ? ip : `${ip}/${bits}`) : undefined);

/** `[1, 2, 3]` or the same three bytes in base64. */
function wgReserved(v: unknown): number[] | undefined {
  if (Array.isArray(v)) return v.map(Number);
  if (typeof v !== "string" || !v) return undefined;
  try {
    return [...atob(v)].map((c) => c.charCodeAt(0)).slice(0, 3);
  } catch {
    return undefined;
  }
}

function fromClash(p: any): Profile | null {
  const base = { server: String(p.server), server_port: Number(p.port) };
  let ob: Outbound;
  switch (p.type) {
    case "ss": {
      let plugin: string | undefined;
      let plugin_opts: string | undefined;
      if (p.plugin === "obfs") {
        plugin = "obfs-local";
        const o = p["plugin-opts"] ?? {};
        plugin_opts = `obfs=${o.mode ?? "http"}${o.host ? `;obfs-host=${o.host}` : ""}`;
      } else if (p.plugin === "v2ray-plugin") {
        plugin = "v2ray-plugin";
        const o = p["plugin-opts"] ?? {};
        plugin_opts = [o.mode === "websocket" || !o.mode ? "" : `mode=${o.mode}`, o.tls ? "tls" : "", o.host ? `host=${o.host}` : "", o.path ? `path=${o.path}` : ""]
          .filter(Boolean)
          .join(";");
      } else if (p.plugin === "shadow-tls") {
        throw new UnsupportedError("shadow-tls plugin is not supported for import");
      } else if (p.plugin) throw new UnsupportedError(`plugin ${p.plugin} unsupported`);
      ob = prune({ type: "shadowsocks", ...base, method: p.cipher, password: String(p.password), plugin, plugin_opts, udp_over_tcp: p["udp-over-tcp"] || undefined });
      break;
    }
    case "vmess":
      ob = prune({
        type: "vmess",
        ...base,
        uuid: p.uuid,
        security: p.cipher || "auto",
        alter_id: Number(p.alterId ?? 0),
        tls: clashTls(p),
        transport: clashTransport(p),
        packet_encoding: "xudp",
      });
      break;
    case "vless":
      ob = prune({
        type: "vless",
        ...base,
        uuid: p.uuid,
        flow: p.flow || undefined,
        tls: clashTls(p),
        transport: clashTransport(p),
        packet_encoding: "xudp",
      });
      break;
    case "trojan":
      ob = prune({ type: "trojan", ...base, password: String(p.password), tls: clashTls(p, true), transport: clashTransport(p) });
      break;
    case "hysteria2": {
      const ports = p.ports ? String(p.ports).split(/[,/]/).map((r: string) => r.trim().replace("-", ":")).filter(Boolean) : undefined;
      ob = prune({
        type: "hysteria2",
        server: base.server,
        server_port: ports ? undefined : base.server_port,
        server_ports: ports?.map((r: string) => (r.includes(":") ? r : `${r}:${r}`)),
        password: p.password ?? p.auth,
        up_mbps: parseInt(p.up, 10) || undefined,
        down_mbps: parseInt(p.down, 10) || undefined,
        obfs: p.obfs ? { type: p.obfs, password: p["obfs-password"] } : undefined,
        tls: clashTls(p, true),
      });
      break;
    }
    case "hysteria":
      ob = prune({
        type: "hysteria",
        ...base,
        up_mbps: parseInt(p.up, 10) || 100,
        down_mbps: parseInt(p.down, 10) || 100,
        auth_str: p["auth-str"] ?? p.auth_str,
        obfs: p.obfs,
        tls: { ...clashTls(p, true), alpn: p.alpn ?? ["hysteria"] },
      });
      break;
    case "tuic":
      ob = prune({
        type: "tuic",
        ...base,
        uuid: p.uuid,
        password: p.password,
        congestion_control: p["congestion-controller"] || "bbr",
        udp_relay_mode: p["udp-relay-mode"],
        zero_rtt_handshake: p["reduce-rtt"] || undefined,
        tls: { ...clashTls(p, true), alpn: p.alpn ?? ["h3"], disable_sni: p["disable-sni"] || undefined },
      });
      break;
    case "anytls":
      ob = prune({ type: "anytls", ...base, password: String(p.password), tls: clashTls(p, true) });
      break;
    case "socks5":
      ob = prune({ type: "socks", ...base, version: "5", username: p.username, password: p.password });
      break;
    case "http":
      ob = prune({ type: "http", ...base, username: p.username, password: p.password, tls: clashTls(p) });
      break;
    case "ssh":
      ob = prune({ type: "ssh", ...base, user: p.username, password: p.password, private_key: p["private-key"] });
      break;
    case "wireguard":
      ob = prune({
        type: "wireguard",
        mtu: Number(p.mtu) || 1408,
        address: [cidr(p.ip, 32), cidr(p.ipv6, 128)].filter(Boolean),
        private_key: p["private-key"],
        peers: [
          prune({
            address: base.server,
            port: base.server_port,
            public_key: p["public-key"],
            pre_shared_key: p["pre-shared-key"],
            allowed_ips: ["0.0.0.0/0", "::/0"],
            reserved: wgReserved(p.reserved),
          }),
        ],
      });
      break;
    default:
      throw new UnsupportedError(`clash type "${p.type}" unsupported`);
  }
  return { id: uid(), name: String(p.name ?? defaultName(ob)), outbound: ob };
}

// ───────────────────────────── headers ─────────────────────────────

const maybeB64 = (v: string | null | undefined): string | undefined => {
  if (!v) return undefined;
  if (v.startsWith("base64:")) {
    try {
      return b64decode(v.slice(7));
    } catch {
      return v;
    }
  }
  return v;
};

export function parseSubInfo(headers: Headers): SubInfo {
  const info: SubInfo = {};
  const ui = headers.get("subscription-userinfo");
  if (ui) {
    for (const part of ui.split(";")) {
      const [k, v] = part.split("=").map((s) => s.trim());
      const n = Number(v);
      if (!isFinite(n)) continue;
      if (k === "upload") info.upload = n;
      else if (k === "download") info.download = n;
      else if (k === "total") info.total = n;
      else if (k === "expire") info.expire = n;
    }
  }
  info.title = maybeB64(headers.get("profile-title"));
  info.webPage = headers.get("profile-web-page-url") ?? undefined;
  info.announce = maybeB64(headers.get("announce"));
  const cd = headers.get("content-disposition");
  if (!info.title && cd) {
    const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    if (m) info.title = safeDecode(m[1]).replace(/\.(ya?ml|json|txt)$/i, "");
  }
  return prune(info);
}

/** `profile-update-interval` is in hours. Returns minutes. */
export function parseUpdateInterval(headers: Headers): number | undefined {
  const v = headers.get("profile-update-interval") ?? headers.get("x-profile-update-interval");
  if (!v) return undefined;
  const n = parseFloat(v);
  return isFinite(n) && n > 0 ? Math.round(n * 60) : undefined;
}

// ───────────────────────────── subscription links ─────────────────────────────

/**
 * Recognize a line that points at a subscription: a plain URL, or one of the
 * "import into app" links that providers put behind their buttons.
 */
export function subscriptionLink(line: string): { url: string; name: string } | null {
  const s = line.trim();
  if (!s || /\s/.test(s)) return null;
  const isWeb = (u: string) => /^https?:\/\/[^/]/i.test(u);
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  if (scheme === "http" || scheme === "https") {
    const u = parseURI(s);
    return u.host && !isProxyUrl(u) ? { url: s, name: "" } : null;
  }
  if (scheme === "sub") {
    const url = tryB64(s.slice(6).split("#")[0]) ?? "";
    return isWeb(url) ? { url, name: safeDecode(s.split("#")[1] ?? "") } : null;
  }
  if (scheme === "hiddify" && isWeb(s.slice("hiddify://import/".length))) {
    const [url, name] = s.slice("hiddify://import/".length).split("#");
    return { url, name: safeDecode(name ?? "") };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/(import-remote-profile|install-config|install-sub)\/?\?/i.test(s)) {
    const u = parseURI(s);
    return isWeb(u.params.url ?? "") ? { url: u.params.url, name: u.params.name || u.name } : null;
  }
  return null;
}

/**
 * Pasted text: share links, whole configs and subscription links in any mix. Next to
 * servers, a plain web address is most likely a channel or a website, not a subscription.
 */
export function parsePaste(text: string): { subscriptions: { url: string; name: string }[]; result: ParseResult } {
  const subscriptions: { url: string; name: string }[] = [];
  const web: { url: string; name: string }[] = [];
  const rest: string[] = [];
  for (const line of text.trim().split(/\r?\n/)) {
    const sub = subscriptionLink(line);
    if (!sub) rest.push(line);
    else (/^https?:/i.test(line.trim()) ? web : subscriptions).push(sub);
  }
  const result = parseImport(rest.join("\n"));
  if (result.profiles.length || subscriptions.length) result.skipped.push(...web.map((w) => ({ line: w.url, reason: "a web address, not a proxy link" })));
  else subscriptions.push(...web);
  return { subscriptions, result };
}

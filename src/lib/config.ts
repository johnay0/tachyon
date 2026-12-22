// sing-box configuration builder (targets sing-box 1.14 / 1.13 format:
// typed DNS servers, rule actions, endpoints, no legacy special outbounds).
import type { Outbound, Profile, RouteRule, Routing, Settings } from "./types";
import { ADS_RULESET, PRIVATE_CIDRS, ruleSetFor, type RuleSetRef } from "./presets";
import { clone, isCidr, isIP, prune } from "./util";

export const CLASH_MODE = { rule: "Rule", global: "Global", direct: "Direct" } as const;

export const AUTO = "auto";

export interface BuildInput {
  settings: Settings;
  routing: Routing;
  /** Profiles of the active group, in display order. */
  profiles: Profile[];
  /** Lookup for chain hops (all groups). */
  lookup: (id: string) => Profile | undefined;
  /** Profile id, or AUTO for the fastest server of the group. */
  selected: string;
  /** Profiles sing-box refused to load. One bad server must not take the group down. */
  skip?: ReadonlySet<string>;
  tun: boolean;
  api: { port: number; secret: string };
  /** Local path of a downloaded rule-set, or undefined when not available. */
  ruleSetPath: (ref: RuleSetRef) => string | undefined;
  platform: string;
}

export interface BuildResult {
  config: any;
  missing: RuleSetRef[];
}

// ───────────────────────────── outbounds ─────────────────────────────

const isEndpoint = (o: Outbound) => o.type === "wireguard";

/** Expand a profile into one or more tagged sing-box objects (chains clone their hops). */
export function expandProfile(p: Profile, lookup: (id: string) => Profile | undefined, tag = p.id): { outbounds: any[]; endpoints: any[] } {
  const outbounds: any[] = [];
  const endpoints: any[] = [];
  const push = (o: any) => (isEndpoint(o) ? endpoints : outbounds).push(o);
  if (p.outbound.type === "chain") {
    // A shorter chain is not a harmless fallback: it would exit from a different server.
    const hops = (p.chain ?? []).map(lookup).filter((x): x is Profile => !!x && x.outbound.type !== "chain");
    if (hops.length === 0) throw new Error(`chain "${p.name}" has no valid hops`);
    if (hops.length < p.chain!.length) throw new Error(`chain "${p.name}" uses a server that was deleted`);
    hops.forEach((hop, i) => {
      const t = i === hops.length - 1 ? tag : `${tag}~${i}`;
      const o: any = { ...clone(hop.outbound), tag: t };
      delete o.detour;
      if (i > 0) o.detour = `${tag}~${i - 1}`;
      push(o);
    });
  } else {
    const o: any = { ...clone(p.outbound), tag };
    delete o.detour;
    push(o);
  }
  return { outbounds, endpoints };
}

// ───────────────────────────── DNS ─────────────────────────────

const DNS_TYPES = ["udp", "tcp", "tls", "https", "h3", "quic"];

/** True when `addr` is something dnsServer() can turn into a usable server. */
export function isDnsAddress(addr: string): boolean {
  const s = dnsServer(addr, "x");
  if (s.type === "local" || s.type === "dhcp") return true;
  return DNS_TYPES.includes(s.type) && /^[a-z0-9.:_-]+$/i.test(s.server) && !(s.server_port > 65535);
}

export function dnsServer(addr: string, tag: string, detour?: string): any {
  const a = addr.trim();
  if (!a || a === "local" || a === "system") return { type: "local", tag };
  if (a.startsWith("dhcp")) {
    const iface = a.replace(/^dhcp:\/\//, "").replace(/^dhcp$/, "");
    return prune({ type: "dhcp", tag, interface: iface && iface !== "auto" ? iface : undefined });
  }
  let scheme = "udp";
  let rest = a;
  const m = a.match(/^([a-z0-9+]+):\/\/(.*)$/i);
  if (m) {
    scheme = m[1].toLowerCase();
    rest = m[2];
  }
  if (scheme === "doh") scheme = "https";
  if (scheme === "doq") scheme = "quic";
  if (scheme === "dot") scheme = "tls";
  let path: string | undefined;
  const slash = rest.indexOf("/");
  if (slash >= 0) {
    path = rest.slice(slash);
    rest = rest.slice(0, slash);
  }
  let host = rest;
  let port: number | undefined;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    const after = host.slice(end + 1);
    host = host.slice(1, end);
    if (after.startsWith(":")) port = parseInt(after.slice(1), 10);
  } else if ((host.match(/:/g) ?? []).length === 1) {
    const [h, pt] = host.split(":");
    host = h;
    port = parseInt(pt, 10);
  }
  const server: any = { type: scheme, tag, server: host };
  if (port) server.server_port = port;
  if ((scheme === "https" || scheme === "h3") && path && path !== "/dns-query") server.path = path;
  if (!isIP(host)) server.domain_resolver = "dns-local";
  if (detour) server.detour = detour;
  return server;
}

// ───────────────────────────── rules ─────────────────────────────

interface Compiled {
  /** Domain/IP/rule-set matchers (OR'ed together in one sing-box rule). */
  dest: any;
  process: any;
  port: any;
  misc: any;
  /** Domain-only part for DNS rules. */
  dns: any;
  hasIp: boolean;
  refs: RuleSetRef[];
  /** Some matcher could not be used (rule-set not downloaded, typo). */
  partial: boolean;
}

const MATCHER_ALIAS: Record<string, string> = { full: "domain", domain_suffix: "suffix", regexp: "regex", cidr: "ip" };
const MATCHER_KINDS = new Set(["domain", "suffix", "keyword", "regex", "ip", "geosite", "geoip", "ruleset", "process", "path", "port", "network", "protocol"]);

/** sing-box uses Go's regular expressions: inline flags are fine, lookaround and backreferences are not. */
function isGoRegex(re: string): boolean {
  if (/\(\?<?[=!]|\\[1-9]/.test(re)) return false;
  try {
    return !!new RegExp(re.replace(/\(\?[imsU-]+\)/g, "").replace(/\(\?[imsU-]+:/g, "(?:").replace(/\(\?P</g, "(?<"));
  } catch {
    return false;
  }
}

/**
 * Split one matcher line into kind and value. Things people paste without a prefix are
 * understood too: `example.com`, `*.example.com`, `1.1.1.1`, `10.0.0.0/8`, a page URL or
 * a rule-set URL. Returns null for blank lines and comments, `unknown` for typos.
 */
export function parseMatcher(raw: string): { kind: string; val: string } | null {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  const domain = (v: string) => v.replace(/^\*?\./, "").toLowerCase();
  if (isCidr(line)) return { kind: "ip", val: line };
  if (/^https?:\/\//i.test(line)) {
    if (/\.(srs|json)([?#]|$)/i.test(line)) return { kind: "ruleset", val: line };
    const host = line.replace(/^https?:\/\/(?:[^/@]*@)?/i, "").match(/^(\[[^\]]+\]|[^/:?#]+)/)?.[1].replace(/^\[|\]$/g, "") ?? "";
    return isIP(host) ? { kind: "ip", val: host } : { kind: "suffix", val: domain(host) };
  }
  const i = line.indexOf(":");
  if (i < 0) return { kind: /^[\d.]+(\/|$)/.test(line) ? "unknown" : "suffix", val: domain(line) }; // "10.0.0.300"
  const prefix = line.slice(0, i).trim().toLowerCase();
  const kind = MATCHER_ALIAS[prefix] ?? prefix;
  const val = line.slice(i + 1).trim();
  if (!MATCHER_KINDS.has(kind) || !val) return { kind: "unknown", val: line };
  if (kind === "ip" && val !== "private" && !isCidr(val)) return { kind: "unknown", val: line };
  if (kind === "port" && (!/^(\d+|\d*[-:]\d+|\d+[-:]\d*)$/.test(val) || val.split(/[-:]/).some((n) => Number(n) > 65535))) return { kind: "unknown", val: line };
  if (kind === "regex" && !isGoRegex(val)) return { kind: "unknown", val: line };
  if (kind === "suffix") return { kind, val: domain(val) };
  return { kind, val: kind === "domain" || kind === "keyword" ? val.toLowerCase() : val };
}

const add = (obj: any, k: string, v: any) => ((obj[k] ??= []).push(v), obj);

export function compileMatchers(match: string[], routing: Routing, ruleSetPath: BuildInput["ruleSetPath"], missing: RuleSetRef[]): Compiled {
  const c: Compiled = { dest: {}, process: {}, port: {}, misc: {}, dns: {}, hasIp: false, refs: [], partial: false };
  for (const raw of match) {
    const m = parseMatcher(raw);
    if (!m) continue;
    const { kind, val } = m;
    switch (kind) {
      case "domain":
      case "suffix":
      case "keyword":
      case "regex": {
        const field = kind === "domain" ? "domain" : `domain_${kind}`;
        add(c.dest, field, val);
        add(c.dns, field, val);
        break;
      }
      case "ip":
        if (val === "private") c.dest.ip_is_private = true;
        else add(c.dest, "ip_cidr", val.includes("/") ? val : val.includes(":") ? `${val}/128` : `${val}/32`);
        c.hasIp = true;
        break;
      case "geosite":
      case "geoip":
      case "ruleset": {
        const ref = ruleSetFor(`${kind}:${val}`, routing.mirror);
        if (!ref) break;
        if (!ruleSetPath(ref)) {
          c.partial = true;
          if (!missing.some((m) => m.tag === ref.tag)) missing.push(ref);
          break;
        }
        c.refs.push(ref);
        add(c.dest, "rule_set", ref.tag);
        if (ref.kind === "domain") add(c.dns, "rule_set", ref.tag);
        if (ref.kind !== "domain") c.hasIp = true;
        break;
      }
      case "process":
        add(c.process, "process_name", val);
        break;
      case "path":
        add(c.process, "process_path", val);
        break;
      case "port": {
        if (val.includes("-") || val.includes(":")) add(c.port, "port_range", val.replace("-", ":"));
        else if (/^\d+$/.test(val)) add(c.port, "port", parseInt(val, 10));
        break;
      }
      case "network":
        add(c.misc, "network", val.toLowerCase());
        break;
      case "protocol":
        add(c.misc, "protocol", val.toLowerCase());
        break;
      default:
        c.partial = true;
    }
  }
  return c;
}

function action(outbound: RouteRule["outbound"]) {
  return outbound === "block" ? { action: "reject" } : { action: "route", outbound };
}

// ───────────────────────────── build ─────────────────────────────

export function buildConfig(input: BuildInput): BuildResult {
  const { settings: s, routing, profiles, tun } = input;
  const missing: RuleSetRef[] = [];
  const usedRefs = new Map<string, RuleSetRef>();

  // outbounds
  const outbounds: any[] = [];
  const endpoints: any[] = [];
  const tags: string[] = [];
  const skip = input.skip;
  for (const p of profiles) {
    if (skip && p.id !== input.selected && (skip.has(p.id) || p.chain?.some((id) => skip.has(id)))) continue;
    try {
      const ex = expandProfile(p, input.lookup);
      outbounds.push(...ex.outbounds);
      endpoints.push(...ex.endpoints);
      tags.push(p.id);
    } catch (e) {
      // A broken chain elsewhere in the group is skipped; the selected one must not be.
      if (p.id === input.selected) throw e;
    }
  }
  // Never "connect" with nothing but the direct route.
  if (!tags.length) throw new Error("no usable servers in this group");
  const auto = s.autoSelect && tags.length > 1;
  let selected = input.selected;
  if (selected !== AUTO && !tags.includes(selected)) selected = tags[0];
  if (selected === AUTO && !auto) selected = tags[0];
  const selectorMembers = [...(auto ? [AUTO] : []), ...tags];
  const head: any[] = [
    {
      type: "selector",
      tag: "proxy",
      outbounds: selectorMembers,
      default: selected,
      interrupt_exist_connections: s.closeOnSwitch,
    },
  ];
  if (auto) {
    head.push({
      type: "urltest",
      tag: AUTO,
      outbounds: tags,
      url: s.testUrl,
      interval: "10m",
      tolerance: 50,
    });
  }

  // route rules
  const rules: any[] = [];
  if (s.sniff || tun) rules.push({ action: "sniff" });
  rules.push({ protocol: "dns", action: "hijack-dns" });
  if (tun) rules.push({ port: 53, action: "hijack-dns" });
  rules.push({ clash_mode: CLASH_MODE.direct, action: "route", outbound: "direct" });
  rules.push({ clash_mode: CLASH_MODE.global, action: "route", outbound: "proxy" });
  if (routing.bypassLan) rules.push({ ip_is_private: true, action: "route", outbound: "direct" });

  const dnsRules: any[] = [
    { clash_mode: CLASH_MODE.direct, action: "route", server: "dns-direct" },
    { clash_mode: CLASH_MODE.global, action: "route", server: "dns-remote" },
  ];

  const userRules: RouteRule[] = routing.rules.filter((r) => r.enabled && r.match.length);
  if (routing.blockAds) userRules.unshift({ id: "ads", enabled: true, outbound: "block", match: [ADS_RULESET] });

  let resolved = false;
  for (const rule of userRules) {
    const c = compileMatchers(rule.match, routing, input.ruleSetPath, missing);
    c.refs.forEach((r) => usedRefs.set(r.tag, r));
    const act = action(rule.outbound);
    const misc = c.misc;
    const hasDest = Object.keys(c.dest).length > 0;
    if (hasDest && c.hasIp && routing.resolveIp && !resolved) {
      rules.push({ action: "resolve" });
      resolved = true;
    }
    if (hasDest) rules.push({ ...c.dest, ...misc, ...act });
    if (Object.keys(c.process).length) rules.push({ ...c.process, ...misc, ...act });
    if (Object.keys(c.port).length) rules.push({ ...c.port, ...misc, ...act });
    // Without its missing rule-set, "geosite:x + network:udp" would match all UDP.
    const onlyMisc = !hasDest && !Object.keys(c.process).length && !Object.keys(c.port).length && Object.keys(misc).length;
    if (onlyMisc && !c.partial) rules.push({ ...misc, ...act });
    // "Block UDP to youtube.com" must not stop the name from resolving for TCP, and a DNS
    // query cannot tell which one is about to follow.
    if (Object.keys(c.dns).length && !Object.keys(misc).length) {
      if (rule.outbound === "block") dnsRules.push({ ...c.dns, action: "reject" });
      else dnsRules.push({ ...c.dns, action: "route", server: rule.outbound === "direct" ? "dns-direct" : "dns-remote" });
    }
  }

  // DNS
  const fakeip = tun && routing.dns.fakeip;
  const servers: any[] = [
    { type: "local", tag: "dns-local" },
    dnsServer(routing.dns.remote || "https://1.1.1.1/dns-query", "dns-remote", "proxy"),
    dnsServer(routing.dns.direct || "local", "dns-direct"),
  ];
  if (fakeip) {
    servers.push({ type: "fakeip", tag: "dns-fake", inet4_range: "198.18.0.0/15", inet6_range: "fc00::/18" });
    dnsRules.push({ query_type: ["A", "AAAA"], action: "route", server: "dns-fake" });
  }

  const ruleSets = [...usedRefs.values()].map((ref) => ({
    type: "local",
    tag: ref.tag,
    format: /\.json(\?|$)/i.test(ref.url) ? "source" : "binary",
    path: input.ruleSetPath(ref)!,
  }));

  // inbounds
  const inbounds: any[] = [
    prune({
      type: "mixed",
      tag: "mixed-in",
      listen: s.allowLan ? "::" : "127.0.0.1",
      listen_port: s.mixedPort,
      users: s.authUser ? [{ username: s.authUser, password: s.authPass }] : undefined,
    }),
  ];
  if (tun) {
    inbounds.push(
      prune({
        type: "tun",
        tag: "tun-in",
        interface_name: input.platform === "linux" ? "tachyon" : undefined,
        address: s.tunIpv6 ? ["172.19.0.1/30", "fdfe:dcba:9876::1/126"] : ["172.19.0.1/30"],
        mtu: s.tunMtu || 9000,
        auto_route: true,
        strict_route: s.tunStrictRoute,
        stack: s.tunStack,
        route_exclude_address: routing.bypassLan ? PRIVATE_CIDRS.filter((c) => s.tunIpv6 || !c.includes(":")) : undefined,
      }),
    );
  }

  const config = {
    log: { level: s.logLevel, timestamp: true },
    dns: prune({
      servers,
      rules: dnsRules,
      final: routing.final === "direct" ? "dns-direct" : "dns-remote",
      strategy: routing.dns.strategy || (tun && !s.tunIpv6 ? "ipv4_only" : undefined),
    }),
    endpoints: endpoints.length ? endpoints : undefined,
    inbounds,
    outbounds: [...head, ...outbounds, { type: "direct", tag: "direct" }],
    route: prune({
      rules,
      rule_set: ruleSets,
      final: routing.final === "direct" ? "direct" : "proxy",
      auto_detect_interface: true,
      find_process: true,
      default_domain_resolver: "dns-direct",
    }),
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${input.api.port}`,
        secret: input.api.secret,
        default_mode: CLASH_MODE[s.mode],
        access_control_allow_private_network: true,
      },
      cache_file: prune({
        enabled: true,
        path: tun ? "cache-tun.db" : "cache.db",
        store_fakeip: fakeip || undefined,
      }),
    },
  };
  if (!config.endpoints) delete (config as any).endpoints;
  return { config, missing };
}

/** Minimal config for latency-testing profiles without touching the main core. */
export function buildTestConfig(profiles: Profile[], lookup: (id: string) => Profile | undefined, api: { port: number; secret: string }): { config: any; tags: string[] } {
  const outbounds: any[] = [];
  const endpoints: any[] = [];
  const tags: string[] = [];
  for (const p of profiles) {
    try {
      const ex = expandProfile(p, lookup);
      outbounds.push(...ex.outbounds);
      endpoints.push(...ex.endpoints);
      tags.push(p.id);
    } catch {}
  }
  const config: any = {
    log: { level: "warn", timestamp: false },
    dns: { servers: [{ type: "local", tag: "dns-local" }] },
    outbounds: [...outbounds, { type: "direct", tag: "direct" }],
    route: { final: "direct", auto_detect_interface: true, default_domain_resolver: "dns-local" },
    experimental: { clash_api: { external_controller: `127.0.0.1:${api.port}`, secret: api.secret } },
  };
  if (endpoints.length) config.endpoints = endpoints;
  return { config, tags };
}

/** Every rule-set the current routing needs, for pre-download. */
export function requiredRuleSets(routing: Routing): RuleSetRef[] {
  const out = new Map<string, RuleSetRef>();
  const lines = routing.rules.filter((r) => r.enabled).flatMap((r) => r.match);
  if (routing.blockAds) lines.push(ADS_RULESET);
  for (const l of lines) {
    const m = parseMatcher(l);
    const ref = m && ["geosite", "geoip", "ruleset"].includes(m.kind) ? ruleSetFor(`${m.kind}:${m.val}`, routing.mirror) : null;
    if (ref) out.set(ref.tag, ref);
  }
  return [...out.values()];
}

/**
 * Which profile a sing-box start-up error is about. Errors name the outbound by position
 * (`initialize outbound[3]: …`, `outbounds[3].tls: …`) or by tag (`… for outbound[abc]`,
 * `start endpoint/wireguard[abc]: …`).
 */
export function offendingProfile(msg: string, config: any): string | undefined {
  const m = msg.match(/(outbound|endpoint)(?:s|\/[\w-]+)?\[([^\]]+)\]/);
  if (!m) return undefined;
  const list: any[] = (m[1] === "outbound" ? config.outbounds : config.endpoints) ?? [];
  const tag = list.some((o) => o.tag === m[2]) ? m[2] : /^\d+$/.test(m[2]) ? list[parseInt(m[2], 10)]?.tag : undefined;
  return tag?.split("~")[0];
}

/** Strip the log prefix and position from a sing-box error. */
export const configErrorReason = (msg: string) =>
  msg
    .replace(/^.*?(?:FATAL|ERROR|PANIC)(?:\[\d+\])?\s*/s, "")
    .replace(/^.*?(?:outbound|endpoint)(?:s|\/[\w-]+)?\[[^\]]+\][:.]?\s*/, "")
    .replace(/[:\s]+$/, "");

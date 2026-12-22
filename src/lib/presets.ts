import type { RouteRule, Routing, RoutingPreset, Settings } from "./types";
import { uid } from "./util";
import { singbox, version } from "../../package.json";

export const SINGBOX_VERSION = singbox;
export const APP_VERSION = version;

export const DEFAULT_SETTINGS: Settings = {
  lang: "en",
  theme: "dark",
  accent: "#8b7bff",
  selectedGroup: "",
  selectedProfile: "",
  mode: "rule",
  systemProxy: true,
  tun: false,
  autoConnect: false,
  startMinimized: false,
  closeToTray: true,
  resume: false,
  mixedPort: 2080,
  allowLan: false,
  authUser: "",
  authPass: "",
  bypass: ["localhost", "127.0.0.1", "::1", "10.*", "172.16.*", "192.168.*", "*.local"],
  tunStack: "mixed",
  tunMtu: 9000,
  tunStrictRoute: true,
  tunIpv6: true,
  testUrl: "https://www.gstatic.com/generate_204",
  testTimeout: 5000,
  testConcurrency: 16,
  subUA: `Tachyon/${APP_VERSION}`,
  subUpdateViaProxy: false,
  logLevel: "info",
  sniff: true,
  closeOnSwitch: true,
  autoSelect: true,
};

/** Update interval for subscriptions that do not ask for a specific one (minutes). */
export const DEFAULT_SUB_INTERVAL = 720;

export const UA_PRESETS = [`Tachyon/${APP_VERSION}`, `sing-box ${SINGBOX_VERSION}`, "v2rayN/7.0", "clash-verge/v2.0", "ClashMeta"];

export const REMOTE_DNS_PRESETS = [
  "https://1.1.1.1/dns-query",
  "https://8.8.8.8/dns-query",
  "https://dns.quad9.net/dns-query",
  "tls://1.1.1.1",
  "tls://8.8.8.8",
  "1.1.1.1",
  "8.8.8.8",
];

export const DIRECT_DNS_PRESETS = [
  "local",
  "dhcp://auto",
  "https://223.5.5.5/dns-query",
  "https://1.12.12.12/dns-query",
  "223.5.5.5",
  "119.29.29.29",
  "178.22.122.100",
  "https://77.88.8.8/dns-query",
  "77.88.8.8",
];

const r = (outbound: RouteRule["outbound"], match: string[], name?: string): RouteRule => ({
  id: uid(),
  enabled: true,
  outbound,
  match,
  name,
});

export interface PresetInfo {
  id: RoutingPreset;
  title: string;
  desc: string;
  flag: string;
  directDns?: string;
}

export const PRESETS: PresetInfo[] = [
  { id: "global", title: "Global", desc: "Everything through the proxy", flag: "🌐" },
  { id: "lan", title: "Bypass LAN", desc: "Local network goes direct", flag: "🏠" },
  { id: "cn", title: "Bypass China", desc: "Chinese sites and IPs go direct", flag: "🇨🇳", directDns: "https://223.5.5.5/dns-query" },
  { id: "ir", title: "Bypass Iran", desc: "Iranian sites and IPs go direct", flag: "🇮🇷", directDns: "local" },
  { id: "ru", title: "Bypass Russia", desc: "Russian sites and IPs go direct", flag: "🇷🇺", directDns: "local" },
];

export function presetRules(id: RoutingPreset): RouteRule[] {
  switch (id) {
    case "cn":
      return [r("direct", ["geosite:cn", "geoip:cn"], "China")];
    case "ir":
      return [r("direct", ["geosite:category-ir", "suffix:ir", "geoip:ir"], "Iran")];
    case "ru":
      return [r("direct", ["geosite:category-ru", "suffix:ru", "suffix:su", "suffix:xn--p1ai", "geoip:ru"], "Russia")];
    default:
      return [];
  }
}

export const DEFAULT_ROUTING: Routing = {
  preset: "lan",
  rules: [],
  final: "proxy",
  bypassLan: true,
  blockAds: false,
  resolveIp: false,
  dns: { remote: "https://1.1.1.1/dns-query", direct: "local", fakeip: false, strategy: "" },
  mirror: "github",
};

/** Matcher prefixes accepted in rules (one per line). */
export const MATCHERS: { prefix: string; label: string; example: string }[] = [
  { prefix: "domain", label: "Exact domain", example: "domain:example.com" },
  { prefix: "suffix", label: "Domain suffix", example: "suffix:google.com" },
  { prefix: "keyword", label: "Domain keyword", example: "keyword:youtube" },
  { prefix: "regex", label: "Domain regex", example: "regex:^ads\\." },
  { prefix: "geosite", label: "Geosite rule-set", example: "geosite:netflix" },
  { prefix: "geoip", label: "GeoIP rule-set", example: "geoip:jp" },
  { prefix: "ip", label: "IP / CIDR", example: "ip:1.1.1.1/32" },
  { prefix: "process", label: "Process name", example: "process:telegram.exe" },
  { prefix: "path", label: "Process path", example: "path:/usr/bin/curl" },
  { prefix: "port", label: "Port / range", example: "port:443  ·  port:1000-2000" },
  { prefix: "network", label: "Network", example: "network:udp" },
  { prefix: "protocol", label: "Sniffed protocol", example: "protocol:bittorrent" },
  { prefix: "ruleset", label: "Rule-set URL", example: "ruleset:https://…/list.srs" },
];

export interface RuleSetRef {
  tag: string;
  kind: "domain" | "ip" | "mixed";
  url: string;
}

const MIRRORS: Record<Routing["mirror"], (repo: string, file: string) => string> = {
  github: (repo, file) => `https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${file}`,
  jsdelivr: (repo, file) => `https://cdn.jsdelivr.net/gh/SagerNet/${repo}@rule-set/${file}`,
  fastly: (repo, file) => `https://fastly.jsdelivr.net/gh/SagerNet/${repo}@rule-set/${file}`,
};

/** Hash a URL into a stable short tag for custom rule-sets. */
function hashTag(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function ruleSetFor(matcher: string, mirror: Routing["mirror"]): RuleSetRef | null {
  const i = matcher.indexOf(":");
  const kind = matcher.slice(0, i).trim().toLowerCase();
  const val = matcher.slice(i + 1).trim();
  if (!val) return null;
  if (kind === "geosite") {
    const name = val.toLowerCase();
    return { tag: `geosite-${name}`, kind: "domain", url: MIRRORS[mirror]("sing-geosite", `geosite-${name}.srs`) };
  }
  if (kind === "geoip") {
    const name = val.toLowerCase();
    return { tag: `geoip-${name}`, kind: "ip", url: MIRRORS[mirror]("sing-geoip", `geoip-${name}.srs`) };
  }
  if (kind === "ruleset") {
    const file = val.split("/").pop()?.split("?")[0] ?? "rules";
    const base = file.replace(/\.(srs|json)$/i, "").replace(/[^a-z0-9_-]/gi, "-").toLowerCase().slice(0, 32);
    return { tag: `rs-${base}-${hashTag(val)}`, kind: "mixed", url: val };
  }
  return null;
}

/** The same rule-set on every mirror, preferred one first; custom URLs have only one source. */
export function ruleSetUrls(ref: RuleSetRef, mirror: Routing["mirror"]): string[] {
  const m = ref.tag.match(/^(geosite|geoip)-/);
  if (!m || ref.kind === "mixed") return [ref.url];
  const order = [mirror, ...(Object.keys(MIRRORS) as Routing["mirror"][]).filter((k) => k !== mirror)];
  return order.map((k) => MIRRORS[k](`sing-${m[1]}`, `${ref.tag}.srs`));
}

export const ADS_RULESET = "geosite:category-ads-all";

export const PRIVATE_CIDRS = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4",
  "255.255.255.255/32",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
  "::1/128",
];

export const ACCENTS = ["#8b7bff", "#5eeaff", "#34d399", "#f472b6", "#fb923c", "#facc15", "#60a5fa", "#f87171"];

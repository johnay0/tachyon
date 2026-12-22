/** A sing-box outbound / endpoint object, stored without its `tag`. */
export type Outbound = { type: string; [key: string]: any };

export interface Profile {
  id: string;
  name: string;
  /** sing-box outbound (or endpoint for wireguard). For `chain`, see `chain`. */
  outbound: Outbound;
  /** Ordered profile ids for chain profiles (traffic goes chain[0] → … → last). */
  chain?: string[];
  /** Last latency in ms; -1 = failed; undefined = not tested. */
  latency?: number;
  testedAt?: number;
}

export interface SubInfo {
  upload?: number;
  download?: number;
  total?: number;
  expire?: number;
  title?: string;
  webPage?: string;
  announce?: string;
}

export interface Group {
  id: string;
  name: string;
  /** Subscription URL; empty for local groups. */
  url?: string;
  ua?: string;
  /** Auto update interval in minutes; 0 = off; undefined = whatever the provider asks for. */
  interval?: number;
  providerInterval?: number;
  /** The name was not chosen by the user, so the provider's title may replace it. */
  autoName?: boolean;
  updatedAt?: number;
  info?: SubInfo;
  error?: string;
  profiles: Profile[];
}

export type RuleOutbound = "proxy" | "direct" | "block";

export interface RouteRule {
  id: string;
  enabled: boolean;
  name?: string;
  outbound: RuleOutbound;
  /** Matchers in prefix syntax, e.g. `suffix:google.com`, `geosite:cn`, `ip:10.0.0.0/8`. */
  match: string[];
}

export type RoutingPreset = "global" | "lan" | "cn" | "ir" | "ru" | "custom";

export interface DnsSettings {
  remote: string;
  direct: string;
  fakeip: boolean;
  strategy: "" | "prefer_ipv4" | "prefer_ipv6" | "ipv4_only" | "ipv6_only";
}

export interface Routing {
  preset: RoutingPreset;
  rules: RouteRule[];
  final: "proxy" | "direct";
  bypassLan: boolean;
  blockAds: boolean;
  resolveIp: boolean;
  dns: DnsSettings;
  mirror: "github" | "jsdelivr" | "fastly";
}

export type Mode = "rule" | "global" | "direct";
export type Theme = "dark" | "light" | "system";

export interface Settings {
  lang: string;
  theme: Theme;
  accent: string;
  selectedGroup: string;
  selectedProfile: string;
  mode: Mode;
  systemProxy: boolean;
  tun: boolean;
  autoConnect: boolean;
  startMinimized: boolean;
  closeToTray: boolean;
  /** One-shot: connect again after a restart we triggered (update, elevation). */
  resume: boolean;
  // inbound
  mixedPort: number;
  allowLan: boolean;
  authUser: string;
  authPass: string;
  bypass: string[];
  // tun
  tunStack: "system" | "gvisor" | "mixed";
  tunMtu: number;
  tunStrictRoute: boolean;
  tunIpv6: boolean;
  // test
  testUrl: string;
  testTimeout: number;
  testConcurrency: number;
  // subscriptions
  subUA: string;
  subUpdateViaProxy: boolean;
  // core
  logLevel: "trace" | "debug" | "info" | "warn" | "error";
  sniff: boolean;
  closeOnSwitch: boolean;
  autoSelect: boolean;
}

export interface Persisted {
  groups: Group[];
  routing: Routing;
}

export type CoreStatus = "idle" | "starting" | "running" | "stopping" | "error";

export interface LogLine {
  id: number;
  time: string;
  level: "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "panic";
  text: string;
}

export interface Connection {
  id: string;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  metadata: {
    network: string;
    type: string;
    sourceIP: string;
    destinationIP: string;
    sourcePort: string;
    destinationPort: string;
    host: string;
    dnsMode?: string;
    processPath?: string;
  };
}

import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLink, toLink, parseURI } from "../src/lib/links";
import { parseImport, parseSubInfo } from "../src/lib/subscription";
import { buildConfig, buildTestConfig, dnsServer, requiredRuleSets } from "../src/lib/config";
import { DEFAULT_ROUTING, DEFAULT_SETTINGS, presetRules } from "../src/lib/presets";
import type { Profile, Routing } from "../src/lib/types";
import { b64encode } from "../src/lib/util";
import { LINKS, UNSUPPORTED, CLASH_YAML, SINGBOX_JSON, UUID } from "./fixtures";

const binDir = join(__dirname, "..", "src-tauri", "binaries");
const SB =
  process.env.SINGBOX_BIN ||
  (existsSync(binDir) ? readdirSync(binDir).filter((f) => f.startsWith("tachyon-sing-box-")).map((f) => join(binDir, f))[0] : undefined);
const haveCore = !!SB && existsSync(SB);
const work = mkdtempSync(join(tmpdir(), "tachyon-test-"));

function check(config: any) {
  const file = join(work, `c-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(config, null, 2));
  try {
    execFileSync(SB!, ["check", "-c", file, "-D", work, "--disable-color"], {
      stdio: "pipe",
      env: { ...process.env, LD_LIBRARY_PATH: join(__dirname, "..", "src-tauri", "resources") },
    });
  } catch (e: any) {
    throw new Error(`sing-box check failed:\n${e.stderr?.toString() || e.message}\nconfig: ${file}`);
  }
}

const ruleSetDir = join(work, "rules");
const ruleSetPath = (ref: { tag: string }) => join(ruleSetDir, `${ref.tag}.srs`);

beforeAll(() => {
  if (!haveCore) return;
  // compile tiny local rule-sets instead of downloading real ones
  execFileSync("mkdir", ["-p", ruleSetDir]);
  const mk = (tag: string, rules: any) => {
    const src = join(ruleSetDir, `${tag}.json`);
    writeFileSync(src, JSON.stringify({ version: 3, rules: [rules] }));
    execFileSync(SB!, ["rule-set", "compile", "--output", join(ruleSetDir, `${tag}.srs`), src]);
  };
  for (const t of ["geosite-cn", "geosite-category-ads-all", "geosite-category-ir", "geosite-category-ru", "geosite-netflix"]) mk(t, { domain_suffix: ["example.cn"] });
  for (const t of ["geoip-cn", "geoip-ir", "geoip-ru"]) mk(t, { ip_cidr: ["1.0.1.0/24"] });
});

const profiles = (): Profile[] => Object.entries(LINKS).map(([, l]) => parseLink(l));

describe("share links", () => {
  it("parses every supported scheme", () => {
    for (const [k, l] of Object.entries(LINKS)) {
      const p = parseLink(l);
      expect(p.outbound.type, k).toBeTruthy();
      expect(p.name, k).toBeTruthy();
    }
  });

  it("maps reality / vision / utls correctly", () => {
    const p = parseLink(LINKS.vlessReality);
    expect(p.name).toBe("🇯🇵 Reality Tokyo");
    expect(p.outbound).toMatchObject({
      type: "vless",
      server: "1.2.3.4",
      server_port: 443,
      uuid: UUID,
      flow: "xtls-rprx-vision",
      tls: { enabled: true, server_name: "www.microsoft.com", utls: { enabled: true, fingerprint: "chrome" }, reality: { enabled: true, short_id: "6ba85179e30d4fc2" } },
    });
  });

  it("extracts websocket early data", () => {
    const p = parseLink(LINKS.vlessWs);
    expect(p.outbound.transport).toEqual({ type: "ws", path: "/ws", headers: { Host: "ws.example.com" }, max_early_data: 2048, early_data_header_name: "Sec-WebSocket-Protocol" });
  });

  it("parses vmess v2rayN json", () => {
    const p = parseLink(LINKS.vmess);
    expect(p.name).toBe("VMess WS TLS");
    expect(p.outbound.tls.alpn).toEqual(["h2", "http/1.1"]);
    expect(p.outbound.transport.path).toBe("/vmess");
  });

  it("parses shadowsocks variants", () => {
    expect(parseLink(LINKS.ss).outbound).toMatchObject({ method: "aes-256-gcm", password: "password", server_port: 8388 });
    expect(parseLink(LINKS.ss2022).outbound).toMatchObject({ method: "2022-blake3-aes-128-gcm" });
    expect(parseLink(LINKS.ssLegacy).outbound).toMatchObject({ method: "chacha20-ietf-poly1305", password: "pw", server: "9.9.9.9", server_port: 443 });
    expect(parseLink(LINKS.ssObfs).outbound).toMatchObject({ plugin: "obfs-local", plugin_opts: "obfs=http;obfs-host=example.com" });
  });

  it("handles hysteria2 port hopping", () => {
    const o = parseLink(LINKS.hy2Hop).outbound;
    expect(o.server_ports).toEqual(["20000:30000"]);
    expect(o.server_port).toBeUndefined();
  });

  it("rejects transports sing-box cannot speak", () => {
    for (const l of UNSUPPORTED) expect(() => parseLink(l)).toThrow();
  });

  it("round-trips through toLink", () => {
    for (const [k, l] of Object.entries(LINKS)) {
      const p = parseLink(l);
      const link = toLink(p);
      expect(link, k).toBeTruthy();
      const again = parseLink(link!);
      expect(again.outbound, k).toEqual(p.outbound);
      expect(again.name, k).toBe(p.name);
    }
  });

  it("parses IPv6 hosts", () => {
    const u = parseURI("vless://id@[2001:db8::1]:8443?type=tcp#v6");
    expect(u.host).toBe("2001:db8::1");
    expect(u.port).toBe(8443);
  });
});

describe("subscriptions", () => {
  it("decodes base64 link lists", () => {
    const body = b64encode(Object.values(LINKS).join("\n") + "\n" + UNSUPPORTED.join("\n"));
    const r = parseImport(body);
    expect(r.profiles.length).toBe(Object.keys(LINKS).length);
    expect(r.skipped.length).toBe(UNSUPPORTED.length);
  });

  it("parses clash yaml", () => {
    const r = parseImport(CLASH_YAML);
    expect(r.profiles.map((p) => p.name)).toEqual(["c-ss", "c-vmess", "c-vless-reality", "c-trojan-grpc", "c-hy2", "c-tuic", "c-wg", "c-socks"]);
    expect(r.skipped).toHaveLength(1);
  });

  it("parses sing-box json and drops non-proxy outbounds", () => {
    const r = parseImport(SINGBOX_JSON);
    expect(r.profiles.map((p) => p.name)).toEqual(["a", "b"]);
    expect(r.profiles[1].outbound.detour).toBeUndefined();
  });

  it("reads subscription-userinfo", () => {
    const h = new Headers({ "subscription-userinfo": "upload=10; download=20; total=1000; expire=1700000000", "profile-title": `base64:${b64encode("My Sub")}` });
    expect(parseSubInfo(h)).toEqual({ upload: 10, download: 20, total: 1000, expire: 1700000000, title: "My Sub" });
  });
});

describe("dns servers", () => {
  it("parses addresses", () => {
    expect(dnsServer("https://1.1.1.1/dns-query", "t", "proxy")).toEqual({ type: "https", tag: "t", server: "1.1.1.1", detour: "proxy" });
    expect(dnsServer("tls://dns.google", "t")).toEqual({ type: "tls", tag: "t", server: "dns.google", domain_resolver: "dns-local" });
    expect(dnsServer("223.5.5.5", "t")).toEqual({ type: "udp", tag: "t", server: "223.5.5.5" });
    expect(dnsServer("local", "t")).toEqual({ type: "local", tag: "t" });
    expect(dnsServer("dhcp://auto", "t")).toEqual({ type: "dhcp", tag: "t" });
    expect(dnsServer("https://dns.example.com:8443/custom", "t")).toMatchObject({ server: "dns.example.com", server_port: 8443, path: "/custom" });
  });
});

describe("config builder", () => {
  // Reactive stores (SolidJS) hand out Proxy objects, which structuredClone rejects.
  const deepProxy = <T extends object>(o: T): T =>
    new Proxy(o, { get: (t, k) => { const v = (t as any)[k]; return v && typeof v === "object" ? deepProxy(v) : v; } });
  const mk = (): Profile[] =>
    ["a", "b"].map((id, i) => ({ id, name: id, outbound: { type: "shadowsocks", server: "127.0.0.1", server_port: 1000 + i, method: "aes-128-gcm", password: "x" } as any }));

  it("includes every profile even when given store proxies", () => {
    const list = mk().map(deepProxy);
    const { config } = buildConfig({
      settings: deepProxy({ ...DEFAULT_SETTINGS }),
      routing: deepProxy(structuredClone(DEFAULT_ROUTING)) as Routing,
      profiles: deepProxy(list),
      lookup: (id) => list.find((p) => p.id === id),
      selected: "b",
      tun: false,
      api: { port: 9090, secret: "s" },
      ruleSetPath: () => undefined,
      platform: "linux",
    });
    const sel = config.outbounds.find((o: any) => o.tag === "proxy");
    expect(sel.outbounds).toEqual(expect.arrayContaining(["a", "b"]));
    expect(sel.default).toBe("b");
    expect(config.outbounds.find((o: any) => o.tag === "b")).toMatchObject({ type: "shadowsocks", server_port: 1001 });
    const t = buildTestConfig(list, (id) => list.find((p) => p.id === id), { port: 1, secret: "s" });
    expect(t.tags).toEqual(["a", "b"]);
  });

  it("refuses to silently fall back to direct when the selected profile is broken", () => {
    const chain: Profile = { id: "c", name: "chain", outbound: { type: "chain" } as any, chain: ["missing"] };
    expect(() =>
      buildConfig({
        settings: { ...DEFAULT_SETTINGS },
        routing: structuredClone(DEFAULT_ROUTING),
        profiles: [chain],
        lookup: () => undefined,
        selected: "c",
        tun: false,
        api: { port: 9090, secret: "s" },
        ruleSetPath: () => undefined,
        platform: "linux",
      }),
    ).toThrow(/no valid hops/);
  });
});

describe.runIf(haveCore)("sing-box check", () => {
  const lookupOf = (list: Profile[]) => (id: string) => list.find((p) => p.id === id);
  const base = (over: Partial<Parameters<typeof buildConfig>[0]> = {}) => {
    const list = over.profiles ?? profiles();
    return buildConfig({
      settings: DEFAULT_SETTINGS,
      routing: DEFAULT_ROUTING,
      profiles: list,
      lookup: lookupOf(list),
      selected: list[0]?.id ?? "",
      tun: false,
      api: { port: 19090, secret: "s3cret" },
      ruleSetPath: (ref) => (existsSync(ruleSetPath(ref)) ? ruleSetPath(ref) : undefined),
      platform: "linux",
      ...over,
    });
  };

  it("accepts every protocol in one config", () => {
    const { config, missing } = base();
    expect(missing).toEqual([]);
    check(config);
  });

  it("accepts every clash import", () => {
    const list = parseImport(CLASH_YAML).profiles;
    check(base({ profiles: list }).config);
  });

  for (const preset of ["global", "lan", "cn", "ir", "ru"] as const) {
    it(`accepts preset ${preset} with TUN + fakeip + ads`, () => {
      const routing: Routing = {
        ...DEFAULT_ROUTING,
        preset,
        rules: [
          ...presetRules(preset),
          { id: "x", enabled: true, outbound: "proxy", match: ["geosite:netflix", "keyword:openai", "process:telegram", "port:8443", "port:1000-2000", "ip:8.8.8.8", "network:udp"] },
          { id: "y", enabled: true, outbound: "block", match: ["domain:ads.example.com", "regex:^track\\."] },
        ],
        blockAds: true,
        resolveIp: true,
        dns: { ...DEFAULT_ROUTING.dns, fakeip: true, direct: "https://223.5.5.5/dns-query", remote: "tls://dns.google" },
      };
      const { config, missing } = base({ routing, tun: true });
      expect(missing).toEqual([]);
      check(config);
    });
  }

  it("reports rule-sets that are not downloaded", () => {
    const routing: Routing = { ...DEFAULT_ROUTING, rules: [{ id: "z", enabled: true, outbound: "direct", match: ["geosite:does-not-exist"] }] };
    const { config, missing } = base({ routing });
    expect(missing.map((m) => m.tag)).toEqual(["geosite-does-not-exist"]);
    expect(requiredRuleSets(routing).map((m) => m.tag)).toEqual(["geosite-does-not-exist"]);
    check(config);
  });

  it("builds chains with detours", () => {
    const list = profiles();
    const chain: Profile = { id: "chain1", name: "chain", outbound: { type: "chain" }, chain: [list[0].id, list[5].id, list[19].id] };
    const all = [...list, chain];
    const { config } = base({ profiles: all, selected: "chain1" });
    const tags = config.outbounds.map((o: any) => o.tag);
    expect(tags).toContain("chain1~0");
    expect(config.outbounds.find((o: any) => o.tag === "chain1~1").detour).toBe("chain1~0");
    check(config);
  });

  it("builds a valid test config", () => {
    const list = profiles();
    const { config, tags } = buildTestConfig(list, (id) => list.find((p) => p.id === id), { port: 19091, secret: "x" });
    expect(tags).toHaveLength(list.length);
    check(config);
  });

  it("works with allow-lan, auth and direct final", () => {
    const settings = { ...DEFAULT_SETTINGS, allowLan: true, authUser: "u", authPass: "p", mode: "global" as const, tunIpv6: false };
    check(base({ settings, routing: { ...DEFAULT_ROUTING, final: "direct" }, tun: true }).config);
  });
});

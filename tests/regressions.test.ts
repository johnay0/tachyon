// Each of these was a real bug. Keep them failing loudly if they come back.
import { describe, expect, it } from "vitest";
import { AUTO, buildConfig, buildTestConfig, configErrorReason, isDnsAddress, offendingProfile, parseMatcher, requiredRuleSets } from "../src/lib/config";
import { parseLink, toLink, utlsFingerprint } from "../src/lib/links";
import { DEFAULT_ROUTING, DEFAULT_SETTINGS, ruleSetFor, ruleSetUrls } from "../src/lib/presets";
import { parseImport, parsePaste, parseSubInfo, stripJsonComments, subscriptionLink } from "../src/lib/subscription";
import type { Profile, RouteRule, Routing } from "../src/lib/types";
import { b64encode } from "../src/lib/util";
import { check, haveCore } from "./core-bin";
import { LINKS, REALITY_PBK, UUID } from "./fixtures";

const profile = (id: string, outbound: any, extra: Partial<Profile> = {}): Profile => ({ id, name: id, outbound, ...extra });
const ss = (id: string) => profile(id, { type: "shadowsocks", server: "127.0.0.1", server_port: 1000, method: "aes-128-gcm", password: "x" });

function build(profiles: Profile[], over: Partial<Parameters<typeof buildConfig>[0]> = {}) {
  return buildConfig({
    settings: DEFAULT_SETTINGS,
    routing: DEFAULT_ROUTING,
    profiles,
    lookup: (id) => profiles.find((p) => p.id === id),
    selected: profiles[0]?.id ?? "",
    tun: false,
    api: { port: 19090, secret: "s" },
    ruleSetPath: () => undefined,
    platform: "linux",
    ...over,
  }).config;
}
const withRules = (...rules: Partial<RouteRule>[]): Routing => ({
  ...DEFAULT_ROUTING,
  rules: rules.map((r, i) => ({ id: `r${i}`, enabled: true, outbound: "block", match: [], ...r })),
});

describe("one bad server must not take the group down", () => {
  // Every one of these makes sing-box refuse the complete config.
  const BAD: Record<string, any> = {
    fingerprint: { type: "trojan", server: "1.1.1.1", server_port: 443, password: "p", tls: { enabled: true, utls: { enabled: true, fingerprint: "netscape" } } },
    shortId: { type: "vless", server: "1.1.1.1", server_port: 443, uuid: UUID, tls: { enabled: true, utls: { enabled: true }, reality: { enabled: true, public_key: REALITY_PBK, short_id: 12345678 } } },
    port: { type: "vless", server: "1.1.1.1", server_port: 70000, uuid: UUID },
  };

  it.runIf(haveCore)("names the culprit so it can be skipped", () => {
    for (const [name, outbound] of Object.entries(BAD)) {
      const list = [ss("a"), profile("bad", outbound), ss("b")];
      const config = build(list);
      let message = "";
      try {
        check(config);
      } catch (e: any) {
        message = e.message;
      }
      expect(message, name).not.toBe("");
      expect(offendingProfile(message, config), name).toBe("bad");
      expect(configErrorReason(message.split("\n")[1]), name).not.toMatch(/FATAL|\[\d+\]:/);
      check(build(list, { skip: new Set(["bad"]) }));
    }
  });

  it("finds a culprit that sing-box names by tag", () => {
    // `sing-box check` accepts a malformed WireGuard key; only starting it fails, like this
    const wg = "FATAL[0000] start service: start outbound: start endpoint/wireguard[bad]: setup wireguard: ";
    expect(offendingProfile(wg, { outbounds: [], endpoints: [{ tag: "bad" }] })).toBe("bad");
    expect(configErrorReason(wg)).toBe("setup wireguard");
    expect(offendingProfile("dependency[nope] not found for outbound[c1~0]", { outbounds: [{ tag: "proxy" }, { tag: "c1~0" }] })).toBe("c1");
    expect(offendingProfile("listen tcp :2080: address already in use", { outbounds: [] })).toBeUndefined();
  });

  it("skips chains that use a skipped server, but never the selection", () => {
    const chain = profile("chain", { type: "chain" }, { chain: ["a", "bad"] });
    const list = [ss("a"), ss("bad"), ss("b"), chain];
    expect(build(list, { skip: new Set(["bad"]) }).outbounds[0].outbounds).toEqual(["auto", "a", "b"]);
    expect(build(list, { skip: new Set(["a"]) }).outbounds[0].default).toBe("a");
  });

  it("refuses to connect with only the direct route left", () => {
    expect(() => build([])).toThrow(/no usable servers/);
    expect(() => build([ss("a"), ss("b")], { selected: AUTO, skip: new Set(["a", "b"]) })).toThrow(/no usable servers/);
  });
});

describe("auto server", () => {
  it("can be the selection", () => {
    const config = build([ss("a"), ss("b")], { selected: AUTO });
    expect(config.outbounds[0]).toMatchObject({ tag: "proxy", default: "auto" });
    expect(config.outbounds[1]).toMatchObject({ type: "urltest", outbounds: ["a", "b"] });
  });
  it("falls back when there is nothing to choose from", () => {
    expect(build([ss("a")], { selected: AUTO }).outbounds[0]).toMatchObject({ outbounds: ["a"], default: "a" });
  });
});

describe("chains", () => {
  it("does not quietly shorten when a hop was deleted", () => {
    const chain = profile("c", { type: "chain" }, { chain: ["a", "gone"] });
    expect(() => build([ss("a"), chain], { selected: "c" })).toThrow(/deleted/);
    expect(build([ss("a"), chain]).outbounds[0].outbounds).toEqual(["a"]);
  });
  it("drops a stray detour from the first hop", () => {
    const chain = profile("c", { type: "chain" }, { chain: ["a", "b"] });
    const a = ss("a");
    a.outbound.detour = "elsewhere";
    const { config } = buildTestConfig([chain], (id) => [a, ss("b")].find((p) => p.id === id), { port: 1, secret: "s" });
    expect(config.outbounds.find((o: any) => o.tag === "c~0").detour).toBeUndefined();
  });
});

describe("rules", () => {
  it("understands what people paste", () => {
    const cases: [string, string, string][] = [
      ["Example.COM", "suffix", "example.com"],
      ["*.example.com", "suffix", "example.com"],
      ["1.1.1.1", "ip", "1.1.1.1"],
      ["10.0.0.0/8", "ip", "10.0.0.0/8"],
      ["2001:db8::1", "ip", "2001:db8::1"],
      ["fe80::/10", "ip", "fe80::/10"],
      ["https://www.example.com/watch?v=1", "suffix", "www.example.com"],
      ["https://example.com/list.srs", "ruleset", "https://example.com/list.srs"],
      ["domain_suffix:.Example.com", "suffix", "example.com"],
      ["keyword:.CN", "keyword", ".cn"],
      ["process:Telegram.exe", "process", "Telegram.exe"],
      ["port:1000-2000", "port", "1000-2000"],
      ["sufix:example.com", "unknown", "sufix:example.com"],
      ["ip:example.com", "unknown", "ip:example.com"],
      ["port:http", "unknown", "port:http"],
      // sing-box refuses the whole config over any of these
      ["10.0.0.300", "unknown", "10.0.0.300"],
      ["10.0.0.0/33", "unknown", "10.0.0.0/33"],
      ["ip:fe80::/200", "unknown", "ip:fe80::/200"],
      ["ip:1:2:3", "unknown", "ip:1:2:3"],
      ["port:70000", "unknown", "port:70000"],
      ["regex:(", "unknown", "regex:("],
      ["regex:^(?!www)", "unknown", "regex:^(?!www)"],
      ["regex:(?i)^ads?\\.", "regex", "(?i)^ads?\\."],
      ["163.com", "suffix", "163.com"],
      ["360", "unknown", "360"],
    ];
    for (const [line, kind, val] of cases) expect(parseMatcher(line), line).toEqual({ kind, val });
    expect(parseMatcher("# note")).toBeNull();
  });

  it.runIf(haveCore)("whatever passes the editor passes sing-box", () => {
    const lines = ["1.1.1.1", "::1", "2001:db8::/32", "::ffff:1.2.3.4", "ip:0.0.0.0/0", "port:0-65535", "port::1024", "port:1024:", "regex:(?i)^ads?\\.", "regex:(?P<x>a)\\d+$", "keyword:a", "*.b.c"];
    for (const l of lines) expect(parseMatcher(l)?.kind, l).not.toBe("unknown");
    check(build([ss("a")], { routing: withRules(...lines.map((l) => ({ match: [l] }))) }));
  });

  it("matches a bare IP by address, not as a domain", () => {
    const rule = build([ss("a")], { routing: withRules({ match: ["1.1.1.1"] }) }).route.rules.at(-1);
    expect(rule).toMatchObject({ ip_cidr: ["1.1.1.1/32"] });
    expect(rule.domain_suffix).toBeUndefined();
  });

  it("blocking UDP to a site leaves its DNS alone", () => {
    const config = build([ss("a")], { routing: withRules({ match: ["suffix:youtube.com", "network:udp"] }) });
    expect(config.route.rules.at(-1)).toMatchObject({ domain_suffix: ["youtube.com"], network: ["udp"], action: "reject" });
    expect(config.dns.rules.some((r: any) => r.action === "reject")).toBe(false);
    // an unconditional block still answers at DNS level
    expect(build([ss("a")], { routing: withRules({ match: ["suffix:ads.com"] }) }).dns.rules.at(-1)).toMatchObject({ action: "reject" });
  });

  it("a missing rule-set does not widen a rule to all UDP", () => {
    const rules = build([ss("a")], { routing: withRules({ match: ["geosite:youtube", "network:udp"] }) }).route.rules;
    expect(rules.some((r: any) => r.action === "reject")).toBe(false);
  });

  it("lists rule-sets regardless of case and spacing", () => {
    expect(requiredRuleSets(withRules({ match: [" GeoSite:CN ", "https://example.com/x.srs", "https://example.com/"] })).map((r) => r.tag)).toEqual([
      "geosite-cn",
      expect.stringMatching(/^rs-x-/),
    ]);
  });

  it("falls back to the other mirrors", () => {
    const urls = ruleSetUrls(ruleSetFor("geoip:cn", "jsdelivr")!, "jsdelivr");
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain("cdn.jsdelivr.net");
    expect(urls.join()).toContain("raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs");
    expect(ruleSetUrls(ruleSetFor("ruleset:https://example.com/geosite-x.srs", "github")!, "github")).toEqual(["https://example.com/geosite-x.srs"]);
  });
});

describe("dns addresses", () => {
  it("rejects typos before they reach the core", () => {
    for (const ok of ["local", "dhcp://auto", "1.1.1.1", "tcp://1.1.1.1", "tls://dns.google", "https://1.1.1.1/dns-query", "h3://dns.google/dns-query", "quic://dns.adguard.com:853", "[2606:4700::1111]:53"])
      expect(isDnsAddress(ok), ok).toBe(true);
    for (const bad of ["htps://1.1.1.1", "https://", "1.1.1.1 8.8.8.8", "https://1.1.1.1:99999/dns-query"]) expect(isDnsAddress(bad), bad).toBe(false);
  });
});

describe("share links", () => {
  it("keeps every character of a legacy shadowsocks password", () => {
    const p = parseLink(`ss://${b64encode("aes-256-gcm:a@b#c?d/e%f:g@1.2.3.4:8388")}#x`);
    expect(p.outbound).toMatchObject({ method: "aes-256-gcm", password: "a@b#c?d/e%f:g", server: "1.2.3.4", server_port: 8388 });
  });

  it("reads multi-port hysteria2 addresses", () => {
    const o = parseLink("hysteria2://pw@example.com:443,20000-30000/?sni=example.com#x").outbound;
    expect(o).toMatchObject({ server: "example.com", server_ports: ["443:443", "20000:30000"] });
    expect(o.server_port).toBeUndefined();
  });

  it("never drops certificate checks because of a pin it cannot verify", () => {
    const hex = "ab:".repeat(31) + "ab";
    const o = parseLink(`hysteria2://pw@example.com:443?insecure=1&pinSHA256=${hex}#x`).outbound;
    expect(o.tls).toEqual({ enabled: true });
    const pin = Buffer.alloc(32, 7).toString("base64");
    const good = parseLink(`hysteria2://pw@example.com:443?insecure=1&pinSHA256=${encodeURIComponent(pin)}#x`);
    expect(good.outbound.tls).toEqual({ enabled: true, insecure: true, certificate_public_key_sha256: [pin] });
    expect(parseLink(toLink(good)!).outbound).toEqual(good.outbound);
  });

  it("normalizes fingerprints", () => {
    expect(["chrome", "HelloChrome_120", "ios14", "randomized", "none", "", undefined, "netscape"].map(utlsFingerprint)).toEqual([
      "chrome", "chrome", "ios", "randomized", undefined, undefined, undefined, undefined,
    ]);
    expect(parseLink(`vless://${UUID}@h.example:443?security=reality&pbk=${REALITY_PBK}&fp=none#x`).outbound.tls.utls.fingerprint).toBe("chrome");
  });

  it.runIf(haveCore)("wraps raw ECH configs the way sing-box expects", () => {
    const ech = "AEb+DQBCAAAgACAgDU6INj51CpDEAg180PST3kQatSTdJcF07PbpcGCQEQAMAAEAAQABAAIAAQADAAtleGFtcGxlLmNvbQAA";
    const p = parseLink(`trojan://pw@h.example:443?security=tls&sni=h.example&ech=${encodeURIComponent(ech)}#x`);
    expect(p.outbound.tls.ech.config).toHaveLength(4);
    check(build([p]));
    expect(parseLink(toLink(p)!).outbound).toEqual(p.outbound);
    const dns = parseLink(`trojan://pw@h.example:443?security=tls&ech=${encodeURIComponent("h.example+https://1.1.1.1/dns-query")}#x`);
    expect(dns.outbound.tls.ech).toEqual({ enabled: true });
    check(build([dns]));
  });

  it("does not turn web pages into HTTP proxies", () => {
    for (const web of ["https://t.me/channel", "https://example.com", "http://example.com:8080/sub?token=1"]) expect(() => parseLink(web), web).toThrow();
    expect(parseLink("http://1.2.3.4:8080#p").outbound).toMatchObject({ type: "http", server: "1.2.3.4", server_port: 8080 });
    const r = parseImport(`https://t.me/channel\n${LINKS.trojanPlain}`);
    expect(r.profiles).toHaveLength(1);
    expect(r.skipped).toHaveLength(1);
  });
});

describe("subscriptions", () => {
  const CLASH = `
defaults: &base { type: vless, server: 1.2.3.4, port: 443, uuid: ${UUID}, tls: true }
proxies:
  - { <<: *base, name: merged, client-fingerprint: none, reality-opts: { public-key: ${REALITY_PBK}, short-id: 00123456 } }
  - { name: numbers, type: tuic, server: 1.2.3.4, port: 443, uuid: ${UUID}, password: 0123 }
  - { name: exponent, type: ss, server: 1.2.3.4, port: 443, cipher: aes-128-gcm, password: 12e4 }
  - { name: wg, type: wireguard, server: 1.2.3.4, port: 51820, ip: 10.0.0.2/32, private-key: qOVhtnfYFdXXrck1D8L8FuIoooS9x1h2XM0GteHFQX8=, public-key: Tgy4VeKK2ptSl//OuMw/20ouw6JlwdXSKxqRg1QzIlU=, reserved: [1, 2, 3] }
`;
  it("reads unquoted Clash values as written", () => {
    const { profiles, skipped } = parseImport(CLASH);
    expect(skipped).toEqual([]);
    const [merged, numbers, exponent, wg] = profiles.map((p) => p.outbound);
    expect(merged).toMatchObject({ type: "vless", server_port: 443, uuid: UUID, tls: { reality: { short_id: "00123456" }, utls: { fingerprint: "chrome" } } });
    expect(numbers.password).toBe("0123");
    expect(exponent.password).toBe("12e4");
    expect(wg).toMatchObject({ mtu: 1408, address: ["10.0.0.2/32"], peers: [{ reserved: [1, 2, 3] }] });
    if (haveCore) check(build(profiles));
  });

  it("strips comments without touching strings", () => {
    const text = `{ // note\n "a": "x,]//y/*z*/ \\" ,}", /* b */ "b": [1, 2, ], }`;
    expect(JSON.parse(stripJsonComments(text))).toEqual({ a: 'x,]//y/*z*/ " ,}', b: [1, 2] });
  });

  it("handles a big commented file quickly", () => {
    const big = `// c\n[${Array.from({ length: 20000 }, (_, i) => `{"type":"socks","tag":"s${i}","server":"1.1.1.1","server_port":1,}`).join(",")}]`;
    const t0 = performance.now();
    expect(parseImport(big).profiles).toHaveLength(20000);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it("survives a malformed file name header", () => {
    expect(parseSubInfo(new Headers({ "content-disposition": 'attachment; filename="100%.yaml"' })).title).toBe("100%");
  });

  it("does not mistake an @ in a web address for a login", () => {
    const url = "https://cdn.jsdelivr.net/gh/user/repo@main/sub.txt";
    expect(subscriptionLink(url)).toEqual({ url, name: "" });
    expect(() => parseLink("https://www.youtube.com/@chan")).toThrow();
    expect(parseLink("https://user:pw@h.example:8443#x").outbound).toMatchObject({ username: "user", password: "pw", server: "h.example" });
  });

  it("tells a channel link next to servers from a subscription", () => {
    const mixed = parsePaste(`${LINKS.trojanPlain}\nhttps://t.me/mychannel`);
    expect(mixed.subscriptions).toEqual([]);
    expect(mixed.result.profiles).toHaveLength(1);
    expect(mixed.result.skipped).toHaveLength(1);
    expect(parsePaste("https://example.com/sub").subscriptions).toHaveLength(1);
    const both = parsePaste(`${LINKS.trojanPlain}\nclash://install-config?url=${encodeURIComponent("https://example.com/sub")}`);
    expect([both.subscriptions.length, both.result.profiles.length]).toEqual([1, 1]);
  });

  it("keeps certificate checks on when Clash relied on a pin", () => {
    const tls = (extra: string) => parseImport(`proxies:\n  - { name: a, type: hysteria2, server: 1.2.3.4, port: 443, password: x, skip-cert-verify: true${extra} }`).profiles[0].outbound.tls;
    expect(tls(`, fingerprint: "${"AB:".repeat(31)}AB"`)).toEqual({ enabled: true });
    expect(tls("")).toEqual({ enabled: true, insecure: true });
    expect(tls(", fingerprint: chrome")).toEqual({ enabled: true, insecure: true });
  });

  it("recognizes subscription links", () => {
    const url = "https://example.com/sub?token=1";
    expect(subscriptionLink(url)).toEqual({ url, name: "" });
    expect(subscriptionLink(`clash://install-config?url=${encodeURIComponent(url)}&name=My%20Sub`)).toEqual({ url, name: "My Sub" });
    expect(subscriptionLink(`sing-box://import-remote-profile?url=${encodeURIComponent(url)}#Box`)).toEqual({ url, name: "Box" });
    expect(subscriptionLink(`hiddify://import/${url}#Hid`)).toEqual({ url, name: "Hid" });
    expect(subscriptionLink(`sub://${b64encode(url)}`)).toEqual({ url, name: "" });
    for (const no of ["http://1.2.3.4:8080", "https://u:p@h.example:443", LINKS.trojan, "clash://install-config?url=file:///etc/passwd", "hello"]) expect(subscriptionLink(no), no).toBeNull();
  });
});

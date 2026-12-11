// The engine: owns the sing-box lifecycle and every side effect around it.
import { batch, createEffect, on } from "solid-js";
import { ClashApi, type ConnectionsSnapshot } from "./clash";
import { buildConfig, buildTestConfig, CLASH_MODE, requiredRuleSets } from "./config";
import { isTauri, listen, native, httpFetch } from "./native";
import type { RuleSetRef } from "./presets";
import { parseImport, parseSubInfo, parseUpdateInterval } from "./subscription";
import {
  activeGroup, bumpConfig, configVersion, data, findProfile, flushSaves, groupById, groupOfProfile, history, HISTORY,
  loadState, mutateData, pushLog, runningGroup, setConnections, setCoreVersion, setDataDir, setExitInfo, setExitLoading,
  setHistory, setLastError, setLatency, setMemory, setPlatform, setRunningGroup, setRunningTun, setRunningVersion,
  setSettings, setSpeed, setStartedAt, setStatus, setTesting, setTotals, settings, setUpdatingGroups, status, testing,
  platform, logs, updatingGroups,
} from "./store";
import type { Group, Mode, Profile } from "./types";
import { t } from "./i18n";
import { setTunDialog, toast } from "./ui";
import { pool, uid } from "./util";

let api: ClashApi | null = null;
let closers: (() => void)[] = [];
let coreId = 0;
let exited = false;
let runningTags = new Set<string>();
let ruleFiles = new Map<string, string>(); // tag -> path
const startLogMark = { seq: 0 };

export const clash = () => api;

// ───────────────────────────── init ─────────────────────────────

export async function init() {
  const paths = await native.paths().catch(() => null);
  if (paths) {
    setPlatform(paths.os);
    setDataDir(paths.data);
  }
  await loadState();
  native.coreVersion().then(setCoreVersion).catch(() => setCoreVersion("?"));
  await refreshRuleFiles();

  await listen<{ kind: string; id: number; lines: string[] }>("core-log", (e) => {
    if (e.kind === "main") for (const l of e.lines) pushLog(l);
  });
  await listen<{ kind: string; id: number; code: number | null }>("core-exit", (e) => {
    if (e.kind !== "main" || e.id !== coreId) return;
    exited = true;
    if (status() === "running") onCrash(e.code);
  });
  await listen<string>("tray-action", (id) => {
    if (id === "toggle") toggle();
    else if (id === "sysproxy") setSystemProxy(!settings.systemProxy);
    else if (id === "tun") setTun(!settings.tun);
  });

  native.setCloseToTray(settings.closeToTray).catch(() => {});

  // A previous crash may have left the OS pointing at our dead port.
  if (isTauri) {
    native
      .sysproxyGet()
      .then((cur) => {
        if (cur.enabled && cur.port === settings.mixedPort && /^(127\.0\.0\.1|localhost)$/.test(cur.host)) native.sysproxyClear();
      })
      .catch(() => {});
  }

  // Tray mirrors state.
  createEffect(
    on([status, () => settings.systemProxy, () => settings.tun, () => settings.selectedProfile, () => settings.lang], () => syncTray()),
  );

  // Periodic subscription refresh.
  setInterval(autoUpdateSubscriptions, 60_000);
  setTimeout(autoUpdateSubscriptions, 8_000);

  if (settings.autoConnect && settings.selectedProfile) setTimeout(() => connect(), 300);
  setTimeout(() => import("./updater").then((u) => u.checkForUpdate(true)), 15_000);
}

function syncTray() {
  if (!isTauri) return;
  const p = findProfile(settings.selectedProfile);
  const running = status() === "running";
  native
    .trayUpdate(running, settings.systemProxy, settings.tun, running ? `Tachyon — ${p?.name ?? ""}` : "Tachyon", {
      show: t("Show Tachyon"),
      connect: t("Connect"),
      disconnect: t("Disconnect"),
      sysproxy: t("System Proxy"),
      tun: t("TUN Mode"),
      quit: t("Quit"),
      status: running ? `● ${p?.name ?? t("Connected")}` : `○ ${t("Not connected")}`,
    })
    .catch(() => {});
}

// ───────────────────────────── rule-sets ─────────────────────────────

export async function refreshRuleFiles() {
  try {
    const list = await native.rulesList();
    ruleFiles = new Map(list.map((f) => [f.tag, f.path]));
    return list;
  } catch {
    return [];
  }
}

const ruleSetPath = (ref: RuleSetRef) => ruleFiles.get(ref.tag) ?? (isTauri ? undefined : `/rules/${ref.tag}.srs`);

export async function downloadRuleSets(refs: RuleSetRef[], viaProxy: boolean): Promise<string[]> {
  const failed: string[] = [];
  const proxy = viaProxy && status() === "running" ? proxyUrl() : null;
  await pool(refs, 4, async (ref) => {
    try {
      await native.rulesDownload(ref.url, ref.tag, proxy);
    } catch (e: any) {
      // retry once through the proxy / directly, whichever we did not try
      try {
        const alt = proxy ? null : status() === "running" ? proxyUrl() : null;
        if (alt === proxy) throw e;
        await native.rulesDownload(ref.url, ref.tag, alt);
      } catch (e2: any) {
        failed.push(`${ref.tag}: ${e2?.message ?? e2}`);
      }
    }
  });
  await refreshRuleFiles();
  return failed;
}

async function ensureRuleSets() {
  if (!isTauri) return;
  const missing = requiredRuleSets(data.routing).filter((r) => !ruleFiles.has(r.tag));
  if (!missing.length) return;
  pushLog(`downloading ${missing.length} rule-set(s): ${missing.map((m) => m.tag).join(", ")}`);
  const failed = await downloadRuleSets(missing, false);
  if (failed.length) toast("warn", t("Some rule-sets could not be downloaded"), failed.join("\n") + `\n${t("Their rules are skipped until they are available.")}`);
}

export async function updateAllRuleSets() {
  const refs = requiredRuleSets(data.routing);
  if (!refs.length) return toast("info", t("No rule-sets in use"));
  const failed = await downloadRuleSets(refs, true);
  if (failed.length) toast("error", t("Rule-set update failed"), failed.join("\n"));
  else toast("success", t("Rule-sets updated"), `${refs.length} ${t("files")}`);
  if (status() === "running") bumpConfig();
}

// ───────────────────────────── lifecycle ─────────────────────────────

const proxyUrl = () =>
  `http://${settings.authUser ? `${encodeURIComponent(settings.authUser)}:${encodeURIComponent(settings.authPass)}@` : ""}127.0.0.1:${settings.mixedPort}`;

function mapConfigError(msg: string, config: any): string {
  const m = msg.match(/(outbound|endpoint)s?\[(\d+)\]/);
  if (!m) return msg;
  const list = m[1] === "outbound" ? config.outbounds : config.endpoints;
  const tag: string | undefined = list?.[parseInt(m[2], 10)]?.tag;
  const p = tag ? findProfile(tag.split("~")[0]) : undefined;
  return p ? `${t("Server")} “${p.name}”: ${msg.replace(/^.*?(outbound|endpoint)s?\[\d+\][:.]?\s*/, "")}` : msg;
}

export function buildCurrent(api: { port: number; secret: string }, tun = settings.tun) {
  const group = groupOfProfile(settings.selectedProfile) ?? activeGroup();
  if (!group) throw new Error(t("No servers yet"));
  const { config, missing } = buildConfig({
    settings,
    routing: data.routing,
    profiles: group.profiles,
    lookup: findProfile,
    selected: settings.selectedProfile,
    tun,
    api,
    ruleSetPath,
    platform: platform(),
  });
  return { config, missing, group };
}

export async function connect() {
  if (status() === "starting" || status() === "stopping" || status() === "running") return;
  const group = groupOfProfile(settings.selectedProfile);
  if (!group || !settings.selectedProfile) {
    toast("warn", t("Pick a server first"), t("Import a share link or subscription on the Servers page."));
    return;
  }
  setStatus("starting");
  setLastError("");
  try {
    if (settings.tun && isTauri) {
      const st = await native.tunStatus();
      if (!st.granted) {
        setStatus("idle");
        setTunDialog(true);
        return;
      }
    }
    if (isTauri && !(await native.portFree(settings.mixedPort))) {
      throw new Error(`${t("Port")} ${settings.mixedPort} ${t("is already in use. Change the mixed port in Settings.")}`);
    }
    await ensureRuleSets();
    const port = await native.randomPort();
    const secret = uid(24);
    const version = configVersion();
    const { config } = buildCurrent({ port, secret });
    exited = false;
    startLogMark.seq = logs().length;
    try {
      coreId = await native.coreStart(JSON.stringify(config), settings.tun);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.includes("privilege-required") || msg.includes("admin-required")) {
        setStatus("idle");
        setTunDialog(true);
        return;
      }
      throw new Error(msg);
    }
    api = new ClashApi({ port, secret });
    const ok = !isTauri || (await api.waitReady(12000, () => !exited && status() === "starting"));
    if (!ok) {
      await native.coreStop();
      await new Promise((r) => setTimeout(r, 150)); // let the last stderr batch land
      const tail = logs()
        .slice(startLogMark.seq)
        .filter((l) => l.level === "fatal" || l.level === "error" || l.level === "panic")
        .map((l) => l.text);
      throw new Error(mapConfigError(tail.at(-1) ?? t("sing-box did not start in time"), config));
    }
    if (isTauri) {
      await api.select("proxy", config.outbounds[0].default).catch(() => {});
      await api.setMode(CLASH_MODE[settings.mode]).catch(() => {});
    }
    runningTags = new Set(config.outbounds[0].outbounds);
    if (settings.systemProxy && isTauri) {
      await native.sysproxySet("127.0.0.1", settings.mixedPort, settings.bypass).catch((e) => toast("warn", t("Could not set system proxy"), String(e)));
    }
    batch(() => {
      setRunningVersion(version);
      setRunningGroup(group.id);
      setRunningTun(settings.tun);
      setStartedAt(Date.now());
      setStatus("running");
    });
    setSettings({ wasConnected: true });
    startStreams();
    setTimeout(refreshExitInfo, 600);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    setLastError(msg);
    setStatus("error");
    api = null;
    toast("error", t("Failed to connect"), msg);
  }
}

export async function disconnect(remember = true) {
  if (status() === "idle" || status() === "stopping") return;
  setStatus("stopping");
  stopStreams();
  if (settings.systemProxy && isTauri) await native.sysproxyClear().catch(() => {});
  await native.coreStop().catch(() => {});
  api = null;
  coreId = 0;
  batch(() => {
    setStatus("idle");
    setSpeed({ up: 0, down: 0 });
    setConnections([]);
    setMemory(0);
    setExitInfo(null);
    setRunningGroup("");
  });
  if (remember) setSettings({ wasConnected: false });
}

export async function restart() {
  await disconnect(false);
  await connect();
}

export const toggle = () => (status() === "running" || status() === "starting" ? disconnect() : connect());

function onCrash(code: number | null) {
  stopStreams();
  api = null;
  if (settings.systemProxy && isTauri) native.sysproxyClear().catch(() => {});
  const tail = logs()
    .slice(-30)
    .filter((l) => l.level === "fatal" || l.level === "error" || l.level === "panic")
    .map((l) => l.text);
  const msg = tail.at(-1) ?? `${t("sing-box exited with code")} ${code ?? "?"}`;
  setLastError(msg);
  setStatus("error");
  toast("error", t("Core stopped unexpectedly"), msg, { label: t("Reconnect"), run: () => connect() });
}

// ───────────────────────────── streams ─────────────────────────────

function startStreams() {
  stopStreams();
  if (!api) return;
  if (!isTauri) return startMockStreams();
  closers.push(
    api.stream<{ up: number; down: number }>("/traffic", (d) => {
      setSpeed(d);
      pushHistory(d.up, d.down);
    }),
  );
  closers.push(
    api.stream<ConnectionsSnapshot>("/connections?interval=1000", (d) => {
      batch(() => {
        setTotals({ up: d.uploadTotal, down: d.downloadTotal });
        setConnections(d.connections ?? []);
        if (d.memory) setMemory(d.memory);
      });
    }),
  );
  closers.push(api.stream<{ inuse: number }>("/memory", (d) => setMemory(d.inuse)));
}

function stopStreams() {
  closers.forEach((c) => c());
  closers = [];
}

function pushHistory(up: number, down: number) {
  const h = history();
  setHistory({ up: [...h.up.slice(1 - HISTORY), up], down: [...h.down.slice(1 - HISTORY), down] });
}

function startMockStreams() {
  let tUp = 0;
  let tDown = 0;
  let phase = 0;
  const timer = setInterval(() => {
    phase += 0.35;
    const down = Math.max(0, 900_000 + Math.sin(phase) * 600_000 + Math.random() * 900_000);
    const up = Math.max(0, 80_000 + Math.cos(phase * 0.7) * 60_000 + Math.random() * 120_000);
    tUp += up;
    tDown += down;
    setSpeed({ up, down });
    pushHistory(up, down);
    setTotals({ up: tUp, down: tDown });
    setMemory(38_000_000 + Math.random() * 4_000_000);
    const hosts = ["www.google.com", "github.com", "api.openai.com", "i.ytimg.com", "discord.com", "telegram.org", "en.wikipedia.org", "cdn.jsdelivr.net"];
    setConnections(
      hosts.map((h, i) => ({
        id: `c${i}`,
        upload: Math.floor(tUp / (i + 3)),
        download: Math.floor(tDown / (i + 2)),
        start: new Date(Date.now() - i * 41_000).toISOString(),
        chains: [i % 3 === 0 ? "direct" : settings.selectedProfile, "proxy"],
        rule: i % 3 === 0 ? "ip_is_private" : "final",
        rulePayload: "",
        metadata: {
          network: i % 4 === 0 ? "udp" : "tcp",
          type: "mixed/mixed-in",
          sourceIP: "127.0.0.1",
          destinationIP: `142.250.${i}.${i * 7}`,
          sourcePort: String(50000 + i),
          destinationPort: "443",
          host: h,
          processPath: ["/usr/bin/firefox", "/opt/telegram/Telegram", "/usr/bin/curl"][i % 3],
        },
      })),
    );
  }, 1000);
  closers.push(() => clearInterval(timer));
  setTimeout(() => setExitInfo({ ip: "203.0.113.42", cc: "JP", country: "Japan", org: "Example Networks", city: "Tokyo" }), 400);
}

// ───────────────────────────── actions ─────────────────────────────

export async function selectProfile(id: string) {
  const g = groupOfProfile(id);
  if (!g) return;
  const sameGroup = g.id === runningGroup();
  setSettings({ selectedProfile: id, selectedGroup: g.id });
  if (status() !== "running") return;
  if (sameGroup && api && runningTags.has(id)) {
    try {
      if (isTauri) await api.select("proxy", id);
      setTimeout(refreshExitInfo, 400);
      return;
    } catch {}
  }
  await restart();
}

export async function setMode(mode: Mode) {
  setSettings({ mode });
  if (status() === "running" && api && isTauri) {
    await api.setMode(CLASH_MODE[mode]).catch(() => {});
    await api.closeAll().catch(() => {});
    setTimeout(refreshExitInfo, 400);
  }
}

export async function setSystemProxy(on: boolean) {
  setSettings({ systemProxy: on });
  if (status() !== "running" || !isTauri) return;
  try {
    if (on) await native.sysproxySet("127.0.0.1", settings.mixedPort, settings.bypass);
    else await native.sysproxyClear();
  } catch (e) {
    toast("error", t("Could not change system proxy"), String(e));
  }
}

export async function setTun(on: boolean) {
  if (on && isTauri) {
    const st = await native.tunStatus().catch(() => null);
    if (st && !st.granted) {
      setTunDialog(true);
      return;
    }
  }
  setSettings({ tun: on }, true);
  if (status() === "running") await restart();
}

export async function grantTun(): Promise<boolean> {
  try {
    await native.tunGrant();
    setSettings({ tun: true }, true);
    flushSaves();
    toast("success", t("TUN mode is ready"));
    if (status() === "running") await restart();
    return true;
  } catch (e: any) {
    toast("error", t("Could not enable TUN"), String(e?.message ?? e));
    return false;
  }
}

export async function refreshExitInfo() {
  if (status() !== "running") return;
  setExitLoading(true);
  const proxy = isTauri ? proxyUrl() : undefined;
  const tryJson = async (url: string, map: (j: any) => any) => {
    const r = await httpFetch(url, { proxy, timeout: 7000, headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error(String(r.status));
    return map(await r.json());
  };
  try {
    if (!isTauri) return;
    const info = await tryJson("https://api.ip.sb/geoip", (j) => ({ ip: j.ip, cc: j.country_code, country: j.country, org: j.organization || j.isp, city: j.city }))
      .catch(() => tryJson("https://ipinfo.io/json", (j) => ({ ip: j.ip, cc: j.country, country: j.country, org: j.org, city: j.city })))
      .catch(async () => {
        const r = await httpFetch("https://www.cloudflare.com/cdn-cgi/trace", { proxy, timeout: 7000 });
        const text = await r.text();
        const kv = Object.fromEntries(text.split("\n").map((l) => l.split("=")));
        return { ip: kv.ip, cc: kv.loc, country: kv.loc };
      });
    setExitInfo(info);
  } catch {
    setExitInfo(null);
  } finally {
    setExitLoading(false);
  }
}

// ───────────────────────────── latency ─────────────────────────────

let testAbort = { cancelled: false };

export function cancelTests() {
  testAbort.cancelled = true;
}

export async function testProfiles(ids: string[]) {
  ids = ids.filter((id) => !testing().has(id));
  if (!ids.length) return;
  testAbort = { cancelled: false };
  const abort = testAbort;
  setTesting((s) => new Set([...s, ...ids]));
  const results = new Map<string, number>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    flushTimer = undefined;
    if (!results.size) return;
    const done = new Map(results);
    results.clear();
    setLatency(done);
    setTesting((s) => {
      const n = new Set(s);
      done.forEach((_, k) => n.delete(k));
      return n;
    });
  };
  const record = (id: string, v: number) => {
    results.set(id, v);
    flushTimer ??= setTimeout(flush, 120);
  };
  const conc = Math.max(1, settings.testConcurrency);
  try {
    const viaMain = status() === "running" && api ? ids.filter((id) => runningTags.has(id)) : [];
    const others = ids.filter((id) => !viaMain.includes(id));
    if (!isTauri) {
      await pool(ids, conc, async (id) => {
        await new Promise((r) => setTimeout(r, 150 + Math.random() * 600));
        record(id, Math.random() < 0.12 ? -1 : Math.round(40 + Math.random() * 380));
      });
      return;
    }
    if (viaMain.length && api) {
      const a = api;
      await pool(viaMain, conc, async (id) => record(id, await a.delay(id, settings.testUrl, settings.testTimeout)), abort);
    }
    if (others.length) await testWithTester(others, conc, record, abort);
  } finally {
    if (flushTimer) clearTimeout(flushTimer);
    flush();
    setTesting((s) => {
      const n = new Set(s);
      ids.forEach((id) => n.delete(id));
      return n;
    });
  }
}

async function testWithTester(ids: string[], conc: number, record: (id: string, v: number) => void, abort: { cancelled: boolean }) {
  let remaining = ids.map((id) => findProfile(id)).filter((p): p is Profile => !!p);
  for (let attempt = 0; attempt < 6 && remaining.length; attempt++) {
    const port = await native.randomPort();
    const secret = uid(16);
    const { config, tags } = buildTestConfig(remaining, findProfile, { port, secret });
    const tester = new ClashApi({ port, secret });
    let testerLog: string[] = [];
    const off = await listen<{ kind: string; lines: string[] }>("core-log", (e) => {
      if (e.kind === "tester") testerLog.push(...e.lines);
    });
    try {
      await native.testerStart(JSON.stringify(config));
      if (await tester.waitReady(8000, () => true)) {
        await pool(tags, conc, async (id) => record(id, await tester.delay(id, settings.testUrl, settings.testTimeout)), abort);
        return;
      }
      // Start failed: find the broken profile, mark it, retry without it.
      const msg = testerLog.join("\n");
      const m = msg.match(/(outbound|endpoint)s?\[(\d+)\]/);
      const list = m ? (m[1] === "outbound" ? config.outbounds : config.endpoints) : null;
      const bad = m && list ? String(list[parseInt(m[2], 10)]?.tag ?? "").split("~")[0] : "";
      if (!bad) {
        remaining.forEach((p) => record(p.id, -1));
        toast("error", t("Latency test failed"), msg.split("\n").slice(-2).join("\n"));
        return;
      }
      record(bad, -1);
      remaining = remaining.filter((p) => p.id !== bad);
    } finally {
      off();
      await native.testerStop().catch(() => {});
    }
  }
}

// ───────────────────────────── subscriptions ─────────────────────────────

const profileKey = (p: Profile) => JSON.stringify(p.outbound);

export function mergeProfiles(old: Profile[], fresh: Profile[]): Profile[] {
  const byKey = new Map(old.map((p) => [profileKey(p), p]));
  const byName = new Map(old.map((p) => [p.name, p]));
  const used = new Set<string>();
  return fresh.map((np) => {
    const match = byKey.get(profileKey(np)) ?? byName.get(np.name);
    if (match && !used.has(match.id)) {
      used.add(match.id);
      const same = profileKey(match) === profileKey(np);
      return { ...np, id: match.id, latency: same ? match.latency : undefined, testedAt: same ? match.testedAt : undefined };
    }
    return np;
  });
}

export async function updateSubscription(gid: string, silent = false): Promise<boolean> {
  const g = groupById(gid);
  if (!g?.url || updatingGroups().has(gid)) return false;
  setUpdatingGroups((s) => new Set([...s, gid]));
  try {
    const proxy = settings.subUpdateViaProxy && status() === "running" ? proxyUrl() : undefined;
    const res = await httpFetch(g.url, { headers: { "User-Agent": g.ua || settings.subUA }, proxy, timeout: 30000 });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    const parsed = parseImport(body);
    if (!parsed.profiles.length) throw new Error(parsed.skipped.length ? `${t("No supported servers")} (${parsed.skipped.length} ${t("skipped")})` : t("No servers found"));
    const info = parseSubInfo(res.headers);
    const interval = parseUpdateInterval(res.headers);
    const affectsRunning = runningGroup() === gid;
    mutateData((d) => {
      const grp = d.groups.find((x) => x.id === gid);
      if (!grp) return;
      grp.profiles = mergeProfiles(grp.profiles, parsed.profiles);
      grp.info = info;
      grp.updatedAt = Date.now();
      grp.error = undefined;
      if (grp.interval === undefined && interval) grp.interval = interval;
      if (info.title && /^(subscription|new subscription)$/i.test(grp.name)) grp.name = info.title;
    }, affectsRunning);
    if (!silent) toast("success", `${t("Updated")} ${g.name}`, `${parsed.profiles.length} ${t("servers")}${parsed.skipped.length ? `, ${parsed.skipped.length} ${t("skipped")}` : ""}`);
    // keep the selection valid
    if (settings.selectedGroup === gid && !groupById(gid)!.profiles.some((p) => p.id === settings.selectedProfile)) {
      const first = groupById(gid)!.profiles[0];
      if (first && status() !== "running") setSettings({ selectedProfile: first.id });
    }
    return true;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    mutateData((d) => {
      const grp = d.groups.find((x) => x.id === gid);
      if (grp) grp.error = msg;
    }, false);
    if (!silent) toast("error", `${t("Update failed")}: ${g.name}`, msg);
    return false;
  } finally {
    setUpdatingGroups((s) => {
      const n = new Set(s);
      n.delete(gid);
      return n;
    });
  }
}

async function autoUpdateSubscriptions() {
  const now = Date.now();
  for (const g of data.groups) {
    if (g.url && g.interval && g.interval > 0 && now - (g.updatedAt ?? 0) > g.interval * 60_000) {
      await updateSubscription(g.id, true);
    }
  }
}

export async function addSubscription(url: string, name: string, ua?: string): Promise<string> {
  const id = uid();
  mutateData((d) => {
    d.groups.push({ id, name: name || t("Subscription"), url, ua: ua || undefined, interval: 720, profiles: [] });
  }, false);
  setSettings({ selectedGroup: id });
  const ok = await updateSubscription(id);
  if (ok && !settings.selectedProfile) {
    const first = groupById(id)?.profiles[0];
    if (first) setSettings({ selectedProfile: first.id });
  }
  return id;
}

/** Import share links / configs into a group. Returns imported count. */
export function importText(text: string, gid = settings.selectedGroup): { added: number; skipped: number } {
  const trimmed = text.trim();
  // a lone subscription URL
  if (/^https?:\/\/\S+$/i.test(trimmed) && !/^https?:\/\/[^/]*@/.test(trimmed)) {
    addSubscription(trimmed, "");
    return { added: -1, skipped: 0 };
  }
  const r = parseImport(trimmed);
  let group: Group | undefined = groupById(gid);
  if (!group || group.url) group = data.groups.find((g) => !g.url);
  let targetId = group?.id;
  mutateData((d) => {
    if (!targetId) {
      targetId = uid();
      d.groups.unshift({ id: targetId, name: t("My Servers"), profiles: [] });
    }
    d.groups.find((g) => g.id === targetId)!.profiles.push(...r.profiles);
  }, runningGroup() === targetId);
  if (r.profiles.length) {
    setSettings({ selectedGroup: targetId! });
    if (!settings.selectedProfile) setSettings({ selectedProfile: r.profiles[0].id });
  }
  return { added: r.profiles.length, skipped: r.skipped.length };
}

export function deleteProfiles(ids: string[]) {
  const set = new Set(ids);
  mutateData((d) => {
    for (const g of d.groups) g.profiles = g.profiles.filter((p) => !set.has(p.id));
  });
  if (set.has(settings.selectedProfile)) setSettings({ selectedProfile: activeGroup()?.profiles[0]?.id ?? "" });
}

export function upsertProfile(gid: string, p: Profile) {
  mutateData((d) => {
    const g = d.groups.find((x) => x.id === gid);
    if (!g) return;
    const i = g.profiles.findIndex((x) => x.id === p.id);
    if (i >= 0) g.profiles[i] = p;
    else g.profiles.push(p);
  }, runningGroup() === gid);
}

export function deleteGroup(gid: string) {
  mutateData((d) => {
    d.groups = d.groups.filter((g) => g.id !== gid);
    if (d.groups.length === 0) d.groups.push({ id: uid(), name: t("My Servers"), profiles: [] });
  });
  if (settings.selectedGroup === gid) setSettings({ selectedGroup: data.groups[0].id });
  if (!findProfile(settings.selectedProfile)) setSettings({ selectedProfile: "" });
}

export function sortGroup(gid: string, by: "latency" | "name") {
  mutateData((d) => {
    const g = d.groups.find((x) => x.id === gid);
    if (!g) return;
    const lat = (p: Profile) => (p.latency === undefined ? 1e9 : p.latency < 0 ? 1e10 : p.latency);
    g.profiles.sort((a, b) => (by === "latency" ? lat(a) - lat(b) : a.name.localeCompare(b.name, undefined, { numeric: true })));
  }, false);
}

export async function shutdown() {
  flushSaves();
  await native.quit();
}

// keep imports used for tree-shaking clarity
void bumpConfig;

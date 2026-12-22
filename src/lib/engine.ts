// The engine: owns the sing-box lifecycle and every side effect around it.
import { batch, createEffect, on } from "solid-js";
import { unwrap } from "solid-js/store";
import { ClashApi, type ConnectionsSnapshot } from "./clash";
import { AUTO, buildConfig, buildTestConfig, CLASH_MODE, configErrorReason, offendingProfile, requiredRuleSets } from "./config";
import { isTauri, listen, native, httpFetch, clipboardRead } from "./native";
import { DEFAULT_SUB_INTERVAL, ruleSetUrls, type RuleSetRef } from "./presets";
import { parseImport, parsePaste, parseSubInfo, parseUpdateInterval } from "./subscription";
import {
  activeGroup, autoAvailable, autoId, autoNow, broken, brokenReason, bumpConfig, configVersion, data, findProfile, flushSaves, groupById,
  groupOfProfile, history, HISTORY, isAuto, loadState, logMark, logsSince, mutateData, outboundKey, platform, pushLog, runningGroup,
  runningInbound, setAutoNow, setBroken, setConnections, setCoreVersion, setDataDir, setExitInfo, setExitLoading, setHistory, setLastError,
  setLatency, setMemory, setPlatform, setRunningGroup, setRunningInbound, setRunningTun, setRunningVersion, setSettings, setSpeed,
  setStartedAt, setStatus, setTesting, setTotals, settings, setUpdatingGroups, status, testing, updatingGroups,
} from "./store";
import type { Group, Mode, Profile, RouteRule, Settings } from "./types";
import { allTranslations, t } from "./i18n";
import { setPage, setTunDialog, toast, tunDialog } from "./ui";
import { pool, sleep, uid } from "./util";

let api: ClashApi | null = null;
let closers: (() => void)[] = [];
let coreId = 0;
/** Bumped by every connect, disconnect and crash. Async work holding an older number must stop. */
let session = 0;
/** Exit codes by run id. Events can arrive before the id of a run is known here. */
const exits = new Map<number, number | null>();
let crashes: number[] = [];
let proxyOn = false;
let runningTags = new Set<string>();
let ruleFiles = new Map<string, { path: string; modified: number }>();

export const clash = () => api;

const errorText = (e: any) => String(e?.message ?? e);

// ───────────────────────────── init ─────────────────────────────

export async function init() {
  const paths = await native.paths().catch(() => null);
  if (paths) {
    setPlatform(paths.os);
    setDataDir(paths.data);
  }
  const recovered = await loadState();
  if (recovered.length) toast("warn", t("Restored from a backup"), t("A settings file was damaged, so the last good copy is in use. Check your servers and rules."), undefined, 15000);
  native.coreVersion().then(setCoreVersion).catch(() => setCoreVersion("?"));
  await refreshRuleFiles();

  await listen<{ kind: string; id: number; lines: string[] }>("core-log", (e) => {
    if (e.kind === "main") for (const l of e.lines) pushLog(l);
    else testerError = e.lines.filter((l) => l.includes("FATAL")).at(-1) ?? testerError;
  });
  await listen<{ kind: string; id: number; code: number | null }>("core-exit", (e) => {
    exits.set(e.id, e.code);
    if (exits.size > 64) exits.delete(exits.keys().next().value!);
    if (e.kind === "main" && e.id === coreId && status() === "running") onCrash(e.code);
  });
  await listen<string>("tray-action", onTrayAction);

  native.setCloseToTray(settings.closeToTray).catch(() => {});

  // Tray mirrors state.
  createEffect(
    on([status, () => settings.systemProxy, () => settings.tun, () => settings.mode, () => settings.selectedProfile, () => settings.lang], () => syncTray()),
  );

  // Periodic subscription and rule-set refresh.
  setInterval(autoUpdateSubscriptions, 60_000);
  setTimeout(autoUpdateSubscriptions, 8_000);
  setInterval(autoUpdateRuleSets, 6 * 3600_000);
  setTimeout(autoUpdateRuleSets, 60_000);

  // Runs before connecting, or it could undo what connecting just set.
  void clearStaleProxy().then(() => {
    const resume = settings.resume;
    if (resume) setSettings({ resume: false });
    if (settings.selectedProfile && (resume || settings.autoConnect)) connect();
  });
}

/** A previous crash may have left the OS pointing at our dead port. */
async function clearStaleProxy() {
  if (!isTauri) return;
  try {
    const cur = await native.sysproxyGet();
    if (cur.enabled && cur.port === settings.mixedPort && /^(127\.0\.0\.1|localhost)$/.test(cur.host)) await native.sysproxyClear();
  } catch {}
}

async function onTrayAction(id: string) {
  if (id === "toggle") await toggle();
  else if (id === "sysproxy") await setSystemProxy(!settings.systemProxy);
  else if (id === "tun") await setTun(!settings.tun);
  else if (id.startsWith("mode:")) await setMode(id.slice(5) as Mode);
  // The OS flips menu check marks by itself, even when we did not change anything.
  syncTray();
  // Questions and errors are useless inside a hidden window.
  if (tunDialog() || status() === "error" || !resolveSelection()) native.windowShow().catch(() => {});
}

export const profileName = (id: string) => (isAuto(id) ? t("Auto") : (findProfile(id)?.name ?? ""));

function syncTray() {
  if (!isTauri) return;
  const name = profileName(settings.selectedProfile);
  const running = status() === "running";
  native
    .trayUpdate(
      { connected: running, sysproxy: settings.systemProxy, tun: settings.tun, mode: settings.mode, tooltip: running && name ? `Tachyon — ${name}` : "Tachyon" },
      {
        show: t("Show Tachyon"),
        connect: t("Connect"),
        disconnect: t("Disconnect"),
        sysproxy: t("System Proxy"),
        tun: t("TUN Mode"),
        mode: t("Mode"),
        rule: t("Rule"),
        global: t("Global"),
        direct: t("Direct"),
        quit: t("Quit"),
        status: running ? `● ${name || t("Connected")}` : `○ ${t("Not connected")}`,
      },
    )
    .catch(() => {});
}

// ───────────────────────────── rule-sets ─────────────────────────────

export async function refreshRuleFiles() {
  try {
    const list = await native.rulesList();
    ruleFiles = new Map(list.map((f) => [f.tag, { path: f.path, modified: f.modified }]));
    return list;
  } catch {
    return [];
  }
}

const ruleSetPath = (ref: RuleSetRef) => ruleFiles.get(ref.tag)?.path ?? (isTauri ? undefined : `/rules/${ref.tag}.srs`);

/** Download rule-sets, trying every mirror both ways. Returns the ones that failed. */
async function downloadRuleSets(refs: RuleSetRef[], viaProxy: boolean): Promise<{ ref: RuleSetRef; error: string }[]> {
  const failed: { ref: RuleSetRef; error: string }[] = [];
  const proxy = status() === "running" ? proxyUrl() : null;
  const routes = proxy === null ? [null] : viaProxy ? [proxy, null] : [null, proxy];
  await pool(refs, 4, async (ref) => {
    let error = "";
    for (const via of routes)
      for (const url of ruleSetUrls(ref, data.routing.mirror)) {
        try {
          await native.rulesDownload(url, ref.tag, via);
          return;
        } catch (e) {
          error ||= errorText(e); // the preferred source explains it best
        }
      }
    failed.push({ ref, error });
  });
  await refreshRuleFiles();
  return failed;
}

const missingRuleSets = () => (isTauri ? requiredRuleSets(data.routing).filter((r) => !ruleFiles.has(r.tag)) : []);

async function ensureRuleSets(): Promise<RuleSetRef[]> {
  const missing = missingRuleSets();
  if (!missing.length) return [];
  pushLog(`downloading ${missing.length} rule-set(s): ${missing.map((m) => m.tag).join(", ")}`);
  return (await downloadRuleSets(missing, false)).map((f) => f.ref);
}

/** The network blocked these downloads before we were connected; now there is a proxy. */
async function retryRuleSets(refs: RuleSetRef[]) {
  const failed = await downloadRuleSets(refs, true);
  if (failed.length) toast("warn", t("Some rule-sets could not be downloaded"), `${failed.map((f) => `${f.ref.tag}: ${f.error}`).join("\n")}\n${t("Their rules are skipped until they are available.")}`);
  if (failed.length < refs.length) {
    bumpConfig();
    toast("info", t("Rule-sets downloaded"), t("Restart to use the rules that need them."), { label: t("Restart"), run: () => restart() }, 15000);
  }
}

export async function updateAllRuleSets() {
  const refs = requiredRuleSets(data.routing);
  if (!refs.length) return toast("info", t("No rule-sets in use"));
  const added = missingRuleSets().length;
  const failed = await downloadRuleSets(refs, true);
  if (failed.length) toast("error", t("Rule-set update failed"), failed.map((f) => `${f.ref.tag}: ${f.error}`).join("\n"));
  else toast("success", t("Rule-sets updated"), `${refs.length} ${t("files")}`);
  // sing-box reloads files it already uses on its own; only new ones need a restart.
  if (status() === "running" && added > missingRuleSets().length) bumpConfig();
}

const RULE_SET_MAX_AGE = 7 * 86_400_000;

async function autoUpdateRuleSets() {
  if (!isTauri) return;
  const old = requiredRuleSets(data.routing).filter((r) => {
    const f = ruleFiles.get(r.tag);
    return f && Date.now() - f.modified > RULE_SET_MAX_AGE;
  });
  if (!old.length) return;
  const failed = await downloadRuleSets(old, true);
  pushLog(`updated ${old.length - failed.length} of ${old.length} rule-set(s) older than a week`);
}

// ───────────────────────────── lifecycle ─────────────────────────────

/** Our own local proxy, as the running core serves it. */
export const proxyUrl = () => {
  const { port, user, pass } = runningInbound() ?? { port: settings.mixedPort, user: settings.authUser, pass: settings.authPass };
  return `http://${user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : ""}127.0.0.1:${port}`;
};

function describeConfigError(msg: string, config: any): string {
  const p = findProfile(offendingProfile(msg, config) ?? "");
  return p ? `${t("Server")} “${p.name}”: ${configErrorReason(msg)}` : msg;
}

const lastErrorSince = (mark: number, levels = ["fatal", "panic", "error"]) => logsSince(mark).filter((l) => levels.includes(l.level)).at(-1)?.text;

/** Without a code, something outside (the user, the OS running out of memory) killed it. */
const exitText = (code: number | null | undefined) => (code == null ? t("sing-box was killed from outside") : `${t("sing-box exited with code")} ${code}`);

/** The server connect() would use. A deleted selection falls back to the first server. */
function resolveSelection(): Selection | null {
  const id = settings.selectedProfile;
  const group = groupOfProfile(id);
  if (group && (!isAuto(id) || autoAvailable(group))) return { group, id };
  const fallback = group?.profiles.length ? group : activeGroup();
  const first = fallback?.profiles[0];
  return first ? { group: fallback!, id: first.id } : null;
}

type Selection = { group: Group; id: string };

/** `sel` and `s` stay fixed during one connect, whatever is changed in the UI meanwhile. */
export function buildCurrent(api: { port: number; secret: string }, sel: Selection | null = resolveSelection(), s: Settings = settings, skip?: ReadonlySet<string>) {
  if (!sel) throw new Error(t("No servers yet"));
  return buildConfig({
    settings: s,
    routing: data.routing,
    profiles: sel.group.profiles,
    lookup: findProfile,
    selected: isAuto(sel.id) ? AUTO : sel.id,
    skip,
    tun: s.tun,
    api,
    ruleSetPath,
    platform: platform(),
  }).config;
}

const brokenIds = () =>
  new Set(
    [...broken().keys()].filter((id) => {
      const p = findProfile(id);
      return p && brokenReason(p);
    }),
  );

function markBroken(p: Profile, msg: string) {
  setBroken((m) => new Map(m).set(p.id, { key: outboundKey(p), reason: configErrorReason(msg) }));
}

/** The server a failed start is about, unless it has to work or was already left out. */
function culprit(msg: string, config: any, skip: ReadonlySet<string>, keep = ""): Profile | undefined {
  const p = findProfile(offendingProfile(msg, config) ?? "");
  return p && p.id !== keep && !skip.has(p.id) ? p : undefined;
}

/**
 * sing-box rejects a whole config over one bad server, and subscriptions do contain bad
 * servers. Ask it which ones it cannot load until the rest passes. `keep` must work.
 */
async function excludeBroken(build: (skip: ReadonlySet<string>) => any, skip: ReadonlySet<string>, keep = ""): Promise<Set<string>> {
  const out = new Set(skip);
  for (;;) {
    const config = build(out);
    try {
      await native.coreCheck(JSON.stringify(config));
      return out;
    } catch (e) {
      const msg = errorText(e);
      const p = culprit(msg, config, out, keep);
      if (!p) throw new Error(describeConfigError(msg, config));
      out.add(p.id);
      markBroken(p, msg);
    }
  }
}

function reportSkipped(before: ReadonlySet<string>, after: ReadonlySet<string>) {
  const names = [...after].filter((id) => !before.has(id)).map((id) => findProfile(id)?.name ?? id);
  if (names.length)
    toast("warn", `${names.length} ${t(names.length === 1 ? "server was skipped" : "servers were skipped")}`, `${t("sing-box cannot use their settings:")} ${names.slice(0, 5).join(", ")}${names.length > 5 ? "…" : ""}`, undefined, 8000);
}

function resetRuntime() {
  api = null;
  coreId = 0;
  runningTags = new Set();
  exitRequest++;
  batch(() => {
    setSpeed({ up: 0, down: 0 });
    setConnections([]);
    setMemory(0);
    setExitInfo(null);
    setExitLoading(false);
    setRunningGroup("");
    setRunningInbound(null);
    setAutoNow("");
  });
}

const CANCELLED = Symbol("cancelled");

export async function connect(): Promise<void> {
  if (status() !== "idle" && status() !== "error") return;
  const sel = resolveSelection();
  if (!sel) {
    toast("warn", t("Pick a server first"), t("Import a share link or subscription on the Servers page."));
    return;
  }
  if (sel.id !== settings.selectedProfile) {
    if (settings.selectedProfile) toast("info", t("The selected server no longer exists"), `${t("Using")} ${profileName(sel.id)}`);
    setSettings({ selectedProfile: sel.id });
  }

  const mine = ++session;
  const alive = () => mine === session;
  const guard = () => {
    if (!alive()) throw CANCELLED;
  };
  // What this core runs with. Later changes show up as "Restart to apply changes".
  const s = { ...unwrap(settings) };
  const version = configVersion();
  const tun = s.tun;
  const inbound = { port: s.mixedPort, user: s.authUser, pass: s.authPass };
  let id = 0;
  setStatus("starting");
  setLastError("");
  try {
    if (isTauri) {
      if (tun && !(await native.tunStatus()).granted) {
        guard();
        setStatus("idle");
        setTunDialog("connect");
        return;
      }
      if (!(await native.portFree(inbound.port))) {
        guard();
        return portInUse(inbound.port);
      }
    }
    const missing = await ensureRuleSets();
    guard();

    const secret = uid(24);
    const known = brokenIds();
    let skip = known;
    let config: any;
    let mark = logMark();
    for (;;) {
      const port = await native.randomPort();
      guard();
      config = buildCurrent({ port, secret }, sel, s, skip);
      mark = logMark();
      id = await native.coreStart(JSON.stringify(config), tun);
      guard();
      const client = new ClashApi({ port, secret });
      api = client;
      if (!isTauri || (await client.waitReady(12000, () => alive() && !exits.has(id)))) break;
      guard();
      await native.coreStop(id);
      await sleep(150); // let the last stderr batch land
      guard();
      const msg = lastErrorSince(mark) ?? t("sing-box did not start in time");
      const bad = culprit(msg, config, skip, sel.id);
      if (!bad) throw new Error(describeConfigError(msg, config));
      markBroken(bad, msg);
      // `check` finds the others quickly, but not everything: some only fail on start (a
      // malformed WireGuard key), and those come back here one by one.
      skip = await excludeBroken((without) => buildCurrent({ port, secret }, sel, s, without), new Set([...skip, bad.id]), sel.id);
      guard();
    }

    if (isTauri) {
      await api!.select("proxy", config.outbounds[0].default).catch(() => {});
      await api!.setMode(CLASH_MODE[settings.mode]).catch(() => {});
      guard();
      setRunningInbound(inbound);
      if (settings.systemProxy) {
        await applySystemProxy(true).catch((e) => toast("warn", t("Could not set system proxy"), errorText(e)));
        if (!alive()) {
          // disconnect() may have cleared the proxy just before we set it
          if (status() !== "starting" && status() !== "running") await applySystemProxy(false).catch(() => {});
          throw CANCELLED;
        }
      }
      if (exits.has(id)) throw new Error(lastErrorSince(mark) ?? exitText(exits.get(id)));
    }
    runningTags = new Set(config.outbounds[0].outbounds);
    coreId = id;
    batch(() => {
      setHistory({ up: new Array(HISTORY).fill(0), down: new Array(HISTORY).fill(0) });
      setTotals({ up: 0, down: 0 });
      setRunningInbound(inbound);
      setRunningVersion(version);
      setRunningGroup(sel.group.id);
      setRunningTun(tun);
      setStartedAt(Date.now());
      setStatus("running");
    });
    reportSkipped(known, skip);
    startStreams();
    setTimeout(refreshExitInfo, 600);
    if (missing.length) void retryRuleSets(missing);
    // picked another server while we were starting
    if (settings.selectedProfile !== sel.id) await selectProfile(settings.selectedProfile);
  } catch (e: any) {
    if (id) await native.coreStop(id).catch(() => {});
    if (e === CANCELLED || !alive()) return;
    await releaseProxy();
    resetRuntime();
    const msg = t(errorText(e));
    if (msg.includes("privilege-required") || msg.includes("admin-required")) {
      setStatus("idle");
      setTunDialog("connect");
      return;
    }
    setLastError(msg);
    setStatus("error");
    toast("error", t("Failed to connect"), msg);
  }
}

function portInUse(port: number) {
  const msg = `${t("Port")} ${port} ${t("is already in use. Change the mixed port in Settings.")}`;
  setLastError(msg);
  setStatus("error");
  toast("error", t("Failed to connect"), msg, {
    label: t("Use another port"),
    run: async () => {
      setSettings({ mixedPort: await native.randomPort() }, true);
      await connect();
    },
  }, 15000);
}

export async function disconnect() {
  if (status() === "idle" || status() === "stopping") return;
  const mine = ++session;
  setStatus("stopping");
  stopStreams();
  await releaseProxy();
  await native.coreStop().catch(() => {});
  if (mine !== session) return;
  resetRuntime();
  setStatus("idle");
}

export async function restart() {
  await disconnect();
  await connect();
}

export const toggle = () => (status() === "running" || status() === "starting" ? disconnect() : connect());

/** The core died on its own. Come back by ourselves unless it keeps happening. */
async function onCrash(code: number | null) {
  const mine = ++session;
  const now = Date.now();
  const msg = lastErrorSince(logMark() - 30, ["fatal", "panic"]) ?? exitText(code);
  crashes = crashes.filter((at) => now - at < 300_000);
  const retry = crashes.length < 3;
  crashes.push(now);
  stopStreams();
  resetRuntime();
  setLastError(msg);
  setStatus("error");
  if (retry) toast("warn", t("Core stopped unexpectedly, reconnecting…"), msg);
  else toast("error", t("Core stopped unexpectedly"), msg, { label: t("Reconnect"), run: () => connect() }, 20000);
  await releaseProxy();
  if (retry) {
    await sleep(500);
    if (mine === session) await connect();
  }
}

// ───────────────────────────── streams ─────────────────────────────

function startStreams() {
  stopStreams();
  if (!api) return;
  if (!isTauri) return startMockStreams();
  const a = api;
  closers.push(
    a.stream<{ up: number; down: number }>("/traffic", (d) => {
      setSpeed(d);
      pushHistory(d.up, d.down);
    }),
  );
  closers.push(
    a.stream<ConnectionsSnapshot>("/connections?interval=1000", (d) => {
      batch(() => {
        setTotals({ up: d.uploadTotal, down: d.downloadTotal });
        setConnections(d.connections ?? []);
      });
    }),
  );
  closers.push(a.stream<{ inuse: number }>("/memory", (d) => d.inuse && setMemory(d.inuse)));
  const auto = setInterval(refreshAuto, 4000);
  closers.push(() => clearInterval(auto));
  void refreshAuto();
}

/** Which server the Auto option currently goes through. */
async function refreshAuto() {
  const a = api;
  if (!a || !isAuto(settings.selectedProfile)) return void setAutoNow("");
  if (!isTauri) return; // the preview has no core to ask
  const now = await a.now(AUTO).catch(() => "");
  if (a !== api) return;
  if (autoNow() && now && now !== autoNow()) setTimeout(refreshExitInfo, 400);
  setAutoNow(now);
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
  const live = status() === "running";
  const p = findProfile(id);
  const reason = p && brokenReason(p);
  if (live && reason) return void toast("error", `${t("sing-box cannot use")} “${p!.name}”`, reason);
  const sameGroup = g.id === runningGroup();
  setSettings({ selectedProfile: id, selectedGroup: g.id });
  if (!live) return;
  const tag = isAuto(id) ? AUTO : id;
  if (sameGroup && api && runningTags.has(tag)) {
    try {
      if (isTauri) await api.select("proxy", tag);
      else setAutoNow(isAuto(id) ? g.profiles[0].id : "");
      void refreshAuto();
      setTimeout(refreshExitInfo, 400);
      return;
    } catch {}
  }
  await restart();
}

/** Select a server and make sure we are connected through it. */
export async function useProfile(id: string) {
  await selectProfile(id);
  if (status() === "idle" || status() === "error") await connect();
}

export async function setMode(mode: Mode) {
  setSettings({ mode });
  if (status() === "running" && api && isTauri) {
    await api.setMode(CLASH_MODE[mode]).catch(() => {});
    await api.closeAll().catch(() => {});
    setTimeout(refreshExitInfo, 400);
  }
}

async function applySystemProxy(on: boolean) {
  if (!isTauri) return;
  proxyOn = on;
  if (on) await native.sysproxySet("127.0.0.1", runningInbound()?.port ?? settings.mixedPort, unwrap(settings.bypass));
  else await native.sysproxyClear();
}

/** Give the system proxy back. The shell keeps the old settings until this worked, and retries on exit. */
async function releaseProxy() {
  if (proxyOn) await applySystemProxy(false).catch((e) => toast("error", t("Could not restore the system proxy"), errorText(e), undefined, 15000));
}

export async function setSystemProxy(on: boolean) {
  setSettings({ systemProxy: on });
  if (status() !== "running") return;
  try {
    await applySystemProxy(on);
  } catch (e) {
    toast("error", t("Could not change system proxy"), errorText(e));
  }
}

export async function setBypass(list: string[]) {
  setSettings({ bypass: list });
  if (status() === "running" && settings.systemProxy) await applySystemProxy(true).catch(() => {});
}

export async function setTun(on: boolean) {
  if (on && isTauri) {
    const st = await native.tunStatus().catch(() => null);
    if (st && !st.granted) {
      setTunDialog("enable");
      return;
    }
  }
  setSettings({ tun: on }, true);
  if (status() === "running") await restart();
}

export async function grantTun(): Promise<boolean> {
  const connectAfter = tunDialog() === "connect" || status() === "running";
  const before = settings.tun;
  try {
    if (platform() === "windows") {
      // Granting replaces this process with an elevated one: leave it instructions.
      setSettings({ tun: true, resume: connectAfter }, true);
      await flushSaves();
    }
    await native.tunGrant();
    setSettings({ tun: true }, true);
    toast("success", t("TUN mode is ready"));
    if (status() === "running") await restart();
    else if (connectAfter) await connect();
    return true;
  } catch (e) {
    setSettings({ tun: before, resume: false }, true);
    toast("error", t("Could not enable TUN"), errorText(e));
    return false;
  }
}

/** Send one destination somewhere specific from now on (connections page). */
export function addQuickRule(match: string, outbound: RouteRule["outbound"]) {
  mutateData((d) => {
    d.routing.rules = d.routing.rules.filter((r) => !(r.match.length === 1 && r.match[0] === match));
    d.routing.rules.unshift({ id: uid(), enabled: true, outbound, match: [match] });
    d.routing.preset = "custom";
  });
  toast("success", t("Rule added"), match, status() === "running" ? { label: t("Restart to apply changes"), run: () => restart() } : undefined, 8000);
}

let exitRequest = 0;

export async function refreshExitInfo() {
  if (status() !== "running" || !isTauri) return;
  const mine = ++exitRequest; // a slow answer for the previous server must not win
  setExitLoading(true);
  const proxy = proxyUrl();
  const tryJson = async (url: string, map: (j: any) => any) => {
    const r = await httpFetch(url, { proxy, timeout: 7000, headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error(String(r.status));
    return map(await r.json());
  };
  let info = null;
  try {
    info = await tryJson("https://api.ip.sb/geoip", (j) => ({ ip: j.ip, cc: j.country_code, country: j.country, org: j.organization || j.isp, city: j.city }))
      .catch(() => tryJson("https://ipinfo.io/json", (j) => ({ ip: j.ip, cc: j.country, country: j.country, org: j.org, city: j.city })))
      .catch(async () => {
        const r = await httpFetch("https://www.cloudflare.com/cdn-cgi/trace", { proxy, timeout: 7000 });
        const text = await r.text();
        const kv = Object.fromEntries(text.split("\n").map((l) => l.split("=")));
        return { ip: kv.ip, cc: kv.loc, country: kv.loc };
      });
  } catch {}
  if (mine !== exitRequest) return;
  setExitInfo(info);
  setExitLoading(false);
}

// ───────────────────────────── latency ─────────────────────────────

const testRuns = new Set<{ cancelled: boolean }>();
/** Only one tester core can exist, so runs that need it wait for each other. */
let testerQueue: Promise<unknown> = Promise.resolve();
let testerError = "";

export function cancelTests() {
  testRuns.forEach((r) => (r.cancelled = true));
  setTesting(new Set<string>());
}

export async function testProfiles(ids: string[]) {
  ids = ids.filter((id) => !testing().has(id) && !isAuto(id));
  if (!ids.length) return;
  const run = { cancelled: false };
  testRuns.add(run);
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
    if (run.cancelled) return; // an interrupted test says nothing about the server
    results.set(id, v);
    flushTimer ??= setTimeout(flush, 120);
  };
  const conc = Math.max(1, settings.testConcurrency);
  try {
    if (!isTauri) {
      await pool(ids, conc, async (id) => {
        await sleep(150 + Math.random() * 600);
        record(id, Math.random() < 0.12 ? -1 : Math.round(40 + Math.random() * 380));
      }, run);
      return;
    }
    const main = status() === "running" ? api : null;
    const viaMain = main ? ids.filter((id) => runningTags.has(id)) : [];
    const others = ids.filter((id) => !viaMain.includes(id));
    if (main && viaMain.length) {
      await pool(viaMain, conc, async (id) => {
        const v = await main.delay(id, settings.testUrl, settings.testTimeout);
        if (main === api) record(id, v);
      }, run);
    }
    if (others.length) {
      const turn = testerQueue.then(() => testWithTester(others, conc, record, run));
      testerQueue = turn.catch(() => {});
      await turn;
    }
  } catch (e) {
    if (!run.cancelled) toast("error", t("Latency test failed"), errorText(e));
  } finally {
    testRuns.delete(run);
    clearTimeout(flushTimer);
    flush();
    if (!run.cancelled)
      setTesting((s) => {
        const n = new Set(s);
        ids.forEach((id) => n.delete(id));
        return n;
      });
  }
}

async function testWithTester(ids: string[], conc: number, record: (id: string, v: number) => void, run: { cancelled: boolean }) {
  const profiles = ids.map(findProfile).filter((p): p is Profile => !!p);
  const secret = uid(16);
  let skip: ReadonlySet<string> = brokenIds();
  while (!run.cancelled) {
    const port = await native.randomPort();
    const build = (s: ReadonlySet<string>) => buildTestConfig(profiles.filter((p) => !s.has(p.id)), findProfile, { port, secret });
    skip = await excludeBroken((s) => build(s).config, skip);
    if (run.cancelled) return;
    const { config, tags } = build(skip);
    // Servers that cannot be loaded, and chains that cannot be built, will never work.
    for (const p of profiles) if (!tags.includes(p.id)) record(p.id, -1);
    if (!tags.length) return;
    const tester = new ClashApi({ port, secret });
    testerError = "";
    const id = await native.testerStart(JSON.stringify(config));
    try {
      if (await tester.waitReady(8000, () => !exits.has(id) && !run.cancelled)) {
        await pool(tags, conc, async (tag) => {
          const v = await tester.delay(tag, settings.testUrl, settings.testTimeout);
          if (!exits.has(id)) record(tag, v);
        }, run);
        return;
      }
    } finally {
      await native.testerStop(id).catch(() => {});
    }
    if (run.cancelled) return;
    await sleep(150); // let the last stderr batch land
    const bad = culprit(testerError, config, skip);
    if (!bad) throw new Error(testerError ? describeConfigError(testerError, config) : t("sing-box did not start in time"));
    markBroken(bad, testerError);
    skip = new Set([...skip, bad.id]);
  }
}

// ───────────────────────────── subscriptions ─────────────────────────────

const profileKey = (p: Profile) => JSON.stringify(p.outbound);

/** Keep ids (selection, chains) and latency across an update: same server first, then same name. */
export function mergeProfiles(old: Profile[], fresh: Profile[]): Profile[] {
  const pick = (index: Map<string, Profile[]>, key: string) => index.get(key)?.shift();
  const index = (list: Profile[], key: (p: Profile) => string) => {
    const m = new Map<string, Profile[]>();
    for (const p of list) m.set(key(p), [...(m.get(key(p)) ?? []), p]);
    return m;
  };
  const byKey = index(old, (p) => `${p.name}\n${profileKey(p)}`);
  const exact = fresh.map((np) => pick(byKey, `${np.name}\n${profileKey(np)}`));
  const used = new Set(exact.map((p) => p?.id));
  const byOutbound = index(old.filter((p) => !used.has(p.id)), profileKey);
  const same = fresh.map((np, i) => exact[i] ?? pick(byOutbound, profileKey(np)));
  same.forEach((p) => used.add(p?.id));
  const byName = index(old.filter((p) => !used.has(p.id)), (p) => p.name);
  return fresh.map((np, i) => {
    const match = same[i];
    if (match) return { ...np, id: match.id, latency: match.latency, testedAt: match.testedAt };
    const renewed = pick(byName, np.name);
    return renewed ? { ...np, id: renewed.id } : np;
  });
}

const lastAttempt = new Map<string, number>();

export const subInterval = (g: Group) => g.interval ?? g.providerInterval ?? DEFAULT_SUB_INTERVAL;

export async function updateSubscription(gid: string, silent = false): Promise<boolean> {
  const g = groupById(gid);
  if (!g?.url || updatingGroups().has(gid)) return false;
  lastAttempt.set(gid, Date.now());
  setUpdatingGroups((s) => new Set([...s, gid]));
  try {
    const proxy = settings.subUpdateViaProxy && status() === "running" ? proxyUrl() : undefined;
    const res = await httpFetch(g.url, { headers: { "User-Agent": g.ua || settings.subUA }, proxy, timeout: 30000 });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.text();
    const parsed = parseImport(body);
    if (!parsed.profiles.length) throw new Error(parsed.skipped.length ? `${t("No supported servers")} (${parsed.skipped.length} ${t("skipped")})` : t("No servers found"));
    const current = groupById(gid);
    if (!current) return false; // deleted while we were downloading
    const info = parseSubInfo(res.headers);
    const merged = mergeProfiles(unwrap(current.profiles), parsed.profiles);
    const fingerprint = (list: Profile[]) => JSON.stringify(list.map((p) => [p.id, p.outbound]));
    const changed = fingerprint(merged) !== fingerprint(current.profiles);
    mutateData((d) => {
      const grp = d.groups.find((x) => x.id === gid)!;
      grp.profiles = merged;
      grp.info = info;
      grp.updatedAt = Date.now();
      grp.error = undefined;
      grp.providerInterval = parseUpdateInterval(res.headers);
      if (info.title && (grp.autoName || allTranslations("Subscription").includes(grp.name))) grp.name = info.title;
    }, changed && runningGroup() === gid);
    if (!silent) toast("success", `${t("Updated")} ${groupById(gid)!.name}`, `${merged.length} ${t("servers")}${parsed.skipped.length ? `, ${parsed.skipped.length} ${t("skipped")}` : ""}`);
    // keep the selection valid; a live connection keeps its server until the next connect
    if (settings.selectedGroup === gid && status() !== "running" && !groupOfProfile(settings.selectedProfile)) setSettings({ selectedProfile: merged[0].id });
    return true;
  } catch (e) {
    const msg = errorText(e);
    if (groupById(gid) && groupById(gid)!.error !== msg)
      mutateData((d) => {
        d.groups.find((x) => x.id === gid)!.error = msg;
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

/** After a failure, wait before bothering the provider again. */
const RETRY_AFTER = 15 * 60_000;

async function autoUpdateSubscriptions() {
  const now = Date.now();
  for (const g of [...data.groups]) {
    const interval = subInterval(g) * 60_000;
    if (g.url && interval > 0 && now - (g.updatedAt ?? 0) > interval && now - (lastAttempt.get(g.id) ?? 0) > RETRY_AFTER) {
      await updateSubscription(g.id, true);
    }
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

export async function addSubscription(url: string, opts: { name?: string; ua?: string; interval?: number } = {}): Promise<string> {
  const existing = data.groups.find((g) => g.url === url);
  if (existing) {
    setSettings({ selectedGroup: existing.id });
    await updateSubscription(existing.id);
    return existing.id;
  }
  const id = uid();
  mutateData((d) => {
    d.groups.push({ id, name: opts.name || hostOf(url) || t("Subscription"), autoName: !opts.name || undefined, url, ua: opts.ua || undefined, interval: opts.interval, profiles: [] });
  }, false);
  setSettings({ selectedGroup: id });
  const ok = await updateSubscription(id);
  if (ok && !groupOfProfile(settings.selectedProfile)) {
    const first = groupById(id)?.profiles[0];
    if (first) setSettings({ selectedProfile: first.id });
  }
  return id;
}

/** Import share links, configs and subscription URLs in any mix. */
export function importText(text: string, gid = settings.selectedGroup): { added: number; skipped: number; subscriptions: number } {
  const { subscriptions: subs, result: r } = parsePaste(text);
  void (async () => {
    for (const s of subs) await addSubscription(s.url, { name: s.name });
  })();

  if (r.profiles.length) {
    const wanted = groupById(gid);
    let targetId = (wanted && !wanted.url ? wanted : data.groups.find((g) => !g.url))?.id;
    mutateData((d) => {
      if (!targetId) {
        targetId = uid();
        d.groups.unshift({ id: targetId, name: t("My Servers"), profiles: [] });
      }
      d.groups.find((g) => g.id === targetId)!.profiles.push(...r.profiles);
    }, runningGroup() === targetId);
    setSettings({ selectedGroup: targetId! });
    if (!groupOfProfile(settings.selectedProfile)) setSettings({ selectedProfile: r.profiles[0].id });
  }
  return { added: r.profiles.length, skipped: r.skipped.length, subscriptions: subs.length };
}

/** importText plus the messages around it. Returns false when there was nothing usable. */
export function importAndReport(text: string): boolean {
  const r = importText(text);
  const skipped = r.skipped ? `${r.skipped} ${t("skipped")}` : undefined;
  if (r.added) toast("success", `${t("Imported")} ${r.added} ${r.added === 1 ? t("server") : t("servers")}`, skipped);
  else if (r.subscriptions) toast("info", t("Adding subscription…"));
  else toast("error", t("Nothing to import"), r.skipped ? `${r.skipped} ${t("entries were not recognized or are unsupported")}` : t("The clipboard does not contain a supported link."));
  return r.added + r.subscriptions > 0;
}

export async function importFromClipboard() {
  const text = await clipboardRead().catch(() => "");
  if (!text.trim()) return void toast("warn", t("Clipboard is empty"));
  if (importAndReport(text)) setPage("profiles");
}

const inRunningGroup = (id: string) => !!groupById(runningGroup())?.profiles.some((p) => p.id === id || p.chain?.includes(id));

export function deleteProfiles(ids: string[]) {
  const set = new Set(ids);
  const removed = data.groups.flatMap((g) => g.profiles.map((p, index) => ({ gid: g.id, index, profile: unwrap(p) })).filter((x) => set.has(x.profile.id)));
  if (!removed.length) return;
  const affects = ids.some(inRunningGroup);
  const selected = settings.selectedProfile;
  const owner = groupOfProfile(selected);
  mutateData((d) => {
    for (const g of d.groups) if (g.profiles.some((p) => set.has(p.id))) g.profiles = g.profiles.filter((p) => !set.has(p.id));
  }, affects);
  if (set.has(selected)) setSettings({ selectedProfile: groupById(owner?.id ?? "")?.profiles[0]?.id ?? "" });
  toast("success", removed.length === 1 ? `${t("Removed")} “${removed[0].profile.name}”` : `${t("Removed")} ${removed.length} ${t("servers")}`, undefined, {
    label: t("Undo"),
    run: () => {
      mutateData((d) => {
        for (const x of removed) d.groups.find((g) => g.id === x.gid)?.profiles.splice(x.index, 0, x.profile);
      }, affects);
      if (set.has(selected) && findProfile(selected)) setSettings({ selectedProfile: selected });
    },
  }, 8000);
}

export function upsertProfile(gid: string, p: Profile) {
  mutateData((d) => {
    const g = d.groups.find((x) => x.id === gid);
    if (!g) return;
    const i = g.profiles.findIndex((x) => x.id === p.id);
    if (i >= 0) g.profiles[i] = p;
    else g.profiles.push(p);
  }, runningGroup() === gid || inRunningGroup(p.id));
}

export function deleteGroup(gid: string) {
  mutateData((d) => {
    d.groups = d.groups.filter((g) => g.id !== gid);
    if (d.groups.length === 0) d.groups.push({ id: uid(), name: t("My Servers"), profiles: [] });
  }, runningGroup() === gid);
  if (settings.selectedGroup === gid) setSettings({ selectedGroup: data.groups[0].id });
  if (!groupOfProfile(settings.selectedProfile)) setSettings({ selectedProfile: activeGroup()?.profiles[0]?.id ?? "" });
}

export function sortGroup(gid: string, by: "latency" | "name") {
  mutateData((d) => {
    const g = d.groups.find((x) => x.id === gid);
    if (!g) return;
    const lat = (p: Profile) => (p.latency === undefined ? 1e9 : p.latency < 0 ? 1e10 : p.latency);
    g.profiles.sort((a, b) => (by === "latency" ? lat(a) - lat(b) : a.name.localeCompare(b.name, undefined, { numeric: true })));
  }, false);
}

/** Turning Auto off while it is selected: stay on the server it was using. */
export async function setAutoSelect(on: boolean) {
  const id = settings.selectedProfile;
  setSettings({ autoSelect: on }, true);
  if (on || !isAuto(id)) return;
  const next = findProfile(autoNow()) ?? groupOfProfile(id)?.profiles.find((p) => !brokenReason(p));
  if (next) await selectProfile(next.id);
  else setSettings({ selectedProfile: "" });
}

export { autoId };

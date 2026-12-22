// Global reactive state + persistence.
import { createSignal, batch } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { AUTO } from "./config";
import type { Connection, CoreStatus, Group, LogLine, Persisted, Profile, Routing, Settings } from "./types";
import { APP_VERSION, DEFAULT_ROUTING, DEFAULT_SETTINGS } from "./presets";
import { native } from "./native";
import { debounce, uid } from "./util";

export const [settings, setSettingsRaw] = createStore<Settings>({ ...DEFAULT_SETTINGS });
export const [data, setDataRaw] = createStore<Persisted>({ groups: [], routing: structuredClone(DEFAULT_ROUTING) });

// ── runtime ──
export const [status, setStatus] = createSignal<CoreStatus>("idle");
export const [startedAt, setStartedAt] = createSignal(0);
export const [speed, setSpeed] = createSignal({ up: 0, down: 0 });
export const [totals, setTotals] = createSignal({ up: 0, down: 0 });
export const [memory, setMemory] = createSignal(0);
/** Kept as a keyed store so table rows survive the once-a-second refresh. */
const [conns, setConns] = createStore<{ list: Connection[] }>({ list: [] });
export const connections = () => conns.list;
export const setConnections = (list: Connection[]) => setConns("list", reconcile(list, { key: "id" }));
export const [coreVersion, setCoreVersion] = createSignal("");
export const [exitInfo, setExitInfo] = createSignal<{ ip: string; cc?: string; country?: string; org?: string; city?: string } | null>(null);
export const [exitLoading, setExitLoading] = createSignal(false);
export const [testing, setTesting] = createSignal<ReadonlySet<string>>(new Set());
export const [updatingGroups, setUpdatingGroups] = createSignal<ReadonlySet<string>>(new Set());
export const [configVersion, setConfigVersion] = createSignal(0);
export const [runningVersion, setRunningVersion] = createSignal(-1);
export const [runningGroup, setRunningGroup] = createSignal("");
export const [runningTun, setRunningTun] = createSignal(false);
/** Inbound of the running core; settings may have changed since it started. */
export const [runningInbound, setRunningInbound] = createSignal<{ port: number; user: string; pass: string } | null>(null);
/** Server the Auto option is currently using. */
export const [autoNow, setAutoNow] = createSignal("");
/** Profiles sing-box refuses to load: id → reason, valid while the outbound is unchanged. */
export const [broken, setBroken] = createSignal<ReadonlyMap<string, { key: string; reason: string }>>(new Map());
export const [lastError, setLastError] = createSignal("");
export const [platform, setPlatform] = createSignal<string>("linux");
export const [dataDir, setDataDir] = createSignal("");

export const HISTORY = 90;
export const [history, setHistory] = createSignal<{ up: number[]; down: number[] }>({
  up: new Array(HISTORY).fill(0),
  down: new Array(HISTORY).fill(0),
});

export const bumpConfig = () => setConfigVersion((v) => v + 1);
export const pendingRestart = () => status() === "running" && runningVersion() !== configVersion();

// ── logs ──
const MAX_LOGS = 3000;
let logSeq = 0;
export const [logs, setLogs] = createSignal<LogLine[]>([]);
let logBuf: LogLine[] = [];
let logTimer: ReturnType<typeof setTimeout> | undefined;

const LEVEL_RE = /^(?:[+-]\d{4}\s+)?(?:\d{4}-\d{2}-\d{2}\s+)?(\d{2}:\d{2}:\d{2})?\s*(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|PANIC)(?:\[\d+\])?\s*(.*)$/;

export function pushLog(line: string, fallback: LogLine["level"] = "info") {
  const m = line.match(LEVEL_RE);
  const now = new Date();
  const time = m?.[1] ?? now.toTimeString().slice(0, 8);
  let level = (m?.[2]?.toLowerCase() ?? fallback) as LogLine["level"];
  if ((level as string) === "warning") level = "warn";
  logBuf.push({ id: ++logSeq, time, level, text: m ? m[3] : line });
  if (!logTimer) {
    logTimer = setTimeout(() => {
      logTimer = undefined;
      const add = logBuf;
      logBuf = [];
      setLogs((prev) => {
        const next = prev.concat(add);
        return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
      });
    }, 120);
  }
}
export const clearLogs = () => setLogs([]);
/** Remember a point in the log; `logsSince(mark)` returns what came after it. */
export const logMark = () => logSeq;
export const logsSince = (mark: number) => [...logs(), ...logBuf].filter((l) => l.id > mark);

// ── persistence ──
let loaded = false;
const writes = new Set<Promise<unknown>>();
function write(name: string, value: unknown) {
  const p = native.storeWrite(name, JSON.stringify(value)).catch((e) => pushLog(`could not save ${name}: ${e?.message ?? e}`, "error"));
  writes.add(p);
  p.finally(() => writes.delete(p));
}
const saveSettings = debounce(() => write("settings", settings), 300);
const saveData = debounce(() => write("data", data), 500);

/** Write pending changes now. Await it before anything that ends the process. */
export async function flushSaves() {
  saveSettings.flush();
  saveData.flush();
  await Promise.all(writes);
}

export function setSettings(patch: Partial<Settings>, affectsConfig = false) {
  setSettingsRaw(patch);
  if (affectsConfig) bumpConfig();
  if (loaded) saveSettings();
}

/** Bumped on every change of `data`, unlike configVersion which tracks the running config. */
const [dataVersion, setDataVersion] = createSignal(0);

export function mutateData(fn: (d: Persisted) => void, affectsConfig = true) {
  batch(() => {
    setDataRaw(produce(fn));
    setDataVersion((v) => v + 1);
  });
  if (affectsConfig) bumpConfig();
  if (loaded) saveData();
}

export function setRouting(patch: Partial<Routing>) {
  mutateData((d) => Object.assign(d.routing, patch));
}

/** Returns the names of files that had to be restored from their backup. */
export async function loadState(): Promise<string[]> {
  const recovered: string[] = [];
  const load = async (name: string) => {
    const r = await native.storeRead(name);
    if (r?.recovered) recovered.push(name);
    return r?.data ? JSON.parse(r.data) : null;
  };
  try {
    const s = await load("settings");
    if (s) {
      const merged = { ...DEFAULT_SETTINGS, ...s };
      // Our own default User-Agent follows the app version instead of the one first saved.
      if (/^Tachyon\/[\d.]+$/.test(merged.subUA)) merged.subUA = `Tachyon/${APP_VERSION}`;
      setSettingsRaw(reconcile(merged));
    }
  } catch {}
  try {
    const parsed: Persisted | null = await load("data");
    if (parsed) {
      parsed.groups ??= [];
      parsed.routing = { ...structuredClone(DEFAULT_ROUTING), ...parsed.routing, dns: { ...DEFAULT_ROUTING.dns, ...parsed.routing?.dns } };
      setDataRaw(reconcile(parsed));
    }
  } catch {}
  batch(() => {
    if (data.groups.length === 0) setDataRaw("groups", [{ id: uid(), name: "My Servers", profiles: [] }]);
    if (!data.groups.some((g) => g.id === settings.selectedGroup)) setSettingsRaw("selectedGroup", data.groups[0].id);
    setDataVersion((v) => v + 1);
  });
  loaded = true;
  return recovered;
}

// ── selectors ──
export const groupById = (id: string): Group | undefined => data.groups.find((g) => g.id === id);
export const activeGroup = (): Group | undefined => groupById(settings.selectedGroup) ?? data.groups[0];

const profileIndex = new Map<string, Profile>();
let indexVersion = -1;
export function findProfile(id: string): Profile | undefined {
  // rebuild lazily: profile lookups happen in bursts (config build / tests)
  const v = dataVersion();
  if (v !== indexVersion) {
    profileIndex.clear();
    for (const g of data.groups) for (const p of g.profiles) profileIndex.set(p.id, p);
    indexVersion = v;
  }
  return profileIndex.get(id);
}

// "Auto" of a group is selected as `auto:<group id>`.
export const autoId = (gid: string) => `${AUTO}:${gid}`;
export const isAuto = (id: string) => id.startsWith(`${AUTO}:`);
/** Auto needs at least two servers to choose from. */
export const autoAvailable = (g: Group | undefined) => !!g && settings.autoSelect && g.profiles.length > 1;

export function groupOfProfile(id: string): Group | undefined {
  if (isAuto(id)) return groupById(id.slice(AUTO.length + 1));
  return data.groups.find((g) => g.profiles.some((p) => p.id === id));
}

export function selectedProfile(): Profile | undefined {
  const id = settings.selectedProfile;
  if (isAuto(id)) return autoAvailable(groupOfProfile(id)) ? { id, name: "", outbound: { type: AUTO } } : undefined;
  return findProfile(id);
}

/** Everything that decides whether sing-box accepts a profile, including the hops of a chain. */
export const outboundKey = (p: Profile) => JSON.stringify([p.outbound, p.chain?.map((id) => findProfile(id)?.outbound)]);
export function brokenReason(p: Profile): string | undefined {
  const b = broken().get(p.id);
  return b && b.key === outboundKey(p) ? b.reason : undefined;
}

export function setLatency(results: Map<string, number>) {
  const now = Date.now();
  setDataRaw(
    produce((d) => {
      for (const g of d.groups)
        for (const p of g.profiles) {
          const v = results.get(p.id);
          if (v !== undefined) {
            p.latency = v;
            p.testedAt = now;
          }
        }
    }),
  );
  if (loaded) saveData();
}

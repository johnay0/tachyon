// Global reactive state + persistence.
import { createSignal, batch } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import type { Connection, CoreStatus, Group, LogLine, Persisted, Profile, Routing, Settings } from "./types";
import { DEFAULT_ROUTING, DEFAULT_SETTINGS } from "./presets";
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
export const [connections, setConnections] = createSignal<Connection[]>([]);
export const [coreVersion, setCoreVersion] = createSignal("");
export const [exitInfo, setExitInfo] = createSignal<{ ip: string; cc?: string; country?: string; org?: string; city?: string } | null>(null);
export const [exitLoading, setExitLoading] = createSignal(false);
export const [testing, setTesting] = createSignal<ReadonlySet<string>>(new Set());
export const [updatingGroups, setUpdatingGroups] = createSignal<ReadonlySet<string>>(new Set());
export const [configVersion, setConfigVersion] = createSignal(0);
export const [runningVersion, setRunningVersion] = createSignal(-1);
export const [runningGroup, setRunningGroup] = createSignal("");
export const [runningTun, setRunningTun] = createSignal(false);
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

// ── persistence ──
let loaded = false;
const saveSettings = debounce(() => native.storeWrite("settings", JSON.stringify(settings)).catch(() => {}), 300);
const saveData = debounce(() => native.storeWrite("data", JSON.stringify(data)).catch(() => {}), 500);

export function flushSaves() {
  saveSettings.flush();
  saveData.flush();
}

export function setSettings(patch: Partial<Settings>, affectsConfig = false) {
  setSettingsRaw(patch);
  if (affectsConfig) bumpConfig();
  if (loaded) saveSettings();
}

export function mutateData(fn: (d: Persisted) => void, affectsConfig = true) {
  setDataRaw(produce(fn));
  if (affectsConfig) bumpConfig();
  if (loaded) saveData();
}

export function setRouting(patch: Partial<Routing>) {
  mutateData((d) => Object.assign(d.routing, patch));
}

export async function loadState() {
  try {
    const s = await native.storeRead("settings");
    if (s) setSettingsRaw(reconcile({ ...DEFAULT_SETTINGS, ...JSON.parse(s) }));
  } catch {}
  try {
    const d = await native.storeRead("data");
    if (d) {
      const parsed = JSON.parse(d) as Persisted;
      parsed.routing = { ...structuredClone(DEFAULT_ROUTING), ...parsed.routing, dns: { ...DEFAULT_ROUTING.dns, ...parsed.routing?.dns } };
      setDataRaw(reconcile(parsed));
    }
  } catch {}
  batch(() => {
    if (data.groups.length === 0) setDataRaw("groups", [{ id: uid(), name: "My Servers", profiles: [] }]);
    if (!data.groups.some((g) => g.id === settings.selectedGroup)) setSettingsRaw("selectedGroup", data.groups[0].id);
  });
  loaded = true;
}

// ── selectors ──
export const groupById = (id: string): Group | undefined => data.groups.find((g) => g.id === id);
export const activeGroup = (): Group | undefined => groupById(settings.selectedGroup) ?? data.groups[0];

const profileIndex = new Map<string, Profile>();
let indexVersion = -1;
export function findProfile(id: string): Profile | undefined {
  // rebuild lazily: profile lookups happen in bursts (config build / tests)
  const v = configVersion();
  if (v !== indexVersion || !profileIndex.has(id)) {
    profileIndex.clear();
    for (const g of data.groups) for (const p of g.profiles) profileIndex.set(p.id, p);
    indexVersion = v;
  }
  return profileIndex.get(id);
}

export function groupOfProfile(id: string): Group | undefined {
  return data.groups.find((g) => g.profiles.some((p) => p.id === id));
}

export function selectedProfile(): Profile | undefined {
  return findProfile(settings.selectedProfile);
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

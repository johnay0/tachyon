// In-app updates via GitHub Releases (signed with the Tauri updater key).
import { createSignal } from "solid-js";
import type { Update } from "@tauri-apps/plugin-updater";
import { isTauri } from "./native";
import { confirmDialog, toast } from "./ui";
import { t } from "./i18n";
import { connect, disconnect, proxyUrl } from "./engine";
import { flushSaves, setSettings, status } from "./store";

/** Version waiting to be installed, shown in the title bar. */
export const [updateReady, setUpdateReady] = createSignal("");
/** Download progress in percent while an update is being fetched. */
export const [updateProgress, setUpdateProgress] = createSignal<number | null>(null);
let pending: Update | null = null;

export function startUpdateChecks() {
  setTimeout(() => checkForUpdate(true), 15_000);
  setInterval(() => checkForUpdate(true), 12 * 3600_000);
}

async function find(): Promise<Update | null> {
  const { check } = await import("@tauri-apps/plugin-updater");
  // GitHub is blocked on many of the networks this app is used on: prefer our own proxy.
  if (status() === "running") {
    try {
      return await check({ timeout: 20000, proxy: proxyUrl() });
    } catch {}
  }
  return check({ timeout: 20000 });
}

export async function checkForUpdate(silent: boolean) {
  if (!isTauri || updateProgress() !== null) return;
  try {
    pending = await find();
    setUpdateReady(pending?.version ?? "");
    if (silent) return;
    if (pending) await installUpdate();
    else toast("success", t("You're up to date"));
  } catch (e: any) {
    if (!silent) toast("error", t("Update check failed"), String(e?.message ?? e));
  }
}

export async function installUpdate() {
  if (!pending || updateProgress() !== null) return;
  const ok = await confirmDialog({
    title: `${t("Update to")} ${pending.version}`,
    body: (pending.body || t("A new version is available.")).slice(0, 900),
    confirm: t("Install & restart"),
  });
  if (!ok) return;
  let wasRunning = false;
  try {
    let size = 0;
    let got = 0;
    setUpdateProgress(0);
    // An update remembers the route it was found through, which may be gone by now.
    const update = (await find()) ?? pending;
    await update.download((e) => {
      if (e.event === "Started") size = e.data.contentLength ?? 0;
      else if (e.event === "Progress" && size) setUpdateProgress(Math.min(100, Math.round(((got += e.data.chunkLength) / size) * 100)));
    });
    // Installing ends this process on Windows without further notice, so the core must be
    // stopped, the system proxy restored and everything saved before that.
    wasRunning = status() === "running";
    setSettings({ resume: wasRunning });
    await disconnect();
    await flushSaves();
    await update.install();
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch (e: any) {
    toast("error", t("Update failed"), String(e?.message ?? e));
    setSettings({ resume: false });
    if (wasRunning) await connect();
  } finally {
    setUpdateProgress(null);
  }
}

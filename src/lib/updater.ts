// In-app updates via GitHub Releases (signed with the Tauri updater key).
import { isTauri } from "./native";
import { confirmDialog, toast } from "./ui";
import { t } from "./i18n";
import { disconnect } from "./engine";
import { flushSaves, status } from "./store";

export async function checkForUpdate(silent: boolean) {
  if (!isTauri) return;
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check({ timeout: 20000 });
    if (!update) {
      if (!silent) toast("success", t("You're up to date"));
      return;
    }
    const install = async () => {
      const ok = await confirmDialog({
        title: `${t("Update to")} ${update.version}`,
        body: (update.body || t("A new version is available.")).slice(0, 900),
        confirm: t("Install & restart"),
      });
      if (!ok) return;
      toast("info", t("Downloading update…"));
      await update.downloadAndInstall();
      if (status() === "running") await disconnect(false);
      flushSaves();
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    };
    if (silent) toast("info", `${t("Tachyon")} ${update.version} ${t("is available")}`, undefined, { label: t("Update"), run: install }, 15000);
    else await install();
  } catch (e: any) {
    if (!silent) toast("error", t("Update check failed"), String(e?.message ?? e));
  }
}

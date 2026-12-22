import { createSignal, Show } from "solid-js";
import { Modal } from "./ui";
import { Icon } from "./Icon";
import { tunDialog, setTunDialog } from "../lib/ui";
import { connect, grantTun } from "../lib/engine";
import { platform, setSettings } from "../lib/store";
import { t } from "../lib/i18n";

export function TunDialog() {
  const [busy, setBusy] = createSignal(false);
  const explain = () =>
    platform() === "windows"
      ? t("TUN mode creates a virtual network adapter, which on Windows requires running Tachyon as administrator. Tachyon will restart elevated.")
      : platform() === "macos"
        ? t("TUN mode needs root to create a virtual interface. You will be asked for your password once; Tachyon then marks its private copy of sing-box as setuid-root.")
        : t("TUN mode needs network capabilities. You will be asked for your password once; Tachyon then grants CAP_NET_ADMIN to its private copy of sing-box with setcap.");
  const go = async () => {
    setBusy(true);
    const ok = await grantTun();
    setBusy(false);
    if (ok) setTunDialog("");
  };
  const close = () => setTunDialog("");
  const withoutTun = () => {
    close();
    setSettings({ tun: false }, true);
    connect();
  };
  return (
    <Show when={tunDialog()}>
      <Modal
        title={t("Enable TUN mode")}
        size="narrow"
        onClose={close}
        icon={
          <div class="flag" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
            <Icon name="shield" size={18} />
          </div>
        }
        footer={
          <>
            <Show when={tunDialog() === "connect"} fallback={<button class="btn" onClick={close}>{t("Not now")}</button>}>
              <button class="btn" onClick={withoutTun} disabled={busy()}>
                {t("Connect without TUN")}
              </button>
            </Show>
            <button class="btn primary" onClick={go} disabled={busy()}>
              <Show when={busy()} fallback={<Icon name="key" size={15} />}>
                <Icon name="refresh" size={15} class="spin" />
              </Show>
              {platform() === "windows" ? t("Restart as administrator") : t("Grant access")}
            </button>
          </>
        }
      >
        <p class="muted" style={{ margin: 0 }}>
          {t("TUN mode captures all traffic from every app, including those that ignore the system proxy.")}
        </p>
        <p class="faint" style={{ margin: 0, "font-size": "12.5px" }}>
          {explain()}
        </p>
      </Modal>
    </Show>
  );
}

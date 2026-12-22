import { createSignal, For, Show } from "solid-js";
import { renderSVG } from "uqr";
import { Modal } from "./ui";
import { Icon } from "./Icon";
import type { Group, Profile } from "../lib/types";
import { t } from "../lib/i18n";
import { toLink } from "../lib/links";
import { clipboardRead, clipboardWrite, native, pickFile } from "../lib/native";
import { addSubscription, importAndReport, updateSubscription } from "../lib/engine";
import { mutateData, setSettings, settings } from "../lib/store";
import { toast } from "../lib/ui";
import { DEFAULT_SUB_INTERVAL, UA_PRESETS } from "../lib/presets";
import { uid } from "../lib/util";

export function ShareDialog(props: { profile: Profile; onClose: () => void }) {
  const link = toLink(props.profile);
  const json = JSON.stringify({ tag: props.profile.name, ...props.profile.outbound }, null, 2);
  const [mode, setMode] = createSignal<"link" | "json">(link ? "link" : "json");
  const payload = () => (mode() === "link" ? link! : json);
  const svg = () => {
    try {
      return payload().length < 2300 ? renderSVG(payload(), { border: 1, ecc: "L" }) : "";
    } catch {
      return "";
    }
  };
  return (
    <Modal
      title={props.profile.name}
      size="narrow"
      onClose={props.onClose}
      footer={
        <>
          <Show when={link}>
            <button class="btn ghost" onClick={() => setMode(mode() === "link" ? "json" : "link")}>
              <Icon name={mode() === "link" ? "file" : "link"} size={15} />
              {mode() === "link" ? t("Show JSON") : t("Show link")}
            </button>
          </Show>
          <div class="grow" />
          <button
            class="btn primary"
            onClick={async () => {
              await clipboardWrite(payload());
              toast("success", t("Copied to clipboard"));
            }}
          >
            <Icon name="copy" size={15} />
            {t("Copy")}
          </button>
        </>
      }
    >
      <Show when={svg()} fallback={<div class="banner info">{t("Too long for a QR code — copy it instead.")}</div>}>
        <div class="qr" innerHTML={svg()} />
      </Show>
      <div class="linkbox selectable" style={{ "white-space": mode() === "json" ? "pre" : "normal" }}>
        {payload()}
      </div>
    </Modal>
  );
}

export function ImportDialog(props: { onClose: () => void }) {
  const [text, setText] = createSignal("");
  const run = () => importAndReport(text()) && props.onClose();
  return (
    <Modal
      title={t("Import")}
      onClose={props.onClose}
      footer={
        <>
          <button
            class="btn ghost"
            onClick={async () => {
              const path = await pickFile();
              if (!path) return;
              try {
                setText(await native.readTextFile(path));
              } catch (e) {
                toast("error", t("Could not read file"), String(e));
              }
            }}
          >
            <Icon name="folder" size={15} />
            {t("From file…")}
          </button>
          <button class="btn ghost" onClick={async () => setText(await clipboardRead())}>
            <Icon name="clipboard" size={15} />
            {t("Paste")}
          </button>
          <div class="grow" />
          <button class="btn" onClick={props.onClose}>
            {t("Cancel")}
          </button>
          <button class="btn primary" onClick={run} disabled={!text().trim()}>
            <Icon name="download" size={15} />
            {t("Import")}
          </button>
        </>
      }
    >
      <div class="hint">{t("Share links (vless://, vmess://, trojan://, ss://, hy2://, tuic://, …), base64 subscriptions, Clash YAML, or sing-box JSON. A single https:// URL is added as a subscription.")}</div>
      <textarea class="textarea" style={{ "min-height": "220px" }} spellcheck={false} placeholder="vless://…" value={text()} onInput={(e) => setText(e.currentTarget.value)} autofocus />
    </Modal>
  );
}

/** Select value for "no fixed interval". */
const AUTO_INTERVAL = -1;
const INTERVALS = [
  { v: 0, l: "Off" },
  { v: 60, l: "Every hour" },
  { v: 180, l: "Every 3 hours" },
  { v: 360, l: "Every 6 hours" },
  { v: 720, l: "Every 12 hours" },
  { v: 1440, l: "Every day" },
];

export function GroupDialog(props: { group?: Group; subscription?: boolean; onClose: () => void }) {
  const isSub = () => props.subscription || !!props.group?.url;
  const [name, setName] = createSignal(props.group?.name ?? "");
  const [url, setUrl] = createSignal(props.group?.url ?? "");
  const [ua, setUa] = createSignal(props.group?.ua ?? "");
  const [interval, setIntervalV] = createSignal(props.group?.interval ?? AUTO_INTERVAL);
  const [busy, setBusy] = createSignal(false);
  const chosenInterval = () => (interval() === AUTO_INTERVAL ? undefined : interval());
  const hours = () => String(Math.round(((props.group?.providerInterval ?? DEFAULT_SUB_INTERVAL) / 60) * 10) / 10);
  // keep showing an interval that is not one of ours
  const intervals = () => (interval() === AUTO_INTERVAL || INTERVALS.some((i) => i.v === interval()) ? INTERVALS : [...INTERVALS, { v: interval(), l: `${Math.round(interval() / 6) / 10} h` }]);

  const save = async () => {
    if (busy()) return;
    if (isSub() && !/^https?:\/\//i.test(url().trim())) return toast("warn", t("Enter a valid http(s) URL"));
    if (!props.group) {
      if (isSub()) {
        setBusy(true);
        await addSubscription(url().trim(), { name: name().trim(), ua: ua().trim(), interval: chosenInterval() });
        setBusy(false);
      } else {
        const id = uid();
        mutateData((d) => d.groups.push({ id, name: name().trim() || t("New group"), profiles: [] }), false);
        setSettings({ selectedGroup: id });
      }
      props.onClose();
      return;
    }
    const urlChanged = isSub() && url().trim() !== props.group.url;
    mutateData((d) => {
      const g = d.groups.find((x) => x.id === props.group!.id);
      if (!g) return;
      if (name().trim() && name().trim() !== g.name) {
        g.name = name().trim();
        g.autoName = undefined;
      }
      if (isSub()) {
        g.url = url().trim();
        g.ua = ua().trim() || undefined;
        g.interval = chosenInterval();
      }
    }, false);
    if (urlChanged) updateSubscription(props.group.id);
    props.onClose();
  };

  return (
    <Modal
      title={props.group ? t(isSub() ? "Edit subscription" : "Edit group") : t(isSub() ? "Add subscription" : "New group")}
      onClose={props.onClose}
      onSubmit={save}
      size="narrow"
      footer={
        <>
          <button class="btn" onClick={props.onClose}>
            {t("Cancel")}
          </button>
          <button class="btn primary" onClick={save} disabled={busy()}>
            <Show when={busy()} fallback={<Icon name="check" size={15} />}>
              <Icon name="refresh" size={15} class="spin" />
            </Show>
            {props.group ? t("Save") : isSub() ? t("Add & update") : t("Create")}
          </button>
        </>
      }
    >
      <Show when={isSub()}>
        <div class="field">
          <label>{t("Subscription URL")}</label>
          <input class="input mono" value={url()} placeholder="https://…" onInput={(e) => setUrl(e.currentTarget.value)} autofocus spellcheck={false} />
        </div>
      </Show>
      <div class="field">
        <label>{t("Name")}</label>
        <input class="input" value={name()} placeholder={isSub() ? t("Taken from the provider if empty") : t("My servers")} onInput={(e) => setName(e.currentTarget.value)} autofocus={!isSub()} />
      </div>
      <Show when={isSub()}>
        <div class="grid2">
          <div class="field">
            <label>{t("Auto update")}</label>
            <select class="select" value={interval()} onChange={(e) => setIntervalV(parseInt(e.currentTarget.value, 10))}>
              <option value={AUTO_INTERVAL}>{t("Automatic ({n} h)").replace("{n}", hours())}</option>
              <For each={intervals()}>{(i) => <option value={i.v}>{t(i.l)}</option>}</For>
            </select>
          </div>
          <div class="field">
            <label>{t("User-Agent")}</label>
            <input class="input" list="ua-presets" value={ua()} placeholder={settings.subUA} onInput={(e) => setUa(e.currentTarget.value)} />
            <datalist id="ua-presets">
              <For each={UA_PRESETS}>{(u) => <option value={u} />}</For>
            </datalist>
          </div>
        </div>
      </Show>
    </Modal>
  );
}

import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { Icon } from "../components/Icon";
import { clearLogs, logs, setSettings, settings } from "../lib/store";
import { t } from "../lib/i18n";
import { clipboardWrite } from "../lib/native";
import { toast } from "../lib/ui";
import type { LogLine } from "../lib/types";

const ORDER: Record<string, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5, panic: 6 };

export default function Logs() {
  const [query, setQuery] = createSignal("");
  const [min, setMin] = createSignal<LogLine["level"]>("trace");
  const [follow, setFollow] = createSignal(true);
  let box: HTMLDivElement | undefined;

  const rows = createMemo(() => {
    const q = query().trim().toLowerCase();
    const m = ORDER[min()];
    const all = logs();
    const out: LogLine[] = [];
    for (const l of all) if (ORDER[l.level] >= m && (!q || l.text.toLowerCase().includes(q))) out.push(l);
    return out.length > 1500 ? out.slice(out.length - 1500) : out;
  });

  createEffect(
    on(rows, () => {
      if (follow() && box) requestAnimationFrame(() => (box!.scrollTop = box!.scrollHeight));
    }),
  );

  return (
    <div class="content fill fade-in">
      <div class="page-head">
        <div class="grow">
          <h1 class="page-title">{t("Logs")}</h1>
          <div class="page-sub">{t("Live output from sing-box")}</div>
        </div>
        <div class="search" style={{ width: "240px" }}>
          <Icon name="search" size={15} />
          <input class="input" placeholder={t("Filter")} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
        <select class="select" style={{ width: "120px" }} value={min()} onChange={(e) => setMin(e.currentTarget.value as any)} title={t("Show from level")}>
          <For each={["trace", "debug", "info", "warn", "error"]}>{(l) => <option value={l}>{l.toUpperCase()}</option>}</For>
        </select>
        <button class="btn icon" classList={{ primary: follow() }} onClick={() => setFollow(!follow())} title={t("Auto-scroll")}>
          <Icon name="arrowDown" size={16} />
        </button>
        <button
          class="btn icon"
          title={t("Copy")}
          onClick={async () => {
            await clipboardWrite(rows().map((l) => `${l.time} ${l.level.toUpperCase()} ${l.text}`).join("\n"));
            toast("success", t("Logs copied"));
          }}
        >
          <Icon name="copy" size={16} />
        </button>
        <button class="btn icon" title={t("Clear")} onClick={clearLogs}>
          <Icon name="trash" size={16} />
        </button>
      </div>
      <div class="row" style={{ "margin-bottom": "10px" }}>
        <span class="faint" style={{ "font-size": "12px" }}>
          {t("Core log level")}
        </span>
        <select class="select" style={{ width: "110px", height: "28px" }} value={settings.logLevel} onChange={(e) => setSettings({ logLevel: e.currentTarget.value as any }, true)}>
          <For each={["trace", "debug", "info", "warn", "error"]}>{(l) => <option value={l}>{l}</option>}</For>
        </select>
        <span class="faint" style={{ "font-size": "12px" }}>
          {t("(applies on next connect)")}
        </span>
      </div>
      <div class="logs" ref={box} onScroll={(e) => {
        const el = e.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        if (atBottom !== follow()) setFollow(atBottom);
      }}>
        <Show when={rows().length} fallback={<div class="empty"><p>{t("Nothing logged yet.")}</p></div>}>
          <For each={rows()}>
            {(l) => (
              <div class="log">
                <span class="lt">{l.time}</span>
                <span class={`ll ${l.level}`}>{l.level}</span>
                <span>{l.text}</span>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}

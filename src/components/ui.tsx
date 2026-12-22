import { createSignal, For, onCleanup, onMount, Show, type JSX, createEffect, on } from "solid-js";
import { Portal } from "solid-js/web";
import { Icon } from "./Icon";
import { dialog, dismiss, toasts } from "../lib/ui";
import { t } from "../lib/i18n";

export function Switch(props: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
      class="switch"
      classList={{ on: props.on }}
      disabled={props.disabled}
      onClick={(e) => {
        e.stopPropagation();
        props.onChange(!props.on);
      }}
    />
  );
}

export function Seg<T extends string>(props: { value: T; options: { value: T; label: JSX.Element; icon?: string }[]; onChange: (v: T) => void }) {
  return (
    <div class="seg" role="tablist">
      <For each={props.options}>
        {(o) => (
          <button type="button" classList={{ on: props.value === o.value }} onClick={() => props.onChange(o.value)}>
            <Show when={o.icon}>
              <Icon name={o.icon!} size={14} />
            </Show>
            {o.label}
          </button>
        )}
      </For>
    </div>
  );
}

const modals: symbol[] = [];
/** True while a dialog is open; global shortcuts stay out of its way. */
export const modalOpen = () => modals.length > 0;

export function Modal(props: { title: JSX.Element; onClose: () => void; onSubmit?: () => void; children: JSX.Element; footer?: JSX.Element; size?: "wide" | "narrow"; icon?: JSX.Element }) {
  const me = Symbol();
  let box: HTMLDivElement | undefined;
  const onKey = (e: KeyboardEvent) => {
    if (modals.at(-1) !== me) return; // only the topmost dialog reacts
    if (e.key === "Escape") props.onClose();
    else if (e.key === "Enter" && props.onSubmit && !e.isComposing && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      e.target.dispatchEvent(new Event("change", { bubbles: true })); // fields that save on change
      props.onSubmit();
    }
  };
  onMount(() => {
    modals.push(me);
    window.addEventListener("keydown", onKey);
    // the autofocus attribute only works on page load
    box?.querySelector<HTMLElement>("[autofocus]")?.focus();
  });
  onCleanup(() => {
    modals.splice(modals.indexOf(me), 1);
    window.removeEventListener("keydown", onKey);
  });
  return (
    <Portal>
      <div class="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
        <div class={`modal ${props.size ?? ""}`} role="dialog" aria-modal="true" ref={box}>
          <div class="modal-head">
            {props.icon}
            <h2>{props.title}</h2>
            <button class="btn ghost icon sm" onClick={props.onClose} aria-label={t("Close")}>
              <Icon name="x" size={16} />
            </button>
          </div>
          <div class="modal-body">{props.children}</div>
          <Show when={props.footer}>
            <div class="modal-foot">{props.footer}</div>
          </Show>
        </div>
      </div>
    </Portal>
  );
}

export function Toasts() {
  const icon = { success: "checkCircle", error: "xCircle", warn: "alert", info: "info" } as const;
  return (
    <div class="toasts">
      <For each={toasts()}>
        {(x) => (
          <div class={`toast ${x.kind}`} onClick={() => dismiss(x.id)}>
            <Icon name={icon[x.kind]} class="t-icon" size={18} />
            <div class="grow">
              <div class="toast-title">{x.title}</div>
              <Show when={x.body}>
                <div class="toast-body">{x.body}</div>
              </Show>
              <Show when={x.action}>
                <button
                  class="btn sm"
                  style={{ "margin-top": "8px" }}
                  onClick={(e) => {
                    e.stopPropagation();
                    x.action!.run();
                    dismiss(x.id);
                  }}
                >
                  {x.action!.label}
                </button>
              </Show>
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

export function ConfirmHost() {
  return (
    <Show when={dialog()}>
      {(d) => (
        <Modal
          title={d().title}
          size="narrow"
          onClose={() => d().resolve(false)}
          footer={
            <>
              <button class="btn" onClick={() => d().resolve(false)}>
                {d().cancel ?? t("Cancel")}
              </button>
              <button class={`btn ${d().danger ? "danger solid" : "primary"}`} onClick={() => d().resolve(true)} autofocus={!d().danger}>
                {d().confirm ?? t("OK")}
              </button>
            </>
          }
        >
          <div class="muted" style={{ "white-space": "pre-wrap" }}>
            {d().body}
          </div>
        </Modal>
      )}
    </Show>
  );
}

export interface MenuItem {
  label: string;
  icon?: string;
  danger?: boolean;
  run?: () => void;
  sep?: boolean;
}

const [menu, setMenu] = createSignal<{ x: number; y: number; items: MenuItem[] } | null>(null);

export function openMenu(e: MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  e.stopPropagation();
  const target = e.currentTarget as HTMLElement | null;
  let x = e.clientX;
  let y = e.clientY;
  if (e.type === "click" && target) {
    const r = target.getBoundingClientRect();
    x = r.right - 190;
    y = r.bottom + 4;
  }
  setMenu({ x, y, items });
}

export function MenuHost() {
  let ref: HTMLDivElement | undefined;
  const close = () => setMenu(null);
  onMount(() => {
    window.addEventListener("mousedown", (e) => {
      if (ref && !ref.contains(e.target as Node)) close();
    });
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", (e) => e.key === "Escape" && close());
  });
  const pos = () => {
    const m = menu()!;
    const h = m.items.length * 33 + 12;
    return {
      left: `${Math.max(8, Math.min(m.x, window.innerWidth - 210))}px`,
      top: `${Math.max(8, Math.min(m.y, window.innerHeight - h - 8))}px`,
    };
  };
  return (
    <Show when={menu()}>
      <Portal>
        <div class="menu" ref={ref} style={pos()}>
          <For each={menu()!.items}>
            {(it) =>
              it.sep ? (
                <div class="menu-sep" />
              ) : (
                <button
                  class="menu-item"
                  classList={{ danger: it.danger }}
                  onClick={() => {
                    close();
                    it.run?.();
                  }}
                >
                  <Show when={it.icon}>
                    <Icon name={it.icon!} size={15} />
                  </Show>
                  {it.label}
                </button>
              )
            }
          </For>
        </div>
      </Portal>
    </Show>
  );
}

/** Fixed-row-height virtual list: renders only what is on screen. Rows are keyed
 *  by position and read their item through a getter, so scrolling reuses DOM. */
export function VirtualList<T>(props: {
  items: T[];
  rowHeight: number;
  children: (item: () => T, index: number) => JSX.Element;
  class?: string;
  overscan?: number;
  scrollTo?: number;
}) {
  let el: HTMLDivElement | undefined;
  const [top, setTop] = createSignal(0);
  const [height, setHeight] = createSignal(600);
  onMount(() => {
    const ro = new ResizeObserver(() => setHeight(el!.clientHeight));
    ro.observe(el!);
    onCleanup(() => ro.disconnect());
  });
  createEffect(
    on(
      () => props.scrollTo,
      (i) => {
        if (i === undefined || i < 0 || !el) return;
        const y = i * props.rowHeight;
        if (y < el.scrollTop || y > el.scrollTop + el.clientHeight - props.rowHeight) el.scrollTop = Math.max(0, y - el.clientHeight / 2);
      },
    ),
  );
  const indices = () => {
    const o = props.overscan ?? 6;
    const n = props.items.length;
    const start = Math.max(0, Math.floor(top() / props.rowHeight) - o);
    const end = Math.min(n, Math.ceil((top() + height()) / props.rowHeight) + o);
    const out: number[] = [];
    for (let i = start; i < end; i++) out.push(i);
    return out;
  };
  return (
    <div class={props.class} ref={el} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <div class="list-inner" style={{ height: `${props.items.length * props.rowHeight}px` }}>
        <For each={indices()}>{(i) => props.children(() => props.items[i], i)}</For>
      </div>
    </div>
  );
}

export function Latency(props: { value?: number; testing?: boolean }) {
  const cls = () => {
    const v = props.value;
    if (props.testing) return "none";
    if (v === undefined) return "none";
    if (v < 0) return "fail";
    if (v < 200) return "good";
    if (v < 500) return "mid";
    return "bad";
  };
  return (
    <span class={`lat ${cls()}`}>
      <Show when={!props.testing} fallback={<Icon name="refresh" size={13} class="spin" />}>
        {props.value === undefined ? "—" : props.value < 0 ? t("timeout") : `${props.value} ms`}
      </Show>
    </span>
  );
}

export function Setting(props: { title: JSX.Element; desc?: JSX.Element; wide?: boolean; children: JSX.Element }) {
  return (
    <div class="setting" classList={{ wide: props.wide }}>
      <div class="setting-text">
        <div class="setting-title">{props.title}</div>
        <Show when={props.desc}>
          <div class="setting-desc">{props.desc}</div>
        </Show>
      </div>
      <div class="setting-ctl">{props.children}</div>
    </div>
  );
}

export function NumberInput(props: { value: number; onChange: (v: number) => void; min?: number; max?: number; class?: string }) {
  return (
    <input
      class={`input num ${props.class ?? ""}`}
      type="number"
      value={props.value}
      min={props.min}
      max={props.max}
      onChange={(e) => {
        let v = parseInt(e.currentTarget.value, 10);
        if (isNaN(v)) v = props.value;
        if (props.min !== undefined) v = Math.max(props.min, v);
        if (props.max !== undefined) v = Math.min(props.max, v);
        e.currentTarget.value = String(v);
        props.onChange(v);
      }}
    />
  );
}

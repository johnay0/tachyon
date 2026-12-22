// Transient UI state: toasts, dialogs, navigation.
import { createSignal, type JSX } from "solid-js";

export type Page = "home" | "profiles" | "routing" | "connections" | "logs" | "settings";
export const [page, setPage] = createSignal<Page>("home");

export interface Toast {
  id: number;
  kind: "info" | "success" | "error" | "warn";
  title: string;
  body?: string;
  action?: { label: string; run: () => void };
}
let toastSeq = 0;
export const [toasts, setToasts] = createSignal<Toast[]>([]);

export function toast(kind: Toast["kind"], title: string, body?: string, action?: Toast["action"], ms = kind === "error" ? 8000 : 3500) {
  const id = ++toastSeq;
  setToasts((t) => [...t.slice(-4), { id, kind, title, body, action }]);
  setTimeout(() => dismiss(id), ms);
  return id;
}
export const dismiss = (id: number) => setToasts((t) => t.filter((x) => x.id !== id));

export interface DialogSpec {
  title: string;
  body?: JSX.Element | string;
  confirm?: string;
  cancel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}
export const [dialog, setDialog] = createSignal<DialogSpec | null>(null);

export function confirmDialog(spec: Omit<DialogSpec, "resolve">): Promise<boolean> {
  return new Promise((resolve) =>
    setDialog({
      ...spec,
      resolve: (ok) => {
        setDialog(null);
        resolve(ok);
      },
    }),
  );
}

/** Why permission for TUN is being asked: flipping the switch, or a connect that needs it. */
export const [tunDialog, setTunDialog] = createSignal<"" | "enable" | "connect">("");

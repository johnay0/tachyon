// Tiny i18n: English strings are the keys; other languages map them.
import { settings } from "./store";
import { zh, ru, fa } from "./locales";

export const LANGS: { id: string; label: string; rtl?: boolean }[] = [
  { id: "en", label: "English" },
  { id: "zh", label: "简体中文" },
  { id: "ru", label: "Русский" },
  { id: "fa", label: "فارسی", rtl: true },
];

const dicts: Record<string, Record<string, string>> = { zh, ru, fa };

export function t(key: string): string {
  const lang = settings.lang;
  if (lang === "en") return key;
  return dicts[lang]?.[key] ?? key;
}

/** Every translation of a string, for recognizing names we generated in another language. */
export const allTranslations = (key: string): string[] => [key, ...Object.values(dicts).map((d) => d[key] ?? key)];

export function ago(ts: number | undefined, now = Date.now()): string {
  if (!ts) return t("never");
  const s = Math.max(0, now - ts) / 1000;
  if (s < 60) return t("just now");
  const [n, unit] = s < 3600 ? [s / 60, "{n} min ago"] : s < 86400 ? [s / 3600, "{n} h ago"] : [s / 86400, "{n} d ago"];
  return t(unit).replace("{n}", String(Math.floor(n)));
}

export const isRtl = () => LANGS.find((l) => l.id === settings.lang)?.rtl ?? false;

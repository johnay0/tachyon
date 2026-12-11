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

export const isRtl = () => LANGS.find((l) => l.id === settings.lang)?.rtl ?? false;

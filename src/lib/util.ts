export const uid = (n = 10): string => {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += chars[b % chars.length];
  return s;
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Lenient base64 decoder: standard, URL-safe, missing padding, whitespace. */
export function b64decode(input: string): string {
  const bytes = b64decodeBytes(input);
  return new TextDecoder().decode(bytes);
}

export function b64decodeBytes(input: string): Uint8Array {
  const s = input.replace(/[\s]/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const ch of s) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error("invalid base64");
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function b64encode(text: string, urlSafe = false): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64[n & 63] : "=";
  }
  if (urlSafe) out = out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return out;
}

export function looksBase64(s: string): boolean {
  const t = s.replace(/\s/g, "");
  return t.length >= 8 && /^[A-Za-z0-9+/_-]+=*$/.test(t);
}

export function tryB64(s: string): string | null {
  if (!looksBase64(s)) return null;
  try {
    const d = b64decode(s);
    // Reject binary garbage
    if (/[\u0000-\u0008\u000e-\u001f]/.test(d)) return null;
    return d;
  } catch {
    return null;
  }
}

export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function formatBytes(n: number, digits = 1): string {
  if (!isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(digits)} ${units[i]}`;
}

export const formatSpeed = (n: number): string => `${formatBytes(n)}/s`;

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

export function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T & { flush(): void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  let pending: any[] | null = null;
  const wrapped = ((...args: any[]) => {
    pending = args;
    clearTimeout(t);
    t = setTimeout(() => {
      const a = pending;
      pending = null;
      if (a) fn(...a);
    }, ms);
  }) as T & { flush(): void };
  wrapped.flush = () => {
    clearTimeout(t);
    const a = pending;
    pending = null;
    if (a) fn(...a);
  };
  return wrapped;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function pool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>, signal?: { cancelled: boolean }) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length && !signal?.cancelled) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

export function flagEmoji(cc?: string): string {
  if (!cc || cc.length !== 2) return "🌐";
  const up = cc.toUpperCase();
  return String.fromCodePoint(...[...up].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

/** Guess a country flag from a profile name ("🇯🇵 Tokyo", "HK-01", "Japan"). */
export function nameFlag(name: string): string | null {
  const m = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  return m ? m[0] : null;
}

export function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

export function isIP(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** A bare IPv4/IPv6 address, optionally with a prefix length. */
export function isCidr(s: string): boolean {
  const m = s.match(/^(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f:.]*:[0-9a-f:.]*))(?:\/(\d{1,3}))?$/i);
  if (!m) return false;
  if (Number(m[3] ?? 0) > (m[1] ? 32 : 128)) return false;
  if (m[1]) return m[1].split(".").every((n) => Number(n) <= 255 && !/^0\d/.test(n));
  try {
    return !!new URL(`http://[${m[2]}]/`);
  } catch {
    return false;
  }
}

export function splitList(s: string | undefined | null): string[] {
  if (!s) return [];
  return s
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** Remove undefined / empty-string / empty-array / empty-object members recursively. */
export function prune<T>(v: T): T {
  if (Array.isArray(v)) {
    return v.map(prune).filter((x) => x !== undefined) as any;
  }
  if (v && typeof v === "object") {
    const out: any = {};
    for (const [k, val] of Object.entries(v as any)) {
      const p = prune(val);
      if (p === undefined || p === "" || p === null) continue;
      if (Array.isArray(p) && p.length === 0) continue;
      if (p && typeof p === "object" && !Array.isArray(p) && Object.keys(p).length === 0) continue;
      out[k] = p;
    }
    return out;
  }
  return v;
}

/** Deep copy of JSON data. Unlike structuredClone it also works on SolidJS store proxies. */
export function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

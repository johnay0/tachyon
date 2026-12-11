// Minimal client for sing-box's Clash-compatible REST / WebSocket API.
import type { Connection } from "./types";

export interface Api {
  port: number;
  secret: string;
}

export class ClashApi {
  constructor(public api: Api) {}

  get base() {
    return `http://127.0.0.1:${this.api.port}`;
  }

  async req<T = any>(method: string, path: string, body?: any, timeout = 8000): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: { Authorization: `Bearer ${this.api.secret}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    return data as T;
  }

  version = () => this.req<{ version: string }>("GET", "/version", undefined, 1500);
  select = (group: string, name: string) => this.req("PUT", `/proxies/${encodeURIComponent(group)}`, { name });
  proxies = () => this.req<{ proxies: Record<string, { now?: string; all?: string[]; history?: { delay: number }[] }> }>("GET", "/proxies");
  setMode = (mode: string) => this.req("PATCH", "/configs", { mode });
  closeAll = () => this.req("DELETE", "/connections");
  close = (id: string) => this.req("DELETE", `/connections/${id}`);
  flushDns = () => this.req("POST", "/cache/dns/flush").catch(() => {});

  async delay(name: string, url: string, timeout: number): Promise<number> {
    try {
      const r = await this.req<{ delay: number }>(
        "GET",
        `/proxies/${encodeURIComponent(name)}/delay?url=${encodeURIComponent(url)}&timeout=${timeout}`,
        undefined,
        timeout + 3000,
      );
      return r.delay > 0 ? r.delay : -1;
    } catch {
      return -1;
    }
  }

  async waitReady(ms: number, alive: () => boolean): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (!alive()) return false;
      try {
        await this.version();
        return true;
      } catch {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    return false;
  }

  /** Auto-reconnecting websocket stream. Returns a closer. */
  stream<T>(path: string, onData: (d: T) => void): () => void {
    let ws: WebSocket | null = null;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sep = path.includes("?") ? "&" : "?";
    const open = () => {
      if (closed) return;
      ws = new WebSocket(`ws://127.0.0.1:${this.api.port}${path}${sep}token=${encodeURIComponent(this.api.secret)}`);
      ws.onmessage = (e) => {
        try {
          onData(JSON.parse(e.data));
        } catch {}
      };
      ws.onclose = () => {
        if (!closed) timer = setTimeout(open, 1000);
      };
    };
    open();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    };
  }
}

export interface ConnectionsSnapshot {
  downloadTotal: number;
  uploadTotal: number;
  connections: Connection[] | null;
  memory?: number;
}

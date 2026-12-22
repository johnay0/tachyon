// Consistency checks over the repository itself.
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fa, ru, zh } from "../src/lib/locales";
import checksums from "../scripts/core-checksums.json";
import pkg from "../package.json";

const root = join(__dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const sources = (dir: string): string[] =>
  readdirSync(join(root, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(root, p)).isDirectory() ? sources(p) : /\.tsx?$/.test(p) && !p.endsWith("locales.ts") ? [p] : [];
  });

describe("translations", () => {
  const keys = new Set<string>();
  for (const file of sources("src")) {
    const s = read(file);
    for (const m of s.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"/g)) keys.add(JSON.parse(`"${m[1]}"`));
    // t(cond ? "a" : "b"), where both branches are keys
    for (const m of s.matchAll(/\bt\([^()"]*(?:\([^()]*\))?[^()"]*\?\s*"([^"]+)"\s*:\s*"([^"]+)"\s*\)/g)) keys.add(m[1]).add(m[2]);
  }
  it("cover every string in every language", () => {
    expect(keys.size).toBeGreaterThan(300);
    for (const [lang, dict] of Object.entries({ zh, ru, fa })) expect([...keys].filter((k) => !(k in dict)), lang).toEqual([]);
  });
  it("keep placeholders", () => {
    for (const dict of [zh, ru, fa]) for (const [k, v] of Object.entries(dict)) expect(v.includes("{n}"), k).toBe(k.includes("{n}"));
  });
});

describe("versions", () => {
  it("agree everywhere", () => {
    expect(JSON.parse(read("src-tauri/tauri.conf.json")).version).toBe(pkg.version);
    expect(read("src-tauri/Cargo.toml").match(/^version = "(.+)"/m)![1]).toBe(pkg.version);
    expect(read("src-tauri/Cargo.lock").match(/name = "tachyon"\nversion = "(.+)"/)![1]).toBe(pkg.version);
  });
  it("have release notes", () => expect(existsSync(join(root, `.github/release-notes/v${pkg.version}.md`))).toBe(true));
  it("pin a checksum for the core on every platform", () => {
    expect(Object.keys(checksums)).toHaveLength(6);
    for (const [name, sum] of Object.entries(checksums)) {
      expect(name).toContain(`sing-box-${pkg.singbox}-`);
      expect(sum).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

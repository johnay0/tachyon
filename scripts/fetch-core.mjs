#!/usr/bin/env node
// Download the official, unmodified sing-box release for a Rust target triple
// and place it where Tauri expects the sidecar:
//   src-tauri/binaries/tachyon-sing-box-<triple>[.exe]   (renamed only, bytes untouched)
//   src-tauri/resources/libcronet.{so,dll}   (NaïveProxy support, when shipped)
//
// The archive must match the SHA-256 pinned in core-checksums.json (the digests GitHub
// shows on the release page). Update both that file and "singbox" in package.json to upgrade.
//
// usage: node scripts/fetch-core.mjs [triple]   (defaults to the host triple)
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, readdirSync, copyFileSync, chmodSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).singbox;
const triple = process.argv[2] || execSync("rustc -vV").toString().match(/host: (\S+)/)[1];

const map = {
  "x86_64-unknown-linux-gnu": ["linux-amd64", "tar.gz"],
  "aarch64-unknown-linux-gnu": ["linux-arm64", "tar.gz"],
  "x86_64-apple-darwin": ["darwin-amd64", "tar.gz"],
  "aarch64-apple-darwin": ["darwin-arm64", "tar.gz"],
  "x86_64-pc-windows-msvc": ["windows-amd64", "zip"],
  "aarch64-pc-windows-msvc": ["windows-arm64", "zip"],
};
const entry = map[triple];
if (!entry) {
  console.error(`unsupported target ${triple}`);
  process.exit(1);
}
const [platform, ext] = entry;
const name = `sing-box-${version}-${platform}`;
const url = `https://github.com/SagerNet/sing-box/releases/download/v${version}/${name}.${ext}`;
const isWin = triple.includes("windows");
const checksum = JSON.parse(readFileSync(join(root, "scripts", "core-checksums.json"), "utf8"))[`${name}.${ext}`];
if (!checksum) {
  console.error(`no checksum for ${name}.${ext} in scripts/core-checksums.json`);
  process.exit(1);
}

const binDir = join(root, "src-tauri", "binaries");
const resDir = join(root, "src-tauri", "resources");
mkdirSync(binDir, { recursive: true });
mkdirSync(resDir, { recursive: true });
const target = join(binDir, `tachyon-sing-box-${triple}${isWin ? ".exe" : ""}`);
const stampFile = join(binDir, `.stamp-${triple}`);
if (existsSync(target) && existsSync(stampFile) && readFileSync(stampFile, "utf8") === version) {
  console.log(`sing-box ${version} for ${triple} already present`);
  process.exit(0);
}

const work = join(tmpdir(), `tachyon-core-${process.pid}`);
mkdirSync(work, { recursive: true });
const archive = join(work, `core.${ext}`);
console.log(`downloading ${url}`);
const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
let res;
for (let attempt = 1; ; attempt++) {
  res = await fetch(url, { headers, redirect: "follow" });
  if (res.ok) break;
  if (attempt >= 4) throw new Error(`download failed: ${res.status} ${res.statusText}`);
  await new Promise((r) => setTimeout(r, attempt * 2000));
}
await pipeline(Readable.fromWeb(res.body), createWriteStream(archive));
const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
if (actual !== checksum) {
  rmSync(work, { recursive: true, force: true });
  console.error(`checksum mismatch for ${url}\n  expected ${checksum}\n  actual   ${actual}`);
  process.exit(1);
}

if (ext === "zip") {
  if (process.platform === "win32") {
    // Windows 10+ ships bsdtar, which reads zip. (Expand-Archive breaks when PowerShell 5 and 7 module paths mix.)
    const tar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    execSync(`"${tar}" -xf "${archive}" -C "${work}"`, { stdio: "inherit" });
  } else {
    execSync(`unzip -q -o "${archive}" -d "${work}"`, { stdio: "inherit" });
  }
} else {
  execSync(`tar -xzf "${archive}" -C "${work}"`, { stdio: "inherit" });
}
const extracted = join(work, name);
if (!existsSync(join(extracted, isWin ? "sing-box.exe" : "sing-box"))) {
  console.error(`extraction failed: ${extracted} has no sing-box binary`);
  process.exit(1);
}
copyFileSync(join(extracted, isWin ? "sing-box.exe" : "sing-box"), target);
if (!isWin) chmodSync(target, 0o755);

for (const lib of ["libcronet.so", "libcronet.dll"]) rmSync(join(resDir, lib), { force: true });
for (const f of readdirSync(extracted)) {
  if (f.startsWith("libcronet")) {
    copyFileSync(join(extracted, f), join(resDir, f));
    console.log(`bundling ${f}`);
  }
}
writeFileSync(stampFile, version);
rmSync(work, { recursive: true, force: true });
console.log(`sing-box ${version} → ${target}`);

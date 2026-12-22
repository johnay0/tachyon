// The real sing-box, when it has been fetched (npm run fetch-core).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binDir = join(__dirname, "..", "src-tauri", "binaries");
export const SB =
  process.env.SINGBOX_BIN ||
  (existsSync(binDir) ? readdirSync(binDir).filter((f) => f.startsWith("tachyon-sing-box-")).map((f) => join(binDir, f))[0] : undefined);
export const haveCore = !!SB && existsSync(SB);
export const work = mkdtempSync(join(tmpdir(), "tachyon-test-"));

/** Throws with sing-box's own message when it rejects the config. */
export function check(config: any) {
  const file = join(work, `c-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(config, null, 2));
  try {
    execFileSync(SB!, ["check", "-c", file, "-D", work, "--disable-color"], {
      stdio: "pipe",
      env: { ...process.env, LD_LIBRARY_PATH: join(__dirname, "..", "src-tauri", "resources") },
    });
  } catch (e: any) {
    throw new Error(`sing-box check failed:\n${e.stderr?.toString() || e.message}\nconfig: ${file}`);
  }
}

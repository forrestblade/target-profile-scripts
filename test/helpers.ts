import { fileURLToPath } from "node:url";
import { loadScript } from "../src/load.js";
import type { ProfileScript } from "../src/run.js";

export function script(name: string): ProfileScript {
  return loadScript(fileURLToPath(new URL(`../scripts/${name}.js`, import.meta.url)));
}

/**
 * A time budget for tests about what a script does, not how fast: the default 100 ms
 * can run out on a busy machine with coverage on, which fails the test for no reason.
 */
export const roomy = { timeoutMs: 5_000 };

/**
 * A Vitest limit for a test that only computes: fifteen times what it took on a busy Mac
 * (load 15-20, Node 22), and never under the 30 s default. Two full suites in Linux VMs
 * beside busy loops ran such tests up to eleven times as long (2026-12-17). Vitest cannot
 * stop a test that runs synchronously, so a limit only reports a slow test; what stops a
 * hang is runScript's budget, or spawnSync's timeout for a child.
 */
export const cpuLimit = (busyMacMs: number): number => Math.max(30_000, 15 * busyMacMs);

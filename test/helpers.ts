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

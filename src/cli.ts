#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "./command.js";
import { hardStop, type Note } from "./hardstop.js";
import { scriptWatch } from "./run.js";

const CHILD = "TARGET_PS_CHILD";

// Only `run` runs scripts; lint, --help and --version stay in one process. A file named
// "run" given to lint costs a child process and nothing else.
if (process.env[CHILD] !== "1" && process.argv.slice(2).includes("run")) {
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: ["inherit", "inherit", "inherit", "pipe"],
    env: { ...process.env, [CHILD]: "1" },
  });
  let killed = false;
  // Node can lose a script's time limit for good (src/hardstop.ts); the child says when each
  // call with a limit starts and ends, and this kills it when one outlives its limit.
  const watcher = hardStop((name, timeoutMs) => {
    console.error(`target-ps: script ${JSON.stringify(name)} did not stop at its ${timeoutMs} ms time limit; stopped it (Node can lose a time limit, see docs/runner-limits.md)`);
    killed = true;
    child.kill("SIGKILL");
  });
  (child.stdio[3] as Readable).setEncoding("utf8").on("data", watcher.read);
  // A stuck child would outlive a parent stopped from outside. Ctrl-C in a terminal signals
  // both, but a supervisor may send SIGINT to this process alone. After killing the child this
  // process ends by the same signal, as the command did when it ran in one process.
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.once(signal, () => {
      child.kill("SIGKILL");
      process.kill(process.pid, signal);
    });
  }
  child.on("exit", (code) => {
    watcher.clear();
    process.exitCode = killed ? 1 : (code ?? 1);
  });
} else {
  if (process.env[CHILD] === "1") {
    // Synchronous writes: the child may be stuck in a script right after one.
    const note = (n: Note) => writeSync(3, `${JSON.stringify(n)}\n`);
    scriptWatch.start = (name, timeoutMs) => note({ start: name, timeoutMs });
    scriptWatch.limit = (ms) => note({ limit: ms });
    scriptWatch.free = () => note({ free: true });
    scriptWatch.end = () => note({ end: true });
  }

  // runScript reports a promise a script leaves rejected as that script's error. The
  // ones it cannot handle (a non-extensible promise, or one with an own constructor that is
  // not configurable, whose constructor or species lookup fails) would make Node print a stack and crash after the results. Report it
  // once instead, without reading the rejected value, which is script code.
  let rejected = false;
  process.on("unhandledRejection", () => {
    if (!rejected) console.error("target-ps: a script left a rejected promise that nothing handled");
    rejected = true;
    process.exitCode = 1;
  });

  process.exitCode = main(process.argv.slice(2));
}

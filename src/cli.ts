#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { main } from "./command.js";
import { scriptWatch } from "./run.js";

// Node can lose a script's time limit for good: a stop that lands while a rejected promise
// is being reported is dropped (nodejs/node#67770; docs/runner-limits.md), and so is the stop
// of worker.terminate(). So the command runs in a child process, which says on file
// descriptor 3 when each script starts and ends, and this process kills the child when a
// script outlives its limit by this much: more than the runner's own floors (250 ms to mark
// promises, 250 ms to drain them) plus the pauses of a loaded machine (up to 1.5 s seen).
const HARD_STOP_GRACE_MS = 3_000;
// The longest delay setTimeout takes; a longer one fires at once.
const MAX_DELAY_MS = 2_147_483_647;
const CHILD = "TARGET_PS_CHILD";

type Note = { start: string; timeoutMs: number } | { end: true };

// Only `run` runs scripts; lint, --help and --version stay in one process. A file named
// "run" given to lint costs a child process and nothing else.
if (process.env[CHILD] !== "1" && process.argv.slice(2).includes("run")) {
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: ["inherit", "inherit", "inherit", "pipe"],
    env: { ...process.env, [CHILD]: "1" },
  });
  let timer: NodeJS.Timeout | undefined;
  let killed = false;
  let pending = "";
  (child.stdio[3] as Readable).setEncoding("utf8").on("data", (chunk: string) => {
    pending += chunk;
    for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
      const note = JSON.parse(pending.slice(0, i)) as Note;
      pending = pending.slice(i + 1);
      clearTimeout(timer);
      if (!("start" in note)) continue;
      timer = setTimeout(() => {
        console.error(`target-ps: script ${JSON.stringify(note.start)} did not stop at its ${note.timeoutMs} ms time limit; stopped it (Node can lose a time limit, see docs/runner-limits.md)`);
        killed = true;
        child.kill("SIGKILL");
      }, Math.min(note.timeoutMs + HARD_STOP_GRACE_MS, MAX_DELAY_MS));
    }
  });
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
    clearTimeout(timer);
    process.exitCode = killed ? 1 : (code ?? 1);
  });
} else {
  if (process.env[CHILD] === "1") {
    // Synchronous writes: the child may be stuck in a script right after one.
    const note = (n: Note) => writeSync(3, `${JSON.stringify(n)}\n`);
    scriptWatch.start = (name, timeoutMs) => note({ start: name, timeoutMs });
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

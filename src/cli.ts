#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { hardStop, type Note } from "./hardstop.js";

// The parent puts its process id in the child's environment under this name, so a value a
// user happened to set does not make a run write its notes to a file descriptor it never opened.
const CHILD = "TARGET_PS_CHILD";
const isChild = process.env[CHILD] === String(process.ppid);
const STOP_SIGNALS = (
  process.platform === "win32"
    ? ["SIGTERM", "SIGHUP", "SIGINT", "SIGBREAK"]
    : ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT", "SIGUSR2", "SIGALRM", "SIGXCPU", "SIGVTALRM", ...(process.platform === "linux" ? ["SIGPWR", "SIGSTKFLT", "SIGIO"] : [])]
) as NodeJS.Signals[];

// The signals by which a process reports its own crash; the parent does not catch them either.
const CRASH_SIGNALS: NodeJS.Signals[] = ["SIGSEGV", "SIGBUS", "SIGFPE", "SIGILL", "SIGABRT", "SIGTRAP", "SIGSYS"];

// Only `run` runs scripts; lint, --help and --version stay in one process. A file named
// "run" given to lint costs a child process and nothing else.
if (!isChild && process.argv.slice(2).includes("run")) {
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: ["inherit", "inherit", "inherit", "pipe"],
    env: { ...process.env, [CHILD]: String(process.pid) },
  });
  let killed = false;
  let stopping = false;
  // Node can lose a script's time limit for good (src/hardstop.ts); the child says when each
  // call with a limit starts and ends, and this kills it when one outlives its limit.
  const watcher = hardStop((name, timeoutMs) => {
    console.error(`target-ps: script ${JSON.stringify(name)} did not stop at its ${timeoutMs} ms time limit; stopped it (Node can lose a time limit, see docs/runner-limits.md)`);
    killed = true;
    child.kill("SIGKILL");
  });
  (child.stdio[3] as Readable).setEncoding("utf8").on("data", watcher.read);
  // A stuck child would outlive a parent stopped from outside. Ctrl-C in a terminal signals
  // both, but a supervisor may signal this process alone. After killing the child this process
  // ends by the same signal, as the command did when it ran in one process. Every signal that
  // ends Node by default is here except SIGKILL, which cannot be caught, the ones that report a
  // crash (SIGSEGV, SIGBUS, SIGFPE, SIGILL, SIGABRT, SIGTRAP, SIGSYS; Node's docs call a
  // listener for the first four unsafe), SIGPROF, which profilers use, and on macOS SIGEMT,
  // which Node does not know, so it cannot be listened for.
  for (const signal of STOP_SIGNALS) {
    process.once(signal, () => {
      stopping = true;
      child.kill("SIGKILL");
      try {
        process.kill(process.pid, signal);
      } catch {
        // Windows can send itself only a few signals.
        process.exit(128 + (constants.signals[signal] ?? 0));
      }
    });
  }
  child.on("exit", (code, signal) => {
    watcher.clear();
    // A stop handler re-raises its signal right after killing the child, which ends this process
    // before this runs; the guard matters only if that re-raise is ever delayed or fails.
    if (stopping) return;
    if (killed || !signal) {
      process.exitCode = killed ? 1 : (code ?? 1);
      return;
    }
    // Ended by a signal: say so, and end by the same signal as the command did when it ran in
    // one process. The crash signals may come from the child itself (V8 ends it by SIGABRT, and
    // only by that one, when it runs out of memory); the rest come from outside (an out-of-memory
    // killer, a user).
    const memory = signal === "SIGABRT" ? " (running out of memory ends it so)" : "";
    console.error(
      CRASH_SIGNALS.includes(signal)
        ? `target-ps: the process running the scripts ended by ${signal}: it crashed${memory} or something outside sent it that signal`
        : `target-ps: the process running the scripts was ended by ${signal} from outside`,
    );
    process.removeAllListeners(signal);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exitCode = 128 + (constants.signals[signal] ?? 0);
    }
  });
} else {
  // Loaded here, not at the top: the parent of a run needs none of it.
  const { main } = await import("./command.js");
  const { scriptWatch } = await import("./run.js");
  if (isChild) {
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

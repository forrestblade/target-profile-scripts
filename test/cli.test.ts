import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { roomy } from "./helpers.js";

const cwd = fileURLToPath(new URL("../", import.meta.url));
// `run` gets a roomy --timeout unless the test sets one (see test/helpers.ts).
// One CLI run is a Node and esbuild start: 1-6 s on a busy Mac, up to 39 s with two suites in
// loaded Linux VMs (2026-12-17), so each gets 60 s before it counts as hung.
const spawnLimit = 60_000;
const cli = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, ...(args[0] === "run" && !args.includes("--timeout") ? ["--timeout", String(roomy.timeoutMs)] : [])], {
    cwd,
    encoding: "utf8",
    timeout: spawnLimit,
  });

const scriptFiles = () =>
  readdirSync(new URL("../scripts/", import.meta.url))
    .filter((f) => f.endsWith(".js"))
    .map((f) => `scripts/${f}`);

// A test's limit is longer than all its CLI runs' together, so a hung run is reported as one.
describe("CLI", { timeout: spawnLimit + 30_000 }, () => {
  it("lints a valid script with exit code 0", () => {
    const result = cli("lint", "scripts/visitCount.js");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("0 errors, 0 warnings");
  });

  it("adds an account line with the combined estimate when linting several scripts", () => {
    const result = cli("lint", ...scriptFiles());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^all \d+ scripts  ~\d+ instructions per mbox call$/m);
  });

  it("drops the profile after --lifetime idle days", () => {
    const run = (...extra: string[]) =>
      cli("run", "scripts/visitCount.js", "scripts/engagementSegment.js", "--requests", "examples/journey.json", "--json", ...extra);
    expect(JSON.parse(run().stdout)).toMatchObject({ visitCount: 3, engagementSegment: "reactivated" });
    expect(JSON.parse(run("--lifetime", "14").stdout)).toMatchObject({ visitCount: 1, engagementSegment: "new" });
    expect(JSON.parse(run("--lifetime", "90").stdout)).toMatchObject({ visitCount: 3, engagementSegment: "reactivated" });
    const bad = run("--lifetime", "soon");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("--lifetime");
    // Four CLI runs: 15 s together on a busy Mac, up to 94 s in loaded Linux VMs.
  }, 4 * spawnLimit + 30_000);

  it("fails non-ES5 syntax with exit code 1", () => {
    const result = cli("lint", "test/fixtures/non-es5.js");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("es5-syntax");
  });

  it("replays the example journey and emits machine-readable JSON", () => {
    const result = cli("run", "scripts/purchaseCount.js", "--requests", "examples/requests.json", "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ purchaseCount: 2 });
  });

  it("rejects an unknown command with exit code 2", () => {
    const result = cli("unknown");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown command");
  });

  it("prints help with exit code 0", () => {
    const result = cli("--help");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("target-ps lint");
  });

  it("prints the package version", () => {
    const result = cli("--version");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("reports a missing script without a stack trace", () => {
    const result = cli("lint", "does-not-exist.js");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("cannot read script");
    expect(result.stderr).not.toContain("    at ");
  });

  it("reports a requests file that is not a JSON array", () => {
    const result = cli("run", "scripts/visitCount.js", "--requests", "package.json");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("must hold a JSON array");
  });

  it("reports an unknown option with exit code 2", () => {
    const result = cli("lint", "--nope");
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^target-ps: unknown option --/);
  });

  it("replays the multi-visit example through every script", () => {
    const result = cli("run", ...scriptFiles(), "--requests", "examples/journey.json", "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      activitiesSeen: ",101,202,",
      daysSinceLastPurchase: 39,
      daysSincePreviousVisit: 39,
      deviceClass: "phone",
      engagementSegment: "reactivated",
      favoriteCategory: "shoes",
      firstTouchCampaign: "spring",
      lastCategoryViewed: "shoes",
      lastTouchCampaign: "winback",
      lifetimeOrderValue: 100.5,
      loyaltyTier: "gold",
      purchaseCount: 2,
      regionBucket: "south",
      trafficBucket: expect.any(Number),
      visitCount: 3,
    });
  });

  // The parent marks its child with its own process id; a user's TARGET_PS_CHILD must not make
  // a run write its notes to a file descriptor it never opened.
  it("runs as usual with TARGET_PS_CHILD set in the environment", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "run", "scripts/visitCount.js", "--requests", "examples/requests.json", "--timeout", String(roomy.timeoutMs)], {
      cwd,
      encoding: "utf8",
      timeout: spawnLimit,
      env: { ...process.env, TARGET_PS_CHILD: "1" },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("visitCount -> 1");
  });

  it("prints one table row per request with --table", () => {
    const result = cli("run", "scripts/visitCount.js", "scripts/engagementSegment.js", "--requests", "examples/journey.json", "--table");
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2 + 9);
    expect(lines[0].split(/\s+/)).toEqual(["#", "mbox", "visitCount", "engagementSegment"]);
    expect(lines[2].split(/\s+/)).toEqual(["1", "home", "1", "new"]);
    expect(lines[10].split(/\s+/)).toEqual(["9", "category", "3", "reactivated"]);
  });

  it("reports a promise a script left rejected as that script's error, without a stack trace", () => {
    const tmp = mkdtempSync(join(tmpdir(), "target-ps-cli-"));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const late = join(tmp, "late.js");
    writeFileSync(late, "Promise.reject(new Error('late'));\n(async function () { throw { get message() { for (;;) {} } }; })();\nreturn 1;\n");
    const result = cli("run", late, "--requests", "examples/requests.json", "--timeout", "400");
    expect(result.status).toBe(1);
    expect(result.stdout.split("\n")).toContain('   late -> ERROR script "late" left 2 promises rejected that nothing handled; the first: late');
    expect(result.stderr).toBe("");
  });

  // Node loses a vm time limit that fires while a rejected promise with no handler is reported
  // (nodejs/node#67770, docs/runner-limits.md). The script rejects promises for a second, so the
  // limit fires among them however fast the machine is, then loops. Each request is another
  // chance (3 of 10 lost on a Mac at load 9), so with 24 the run hangs for good unless the
  // command stops the script itself. A fixed 100,000 rejections ended before the limit on a
  // quiet machine, and Node then never lost it (0 of 36 requests at load 8).
  it("stops a script whose time limit Node lost, and says so", { timeout: 90_000 }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "target-ps-cli-"));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const hang = join(tmp, "hang.js");
    writeFileSync(hang, "var t = Date.now();\nwhile (Date.now() - t < 1000) Promise.reject(1);\nfor (;;) {}\n");
    const requests = join(tmp, "requests.json");
    writeFileSync(requests, JSON.stringify(Array.from({ length: 24 }, () => ({ mbox: { name: "home" } }))));
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "run", hang, "--requests", requests, "--timeout", "100"], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('target-ps: script "hang" did not stop at its 100 ms time limit; stopped it');
  });
});

// The children of a process that run src/cli.ts (tsx starts an esbuild child too), and whether a
// process is still running (a zombie is not), from /proc on Linux (slim containers have no ps)
// and from ps elsewhere.
function cliChildrenOf(pid: number): number[] {
  if (existsSync("/proc/self/stat")) {
    return readdirSync("/proc")
      .filter((d) => /^[0-9]+$/.test(d))
      .filter((d) => {
        try {
          return procStat(Number(d))[1] === String(pid) && readFileSync(`/proc/${d}/cmdline`, "utf8").includes("src/cli.ts");
        } catch {
          return false;
        }
      })
      .map(Number);
  }
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, ppid, ...args]) => Number(ppid) === pid && args.join(" ").includes("src/cli.ts"))
    .map(([child]) => Number(child));
}
// State and parent pid from /proc/<pid>/stat; the name before them can hold spaces and parentheses.
const procStat = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const state = existsSync("/proc/self/stat") ? procStat(pid)[0] : execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return !state.startsWith("Z");
  } catch {
    return false;
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The command runs scripts in a child process; a parent stopped from outside must take it along,
// or a script whose time limit Node lost runs on for good. Ctrl-C in a terminal signals both,
// but a supervisor may send a signal to the parent alone. Every signal that ends Node by
// default is covered except SIGKILL, which cannot be caught, and the ones that report a fault
// or serve a profiler or debugger (docs/runner-limits.md). Not on Windows, which has no such signals.
const stopSignals = [
  "SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT", "SIGUSR2", "SIGALRM", "SIGXCPU", "SIGVTALRM",
  ...(process.platform === "linux" ? ["SIGPWR", "SIGSTKFLT", "SIGIO"] : []),
] as NodeJS.Signals[];
describe.skipIf(process.platform === "win32").concurrent("CLI stopped from outside", () => {
  const tmp = mkdtempSync(join(tmpdir(), "target-ps-cli-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const loop = join(tmp, "loop.js");
  writeFileSync(loop, "for (;;) {}\n");

  it.each(stopSignals)("takes the child along when stopped by %s", { timeout: 60_000 }, async (signal) => {
    // The requests come through a named pipe, which the child reads last before the script
    // runs, so the signal is sent once the script is running. Sent earlier, it reaches a child
    // that is still starting, which then ends by itself when the parent is gone.
    const requests = join(tmp, `requests-${signal}`);
    execFileSync("mkfifo", [requests]);
    const parent = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", loop, "--requests", requests, "--timeout", "600000"], { cwd, stdio: "ignore" });
    const exited = new Promise<[number | null, string | null]>((resolve) => parent.on("exit", (code, sig) => resolve([code, sig])));
    let children: number[] = [];
    let alive = true;
    try {
      // Opening a pipe to write waits until the child opens it to read.
      await writeFile(requests, JSON.stringify([{ mbox: { name: "home" } }]));
      children = cliChildrenOf(parent.pid as number);
      expect(children).toHaveLength(1);
      await sleep(1_000);
      expect(running(children[0]), "child gone before the signal").toBe(true);
      parent.kill(signal);
      // Ends by the same signal, as the command did when it ran in one process.
      expect(await exited).toEqual([null, signal]);
      for (let i = 0; i < 50 && alive; i++) {
        await sleep(100);
        alive = running(children[0]);
      }
    } finally {
      for (const pid of [parent.pid as number, ...children]) if (running(pid)) process.kill(pid, "SIGKILL");
    }
    expect(alive, `child ${children[0]} still running after the parent got ${signal}`).toBe(false);
  });
});

// An out-of-memory killer or a user may end the child alone. Before the child process, the
// shell saw that signal; the parent now says what happened and ends by the same signal.
describe.skipIf(process.platform === "win32").concurrent("CLI whose child is stopped from outside", () => {
  const tmp = mkdtempSync(join(tmpdir(), "target-ps-cli-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const loop = join(tmp, "loop.js");
  writeFileSync(loop, "for (;;) {}\n");

  it.each(["SIGKILL", "SIGTERM"] as const)("says so and ends by %s", { timeout: 60_000 }, async (signal) => {
    const requests = join(tmp, `requests-${signal}`);
    execFileSync("mkfifo", [requests]);
    const parent = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", loop, "--requests", requests, "--timeout", "600000"], { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    parent.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<[number | null, string | null]>((resolve) => parent.on("close", (code, sig) => resolve([code, sig])));
    let children: number[] = [];
    try {
      await writeFile(requests, JSON.stringify([{ mbox: { name: "home" } }]));
      children = cliChildrenOf(parent.pid as number);
      expect(children).toHaveLength(1);
      await sleep(1_000);
      process.kill(children[0], signal);
      expect(await exited).toEqual([null, signal]);
    } finally {
      for (const pid of [parent.pid as number, ...children]) if (running(pid)) process.kill(pid, "SIGKILL");
    }
    expect(stderr).toBe(`target-ps: the process running the scripts was ended by ${signal} from outside\n`);
  });

  // The other crash signals may come from the child itself or from outside, but never from
  // running out of memory, which V8 ends by SIGABRT only, so the message does not point there.
  it.each(["SIGSEGV", "SIGBUS"] as const)("names a crash by %s without pointing at memory", { timeout: 60_000 }, async (signal) => {
    const requests = join(tmp, `requests-${signal}`);
    execFileSync("mkfifo", [requests]);
    const parent = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "run", loop, "--requests", requests, "--timeout", "600000"], { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    parent.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<[number | null, string | null]>((resolve) => parent.on("close", (code, sig) => resolve([code, sig])));
    let children: number[] = [];
    try {
      await writeFile(requests, JSON.stringify([{ mbox: { name: "home" } }]));
      children = cliChildrenOf(parent.pid as number);
      expect(children).toHaveLength(1);
      await sleep(1_000);
      process.kill(children[0], signal);
      expect(await exited).toEqual([null, signal]);
    } finally {
      for (const pid of [parent.pid as number, ...children]) if (running(pid)) process.kill(pid, "SIGKILL");
    }
    expect(stderr).toBe(`target-ps: the process running the scripts ended by ${signal}: it crashed or something outside sent it that signal\n`);
  });

  // A crash ends the child by a signal too. V8 ends a process that runs out of memory with
  // SIGABRT after printing a FATAL ERROR, and the parent must not blame that on someone outside.
  it("does not blame a crash in the child on outside when it runs out of memory", { timeout: 60_000 }, () => {
    const grow = join(tmp, "grow.js");
    writeFileSync(grow, "var a = [];\nfor (;;) a.push([a.length, a.length + 1]);\n");
    const requests = join(tmp, "requests-grow.json");
    writeFileSync(requests, JSON.stringify([{ mbox: { name: "home" } }]));
    const result = spawnSync(process.execPath, ["--max-old-space-size=64", "--import", "tsx", "src/cli.ts", "run", grow, "--requests", requests, "--timeout", "600000"], {
      cwd,
      encoding: "utf8",
      timeout: spawnLimit,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBe("SIGABRT");
    expect(result.stderr).toContain("heap out of memory");
    expect(result.stderr).not.toContain("from outside");
    expect(result.stderr).toContain("target-ps: the process running the scripts ended by SIGABRT: it crashed (running out of memory ends it so) or something outside sent it that signal\n");
  });
});

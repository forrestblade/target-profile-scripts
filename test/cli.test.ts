import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { roomy } from "./helpers.js";

const cwd = fileURLToPath(new URL("../", import.meta.url));
// `run` gets a roomy --timeout unless the test sets one (see test/helpers.ts).
const cli = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, ...(args[0] === "run" && !args.includes("--timeout") ? ["--timeout", String(roomy.timeoutMs)] : [])], {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
  });

const scriptFiles = () =>
  readdirSync(new URL("../scripts/", import.meta.url))
    .filter((f) => f.endsWith(".js"))
    .map((f) => `scripts/${f}`);

describe("CLI", () => {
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
    // Four CLI runs of up to 20 s each; under load they took 36 s together.
  }, 90_000);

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
  // (nodejs/node#67770, docs/runner-limits.md). Each request is another chance, about half of them lost,
  // so with twelve the run hangs for good unless the command stops the script itself.
  it("stops a script whose time limit Node lost, and says so", { timeout: 90_000 }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "target-ps-cli-"));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const hang = join(tmp, "hang.js");
    writeFileSync(hang, "for (var i = 0; i < 100000; i++) Promise.reject(1);\nfor (;;) {}\n");
    const requests = join(tmp, "requests.json");
    writeFileSync(requests, JSON.stringify(Array.from({ length: 12 }, () => ({ mbox: { name: "home" } }))));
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

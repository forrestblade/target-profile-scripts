import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
  cwd,
  encoding: "utf8",
  timeout: 10_000,
});

describe("CLI", () => {
  it("lints a valid script with exit code 0", () => {
    const result = cli("lint", "scripts/visitCount.js");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("0 errors, 0 warnings");
  });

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
    expect(result.stdout).toContain("tps lint");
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
    expect(result.stderr).toContain("Unknown option");
  });
});

import { describe, expect, it } from "vitest";
import { Journey } from "../../src/simulate.js";
import { cpuLimit, roomy, script } from "../helpers.js";

const bucket = script("trafficBucket");

describe("trafficBucket", () => {
  it("picks a bucket once and keeps it across requests and sessions", () => {
    const sim = new Journey().hit("home").hit("pdp").days(5).session().hit("home").run([bucket], roomy);
    expect(sim.errors).toEqual([]);
    const values = sim.steps.map((s) => s.attributes.trafficBucket);
    expect(new Set(values).size).toBe(1);
    expect(Number.isInteger(values[0])).toBe(true);
  });

  it("spreads visitors evenly over 0-99", () => {
    const counts = [0, 0, 0, 0];
    const visitors = 800;
    for (let v = 0; v < visitors; v++) {
      // 800 sandboxes on a loaded machine: a few runs passed the 100 ms default limit
      // (about 1 in 1,000 at load average 20), so this test, which is about the spread,
      // gives each run 5 s.
      const sim = new Journey().hit("home").run([bucket], { timeoutMs: 5_000 });
      expect(sim.errors).toEqual([]);
      const value = sim.state.attributes.trafficBucket as number;
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(99);
      counts[Math.floor(value / 25)] += 1;
    }
    // Each quarter should hold about 200 (standard deviation about 12); 140 is 5 below.
    for (const c of counts) expect(c).toBeGreaterThan(140);
    // 800 sandboxes: 17 s on a busy Mac, up to 112 s with two suites in loaded Linux VMs.
  }, cpuLimit(17_000));

  it("replaces a stored value that is not a whole number 0-99", () => {
    for (const bad of [100, -1, 12.5, "12", null]) {
      const value = new Journey().hit("home").run([bucket], { ...roomy, initialAttributes: { trafficBucket: bad } }).state.attributes.trafficBucket;
      expect(value).not.toBe(bad);
      expect(Number.isInteger(value)).toBe(true);
    }
    expect(new Journey().hit("home").run([bucket], { ...roomy, initialAttributes: { trafficBucket: 42 } }).state.attributes.trafficBucket).toBe(42);
  });
});

import { describe, expect, it } from "vitest";
import { Journey } from "../../src/simulate.js";
import { roomy, script } from "../helpers.js";

const seen = script("activitiesSeen");
const inActivities = (j: Journey, ids: number[]) => j.hit("home", { user: { activeActivities: ids } });

describe("activitiesSeen", () => {
  it("remembers every activity once, across sessions, newest last", () => {
    const j = new Journey();
    inActivities(j, [101]);
    inActivities(j, [101, 202]);
    j.days(3).session();
    inActivities(j, []);
    inActivities(j, [303, 101]);
    const sim = j.run([seen], roomy);
    expect(sim.errors).toEqual([]);
    expect(sim.steps.map((s) => s.attributes.activitiesSeen)).toEqual([",101,", ",101,202,", ",101,202,", ",101,202,303,"]);
  });

  it("does not match one ID inside another in a contains rule", () => {
    const value = String(inActivities(new Journey(), [1234]).run([seen], roomy).state.attributes.activitiesSeen);
    expect(value.includes(",123,")).toBe(false);
    expect(value.includes(",1234,")).toBe(true);
  });

  it("starts as a lone comma for a visitor in no activity", () => {
    expect(new Journey().hit("home").run([seen], roomy).state.attributes.activitiesSeen).toBe(",");
  });

  it("reads at most 10 activities per request", () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const value = String(inActivities(new Journey(), ids).run([seen], roomy).state.attributes.activitiesSeen);
    expect(value).toBe(",1,2,3,4,5,6,7,8,9,10,");
  });

  it("drops the oldest IDs to stay within 200 characters and keeps the comma framing", () => {
    const j = new Journey();
    for (let n = 0; n < 6; n++) inActivities(j, Array.from({ length: 10 }, (_, i) => 100000 + n * 10 + i));
    const value = String(j.run([seen], roomy).state.attributes.activitiesSeen);
    expect(value.length).toBeLessThanOrEqual(200);
    expect(value.startsWith(",")).toBe(true);
    expect(value.endsWith(",100059,")).toBe(true);
    expect(value).not.toContain(",100000,");
  });
});

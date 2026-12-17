import { describe, expect, it } from "vitest";
import { runScript } from "../../src/run.js";
import { Journey } from "../../src/simulate.js";
import { createVisitorState } from "../../src/user.js";
import { roomy, script } from "../helpers.js";

const gap = script("daysSincePreviousVisit");
const hour = 3_600_000;

describe("daysSincePreviousVisit", () => {
  it("is unset for the first session, then holds the gap for the whole session", () => {
    const sim = new Journey()
      .hit("home").wait(2 * hour).hit("pdp")
      .days(3).session().hit("home").wait(hour).hit("cart")
      .days(10).session().hit("home")
      .run([gap], roomy);
    expect(sim.errors).toEqual([]);
    expect(sim.steps.map((s) => s.attributes.daysSincePreviousVisit)).toEqual([undefined, undefined, 3, 3, 10]);
  });

  it("measures from the last request of the previous session, not its start", () => {
    const sim = new Journey()
      .hit("home").wait(20 * hour).hit("pdp")
      .wait(10 * hour).session().hit("home")
      .run([gap], roomy);
    expect(sim.state.attributes.daysSincePreviousVisit).toBe(0);
  });

  it("ignores a stored time from the future", () => {
    const state = createVisitorState();
    state.locals.daysSincePreviousVisit = { lastSeen: Date.UTC(2027, 0, 1) };
    const r = runScript(gap, { user: { isNewSession: true }, now: Date.UTC(2026, 0, 1) }, state, roomy);
    expect(r.error).toBeUndefined();
    expect(r.value).toBeUndefined();
  });
});

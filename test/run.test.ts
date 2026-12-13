import { describe, expect, it } from "vitest";
import { runScript } from "../src/run.js";
import { createVisitorState } from "../src/user.js";

const docsFrequency = {
  name: "frequency",
  source: `var frequency = user.get('frequency') || 0;
if (mbox.name == 'orderThankyouPage') {
    return frequency + 1;
}`,
};

describe("runScript", () => {
  it("stores the return value as user.<name> and leaves it alone when the script returns nothing", () => {
    const state = createVisitorState();
    const r1 = runScript(docsFrequency, { mbox: { name: "orderThankyouPage" } }, state);
    expect(r1.error).toBeUndefined();
    expect(r1.value).toBe(1);
    expect(state.attributes.frequency).toBe(1);

    const r2 = runScript(docsFrequency, { mbox: { name: "homepage" } }, state);
    expect(r2.value).toBeUndefined();
    expect(state.attributes.frequency).toBe(1);

    runScript(docsFrequency, { mbox: { name: "orderThankyouPage" } }, state);
    expect(state.attributes.frequency).toBe(2);
  });

  it("exposes page, landing, referrer, mbox, profile and user", () => {
    const script = {
      name: "probe",
      source: `return [page.domain, landing.param('utm_source'), referrer.domain, mbox.param('x'),
        profile.get('tier'), profile.geolocation.state, String(user.isNewSession)].join('|');`,
    };
    const r = runScript(
      script,
      {
        page: "https://www.example.com/a?x=1",
        landing: "https://www.example.com/?utm_source=mail",
        referrer: "https://google.com/",
        mbox: { name: "m", params: { x: "mx" } },
        profile: { params: { tier: "gold" }, geolocation: { state: "TX" } },
        user: { isNewSession: true },
      },
      createVisitorState(),
    );
    expect(r.value).toBe("www.example.com|mail|google.com|mx|gold|TX|true");
  });

  it("persists profile parameters from explicit inputs and profile-prefixed mbox parameters", () => {
    const state = createVisitorState();
    const tier = { name: "tier", source: "return profile.get('tier');" };

    expect(runScript(tier, { profile: { params: { tier: "silver" } } }, state).value).toBe("silver");
    expect(runScript(tier, {}, state).value).toBe("silver");
    expect(runScript(tier, { mbox: { params: { "profile.tier": "gold" } } }, state).value).toBe("gold");
    expect(runScript(tier, {}, state).value).toBe("gold");
  });

  it("landing defaults to page when not given", () => {
    const r = runScript({ name: "l", source: "return landing.url;" }, { page: "https://a.com/x" }, createVisitorState());
    expect(r.value).toBe("https://a.com/x");
  });

  it("pins the clock when now is given", () => {
    const r = runScript(
      { name: "clock", source: "return [new Date().getTime(), Date.now(), new Date(0).getTime()].join(',');" },
      { now: 1_700_000_000_000 },
      createVisitorState(),
    );
    expect(r.value).toBe("1700000000000,1700000000000,0");
  });

  it("captures a thrown error instead of propagating it, and keeps the old attribute", () => {
    const state = createVisitorState({ bad: "keep" });
    const r = runScript({ name: "bad", source: "return undefinedVariable + 1;" }, {}, state);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toMatch(/undefinedVariable is not defined/);
    expect(state.attributes.bad).toBe("keep");
  });

  it("keeps the name and message of an error thrown in the script", () => {
    const r = runScript({ name: "bad", source: "throw new TypeError('boom');" }, {}, createVisitorState());
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.name).toBe("TypeError");
    expect(r.error?.message).toBe("boom");
    const ref = runScript({ name: "bad", source: "return undefinedVariable + 1;" }, {}, createVisitorState());
    expect(ref.error?.name).toBe("ReferenceError");
    expect(ref.error?.message).toBe("undefinedVariable is not defined");
  });

  it("wraps a thrown value that is not an error", () => {
    const r = runScript({ name: "bad", source: "throw 'plain';" }, {}, createVisitorState());
    expect(r.error?.message).toBe("plain");
  });

  it("wraps thrown values that cannot be turned into text without throwing itself", () => {
    const run = (source: string) => runScript({ name: "bad", source }, {}, createVisitorState(), { timeoutMs: 50 });
    expect(run("throw Object.create(null);").error?.message).toBe("Script threw a value that cannot be read as text");
    expect(run("throw { toString: function () { throw 1; } };").error?.message).toBe("Script threw a value that cannot be read as text");
    expect(run("throw { get message() { throw 1; } };").error?.message).toBe("[object Object]");
    expect(run("throw { message: 'm', name: 'Custom' };").error).toMatchObject({ message: "m", name: "Custom" });
  });

  it("does not hang on a thrown value whose getter never returns", () => {
    const r = runScript({ name: "bad", source: "throw { get message() { for (;;) {} } };" }, {}, createVisitorState(), { timeoutMs: 50 });
    expect(r.error?.message).toBe("Script threw a value that cannot be read as text");
  });

  it("stops a runaway loop", () => {
    const r = runScript({ name: "loop", source: "while (true) {}" }, {}, createVisitorState(), { timeoutMs: 20 });
    expect(r.error?.message).toMatch(/timed out/i);
  });

  it("has no Node or browser globals", () => {
    const r = runScript(
      { name: "globals", source: "return [typeof fetch, typeof require, typeof process, typeof setTimeout, typeof window, typeof console].join(',');" },
      {},
      createVisitorState(),
    );
    expect(r.value).toBe("undefined,undefined,undefined,undefined,undefined,object");
  });
});

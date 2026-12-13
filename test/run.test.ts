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

  it("runs promise jobs before it returns, under the same time limit", () => {
    const state = createVisitorState();
    const hang = runScript({ name: "p", source: "Promise.resolve().then(function () { for (;;) {} }); return 1;" }, {}, state, { timeoutMs: 300 });
    expect(hang.error?.message).toMatch(/timed out/i);
    expect(state.attributes.p).toBeUndefined();
    runScript({ name: "p", source: "Promise.resolve().then(function () { user.setLocal('late', 'ran'); }); return 1;" }, {}, state);
    expect(state.locals.p.late).toBe("ran");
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

describe("runScript return values", () => {
  // Generous, so a busy machine does not turn a refusal into a timeout; the hanging cases pass 300 ms.
  const run = (source: string, timeoutMs = 2_000) => {
    const state = createVisitorState({ bad: "keep" });
    return { result: runScript({ name: "bad", source }, {}, state, { timeoutMs }), state };
  };

  /** The return value is refused with a clear error and the old attribute stays. */
  function refused(source: string, reason: RegExp, timeoutMs?: number) {
    const { result, state } = run(source, timeoutMs);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toMatch(/^returned value cannot be stored: /);
    expect(result.error?.message).toMatch(reason);
    expect(result.value).toBeUndefined();
    expect(state.attributes.bad).toBe("keep");
  }

  it("refuses a value whose toJSON throws", () => {
    refused("return { toJSON: function () { throw new Error('nope'); } };", /nope/);
    refused("return [1, { toJSON: function () { throw 'plain'; } }];", /plain/);
  });

  it("stops a getter or toJSON that never returns", () => {
    refused("return { get x() { for (;;) {} } };", /timed out/i, 300);
    refused("return { toJSON: function () { while (true) {} } };", /timed out/i, 300);
  });

  it("refuses cyclic objects", () => {
    refused("var o = {}; o.self = o; return o;", /circular/i);
    refused("var a = []; a.push(a); return a;", /circular/i);
  });

  it("refuses BigInt, symbols and functions", () => {
    refused("return 1n;", /bigint/i);
    refused("return { n: 1n };", /bigint/i);
    refused("return Symbol('s');", /symbol/i);
    refused("return function () {};", /function/i);
    refused("return { toJSON: function () {} };", /toJSON returned nothing/);
  });

  it("refuses a Proxy whose traps throw or never return", () => {
    refused("return new Proxy({}, { ownKeys: function () { throw new Error('trap'); } });", /trap/);
    refused("return new Proxy({ a: 1 }, { get: function () { throw new Error('get trap'); } });", /get trap/);
    refused("return new Proxy({}, { ownKeys: function () { for (;;) {} } });", /timed out/i, 300);
    refused("var p = Proxy.revocable({}, {}); p.revoke(); return p.proxy;", /revoked/i);
  });

  it("stores or refuses a very deep object, without throwing to the caller", () => {
    // Node 22 and 24 overflow the stack in JSON.stringify at this depth; Node 26 does not.
    const { result, state } = run("var o = {}; for (var i = 0; i < 1e5; i++) o = { o: o }; return o;", 2_000);
    if (result.error) {
      expect(result.error.message).toMatch(/^returned value cannot be stored: .*call stack/i);
      expect(state.attributes.bad).toBe("keep");
    } else {
      expect(JSON.stringify(result.value)).toHaveLength(600_002);
    }
  });

  it("stores objects as plain JSON data from this realm", () => {
    const { result, state } = run("return { a: [1, 'b', null], d: new Date(0), skip: undefined, f: function () {} };");
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual({ a: [1, "b", null], d: "1970-01-01T00:00:00.000Z" });
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(state.attributes.bad).toBe(result.value);
  });

  it("keeps primitives as they are", () => {
    expect(run("return 'x';").result.value).toBe("x");
    expect(run("return 0;").result.value).toBe(0);
    expect(run("return false;").result.value).toBe(false);
    expect(run("return null;").result.value).toBeNull();
    expect(run("return NaN;").result.value).toBeNaN();
  });

  it("serializes with the original JSON even if the script replaced it", () => {
    const { result } = run("JSON.stringify = function () { return '\"fake\"'; }; return { real: true };");
    expect(result.value).toEqual({ real: true });
    expect(run("JSON = null; return [1];").result.value).toEqual([1]);
  });
});

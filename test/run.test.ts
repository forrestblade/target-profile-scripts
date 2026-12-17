import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScript } from "../src/run.js";
import { createVisitorState } from "../src/user.js";
// For tests about what an error says: the default 100 ms budget also pays for describing
// the error, and a busy machine can spend even 2 s before the description (2.4 s once, the
// first run in a fresh worker on half a CPU, 2026-12-17).
import { roomy } from "./helpers.js";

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
    const r1 = runScript(docsFrequency, { mbox: { name: "orderThankyouPage" } }, state, roomy);
    expect(r1.error).toBeUndefined();
    expect(r1.value).toBe(1);
    expect(state.attributes.frequency).toBe(1);

    const r2 = runScript(docsFrequency, { mbox: { name: "homepage" } }, state, roomy);
    expect(r2.value).toBeUndefined();
    expect(state.attributes.frequency).toBe(1);

    runScript(docsFrequency, { mbox: { name: "orderThankyouPage" } }, state, roomy);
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
      roomy,
    );
    expect(r.value).toBe("www.example.com|mail|google.com|mx|gold|TX|true");
  });

  it("persists profile parameters from explicit inputs and profile-prefixed mbox parameters", () => {
    const state = createVisitorState();
    const tier = { name: "tier", source: "return profile.get('tier');" };

    expect(runScript(tier, { profile: { params: { tier: "silver" } } }, state, roomy).value).toBe("silver");
    expect(runScript(tier, {}, state, roomy).value).toBe("silver");
    expect(runScript(tier, { mbox: { params: { "profile.tier": "gold" } } }, state, roomy).value).toBe("gold");
    expect(runScript(tier, {}, state, roomy).value).toBe("gold");
  });

  it("landing defaults to page when not given", () => {
    const r = runScript({ name: "l", source: "return landing.url;" }, { page: "https://a.com/x" }, createVisitorState(), roomy);
    expect(r.value).toBe("https://a.com/x");
  });

  it("pins the clock when now is given", () => {
    const r = runScript(
      { name: "clock", source: "return [new Date().getTime(), Date.now(), new Date(0).getTime()].join(',');" },
      { now: 1_700_000_000_000 },
      createVisitorState(),
      roomy,
    );
    expect(r.value).toBe("1700000000000,1700000000000,0");
  });

  it("captures a thrown error instead of propagating it, and keeps the old attribute", () => {
    const state = createVisitorState({ bad: "keep" });
    const r = runScript({ name: "bad", source: "return undefinedVariable + 1;" }, {}, state, roomy);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toMatch(/undefinedVariable is not defined/);
    expect(state.attributes.bad).toBe("keep");
  });

  it("keeps the name and message of an error thrown in the script", () => {
    const r = runScript({ name: "bad", source: "throw new TypeError('boom');" }, {}, createVisitorState(), roomy);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.name).toBe("TypeError");
    expect(r.error?.message).toBe("boom");
    const ref = runScript({ name: "bad", source: "return undefinedVariable + 1;" }, {}, createVisitorState(), roomy);
    expect(ref.error?.name).toBe("ReferenceError");
    expect(ref.error?.message).toBe("undefinedVariable is not defined");
  });

  it("wraps a thrown value that is not an error", () => {
    const r = runScript({ name: "bad", source: "throw 'plain';" }, {}, createVisitorState(), roomy);
    expect(r.error?.message).toBe("plain");
  });

  it("wraps thrown values that cannot be turned into text without throwing itself", () => {
    // None of these hang, so the budget only has to outlast a busy machine.
    const run = (source: string) => runScript({ name: "bad", source }, {}, createVisitorState(), roomy);
    expect(run("throw Object.create(null);").error?.message).toBe("Script threw a value that cannot be read as text");
    expect(run("throw { toString: function () { throw 1; } };").error?.message).toBe("Script threw a value that cannot be read as text");
    expect(run("throw { get message() { throw 1; } };").error?.message).toBe("[object Object]");
    expect(run("throw { message: 'm', name: 'Custom' };").error).toMatchObject({ message: "m", name: "Custom" });
    expect(run("String = function () { for (;;) {} }; throw 5;").error?.message).toBe("5");
    expect(run("String = function () { for (;;) {} }; throw Symbol('s');").error?.message).toBe("Symbol(s)");
    // A function is not a primitive: String() of it calls its toString, the script's code, so
    // it is read in the script's context. Read in the runner, this throw would reach the caller.
    expect(run("var f = function () {}; f.toString = function () { throw 1; }; throw f;").error?.message).toBe(
      "Script threw a value that cannot be read as text",
    );
  });

  it("does not hang on a thrown value whose getter never returns", () => {
    // The getter spends the whole budget; it must be long enough that the body itself, which
    // took over 300 ms on a loaded Linux VM, finishes first.
    const r = runScript({ name: "bad", source: "throw { get message() { for (;;) {} } };" }, {}, createVisitorState(), { timeoutMs: 1_000 });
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
    runScript({ name: "p", source: "Promise.resolve().then(function () { user.setLocal('late', 'ran'); }); return 1;" }, {}, state, roomy);
    expect(state.locals.p.late).toBe("ran");
  });

  it("has no Node or browser globals", () => {
    const r = runScript(
      { name: "globals", source: "return [typeof fetch, typeof require, typeof process, typeof setTimeout, typeof window, typeof console].join(',');" },
      {},
      createVisitorState(),
      roomy,
    );
    expect(r.value).toBe("undefined,undefined,undefined,undefined,undefined,object");
  });
});

describe("runScript on thrown values with traps", () => {
  // Each of these hung the runner for good: the host read the value outside any time limit.
  // A case the runner gets through gets the roomy budget, which it does not spend. A case that
  // hangs until the budget runs out gets 1 s: that is the body's room on a busy machine.
  const run = (source: string, timeoutMs = roomy.timeoutMs) => runScript({ name: "trap", source }, {}, createVisitorState(), { timeoutMs });
  const spends = 1_000;

  it("does not run a Proxy's getPrototypeOf trap on a thrown value or a rejection reason", () => {
    const proxy = "new Proxy({}, { getPrototypeOf: function () { for (;;) {} } })";
    expect(run(`throw ${proxy};`).error?.message).toBe("[object Object]");
    expect(run(`Promise.reject(${proxy}); return 1;`).error?.message).toBe('script "trap" left a promise rejected that nothing handled: [object Object]');
  });

  it("does not let Node read a stack getter or a get trap of a thrown value outside the budget", () => {
    // Node's vm reads `stack` of an exception that leaves runInContext, after the time limit.
    expect(run("throw { get stack() { for (;;) {} } };").error?.message).toBe("[object Object]");
    expect(run("var e = new Error('s'); Object.defineProperty(e, 'stack', { get: function () { for (;;) {} } }); throw e;", spends).error?.message).toBe(
      "Script threw a value that cannot be read as text",
    );
    expect(run("throw new Proxy({}, { get: function () { for (;;) {} } });", spends).error?.message).toBe("Script threw a value that cannot be read as text");
    expect(run("return { toJSON: function () { throw new Proxy({}, { get: function () { for (;;) {} } }); } };", spends).error?.message).toBe(
      "returned value cannot be stored: Script threw a value that cannot be read as text",
    );
  });

  it("does not read a code getter on a thrown value, an error of the script or one thrown by toJSON", () => {
    expect(run("throw { get code() { for (;;) {} } };").error?.message).toBe("[object Object]");
    expect(run("var e = new Error('x'); Object.defineProperty(e, 'code', { get: function () { for (;;) {} } }); throw e;").error?.message).toBe("x");
    expect(run("return { toJSON: function () { throw { get code() { for (;;) {} } }; } };").error?.message).toBe(
      "returned value cannot be stored: [object Object]",
    );
  });
});

describe("runScript on a script that tampers with what the runner uses to describe a throw", () => {
  // The runner gets through each of these without spending the budget; 300 ms ran out on a busy machine.
  const run = (source: string) => runScript({ name: "tamper", source }, {}, createVisitorState(), roomy);

  it("does not use the script's array iterator", () => {
    // A hanging iterator hung the runner; a throwing one made runScript throw.
    expect(run("Array.prototype[Symbol.iterator] = function () { for (;;) {} }; throw new Error('a');").error?.message).toBe("a");
    expect(run("Array.prototype[Symbol.iterator] = function () { throw 2; }; throw new Error('b');").error?.message).toBe("b");
  });

  it("does not throw when the script took the name it used to put the value on the global", () => {
    for (const writable of [false, true]) {
      const define = `Object.defineProperty(globalThis, '__tpsThrown', { value: 0, writable: ${writable}, configurable: false });`;
      expect(run(`${define} throw new Error('c');`).error?.message).toBe("c");
    }
  });

  it("does not throw when a getter of the thrown value pins the value's slot on the global", () => {
    const pin = "var k = Object.keys(globalThis).filter(function (n) { return n.indexOf('__tps_') === 0; }); Object.defineProperty(globalThis, k[0], { configurable: false }); return 'd';";
    expect(run(`throw { get message() { ${pin} } };`).error?.message).toBe("d");
  });
});

describe("runScript on a script that pins the runner's slots on its global", () => {
  // The body's own slot and storable's two are on the global while the script runs.
  const pinAll = "Object.keys(globalThis).filter(function (n) { return n.indexOf('__tps_') === 0; }).forEach(function (k) { Object.defineProperty(globalThis, k, { configurable: false }); });";

  it("keeps the result of a script that pins the slot holding its body", () => {
    const r = runScript({ name: "pin", source: `${pinAll} return 'kept';` }, {}, createVisitorState(), roomy);
    expect(r.error).toBeUndefined();
    expect(r.value).toBe("kept");
  });

  it("reports a time-out, not the runner's delete, when a script pins its slot and loops", () => {
    const r = runScript({ name: "pin", source: `${pinAll} for (;;) {}` }, {}, createVisitorState(), { timeoutMs: 50 });
    expect(r.error?.message).toBe("Script execution timed out after 50ms");
  });

  it("stores the value when its toJSON pins the slots that hold it", () => {
    const r = runScript({ name: "pin", source: `return { a: 1, toJSON: function () { ${pinAll} return { a: 1 }; } };` }, {}, createVisitorState(), roomy);
    expect(r.error).toBeUndefined();
    expect(r.value).toEqual({ a: 1 });
  });
});

describe("runScript return values", () => {
  // Generous, so a busy machine does not turn a refusal into a timeout; the hanging cases pass 1 s.
  const run = (source: string, timeoutMs = roomy.timeoutMs) => {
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

  it("refuses a string or array over Target's hard limit of 2,048 characters", () => {
    const limit = /Target disables a script whose return value is over 2,048 characters/;
    refused("return new Array(2050).join('x');", new RegExp(`${limit.source}; this one is 2,049$`));
    refused("return [new Array(1025).join('x'), new Array(1026).join('y')];", /array's values together are 2,049$/);
    expect(run("return new Array(2049).join('x');").result.value).toHaveLength(2048);
    expect(run("return [new Array(1025).join('x'), new Array(1025).join('y')];").result.value).toHaveLength(2);
  });

  it("keeps a value over Adobe's recommended 256 characters and adds an info note", () => {
    const note = "Adobe recommends a return value of no more than 256 characters, for performance;";
    expect(run("return new Array(257).join('x');").result.notes).toBeUndefined();
    expect(run("return ['a', 1];").result.notes).toBeUndefined();
    const long = run("return new Array(258).join('x');");
    expect(long.result.error).toBeUndefined();
    expect(long.result.value).toHaveLength(257);
    expect(long.state.attributes.bad).toHaveLength(257);
    expect(long.result.notes).toEqual([`${note} this one is 257`]);
    const array = run("return [new Array(129).join('x'), new Array(130).join('y')];");
    expect(array.result.notes).toEqual([`${note} the array's values together are 257`]);
    // Over 2,048 it is an error, not a note.
    expect(run("return new Array(2050).join('x');").result.notes).toBeUndefined();
  });

  it("refuses a value whose toJSON throws", () => {
    refused("return { toJSON: function () { throw new Error('nope'); } };", /nope/);
    refused("return [1, { toJSON: function () { throw 'plain'; } }];", /plain/);
  });

  it("stops a getter or toJSON that never returns", () => {
    // The getter spends the budget; 1 s lets the body finish first on a busy machine.
    refused("return { get x() { for (;;) {} } };", /timed out/i, 1_000);
    refused("return { toJSON: function () { while (true) {} } };", /timed out/i, 1_000);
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
    refused("return new Proxy({}, { ownKeys: function () { for (;;) {} } });", /timed out/i, 1_000);
    refused("var p = Proxy.revocable({}, {}); p.revoke(); return p.proxy;", /revoked/i);
  });

  it("stores or refuses a very deep object, without throwing to the caller", () => {
    // Node 22 and 24 overflow the stack in JSON.stringify at this depth; Node 26 does not.
    // About 0.5 s on a busy Mac and over 2 s on a loaded Linux VM; nothing here spends the budget.
    const { result, state } = run("var o = {}; for (var i = 0; i < 1e5; i++) o = { o: o }; return o;", 10_000);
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

/**
 * Fails the test if a rejection from a script reaches the process; under Node's default
 * mode that would crash a library caller. Vitest's own listener is set aside meanwhile,
 * because it reads the rejected value, and a hostile value could hang it.
 */
function noLeakedRejections() {
  let leaked = 0;
  let others: NodeJS.UnhandledRejectionListener[] = [];
  const listener = () => {
    leaked += 1;
  };
  beforeEach(() => {
    leaked = 0;
    others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", listener);
  });
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off("unhandledRejection", listener);
    for (const other of others) process.on("unhandledRejection", other);
    expect(leaked, "rejections that reached the process").toBe(0);
  });
}

describe("runScript promises a script leaves rejected", () => {
  noLeakedRejections();

  const run = (source: string, timeoutMs = roomy.timeoutMs) => {
    const state = createVisitorState({ late: "keep" });
    return { result: runScript({ name: "late", source }, {}, state, { timeoutMs }), state };
  };

  it("reports one as an error result that names the script, and keeps the old attribute", () => {
    const { result, state } = run("Promise.reject(new Error('gone')); return 1;");
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.name).toBe("UnhandledPromiseRejection");
    expect(result.error?.message).toBe('script "late" left a promise rejected that nothing handled: gone');
    expect(result.value).toBeUndefined();
    expect(state.attributes.late).toBe("keep");
  });

  it("catches rejections from async functions, derived promises and Promise.all", () => {
    expect(run("(async function () { throw 'async'; })();").result.error?.message).toMatch(/: async$/);
    expect(run("Promise.reject(1).then(function () {});").result.error?.message).toMatch(/rejected that nothing handled: 1$/);
    expect(run("Promise.all([Promise.reject(2)]);").result.error?.message).toMatch(/: 2$/);
    expect(run("Promise.reject(1); Promise.reject(2);").result.error?.message).toBe('script "late" left 2 promises rejected that nothing handled; the first: 1');
  });

  it("leaves handled rejections and pending promises alone", () => {
    for (const source of [
      "Promise.reject(1).catch(function () {}); return 1;",
      "(async function () { try { await Promise.reject(1); } catch (e) {} })(); return 1;",
      "Promise.all([Promise.reject(1)]).then(null, function () {}); return 1;",
      "var p = Promise.reject(1); Promise.resolve().then(function () { p.catch(function () {}); }); return 1;",
      "new Promise(function () {}); return 1;",
    ]) {
      const { result } = run(source);
      expect(result.error, source).toBeUndefined();
      expect(result.value, source).toBe(1);
    }
  });

  it("does not hang on a rejection reason that cannot be read", () => {
    // The getter spends the budget; 1 s lets the body finish first on a busy machine.
    const { result } = run("Promise.reject({ get message() { for (;;) {} } }); return 1;", 1_000);
    expect(result.error?.message).toBe('script "late" left a promise rejected that nothing handled: Script threw a value that cannot be read as text');
  });

  it("names a reason that is a primitive without the script's help", () => {
    // String is the script's to replace; a number, string, boolean, bigint or symbol reads the
    // same in this realm, so its text needs no call into the script and no budget left.
    const { result } = run("String = function () { for (;;) {} }; Promise.reject(7); Promise.reject(Symbol('s')); return 1;");
    expect(result.error?.message).toBe('script "late" left 2 promises rejected that nothing handled; the first: 7');
  });

  it("keeps a thrown error first and still absorbs the rejection", () => {
    expect(run("Promise.reject(1); throw new Error('first');").result.error?.message).toBe("first");
  });

  it("absorbs a rejection left by a script that ran out of time", () => {
    expect(run("Promise.reject(1); for (;;) {}", 100).result.error?.message).toMatch(/timed out/i);
  });

  it("handles a rejection even when the script hid Promise's constructor behind a getter", () => {
    const { result } = run("Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); Promise.reject(1); return 1;");
    expect(result.error?.message).toMatch(/rejected that nothing handled: 1$/);
  });

  it("catches a rejection left by a toJSON while the result is stored", () => {
    const { result } = run("return { toJSON: function () { Promise.reject('json'); return 1; } };");
    expect(result.error?.message).toMatch(/rejected that nothing handled: json$/);
  });
});

describe("runScript on a frozen promise with a constructor getter that never returns", () => {
  it("fails on time instead of hanging, and the one promise it could not handle reaches the process", async () => {
    const others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    let leaked = 0;
    process.on("unhandledRejection", () => (leaked += 1));
    try {
      const source = "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); return 1;";
      const state = createVisitorState({ frozen: "keep" });
      // The getter spends the budget; 1 s lets the body freeze the promise first on a busy machine.
      const result = runScript({ name: "frozen", source }, {}, state, { timeoutMs: 1_000 });
      expect(result.error?.message).toBe("Script execution timed out after 1000ms");
      expect(state.attributes.frozen).toBe("keep");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(leaked).toBe(1);
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const other of others) process.on("unhandledRejection", other);
    }
  });
});

describe("runScript on a frozen promise with a constructor getter that throws", () => {
  it("fails the run instead of reporting success, and that promise reaches the process", async () => {
    const others = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    let leaked = 0;
    process.on("unhandledRejection", () => (leaked += 1));
    try {
      const source = "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { throw 2; } }); return 1;";
      const state = createVisitorState({ frozen: "keep" });
      const result = runScript({ name: "frozen", source }, {}, state, { timeoutMs: 2_000 });
      expect(result.error?.message).toBe(
        'script "frozen" left a promise the runner could not handle, because looking up its constructor threw; if it was rejected, that reaches the process',
      );
      expect(result.value).toBeUndefined();
      expect(state.attributes.frozen).toBe("keep");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(leaked).toBe(1);
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const other of others) process.on("unhandledRejection", other);
    }
  });
});

describe("runScript time budget", () => {
  noLeakedRejections();
  // Spend 300 ms of a 1 s budget in the body, then hang in the next stage. With one budget that
  // stage gets what is left, at most 700 ms; with a budget per stage (the old behaviour) it got
  // the whole 1 s again. The limits Node is given are checked, not the run's time, which a busy
  // machine stretches; the 700 ms left after the body are its room to pause there.
  const busy = "var t = Date.now(); while (Date.now() - t < 300) {}";
  const run = (source: string) => {
    const limits: number[] = [];
    const original = vm.runInContext;
    const spy = vi.spyOn(vm, "runInContext").mockImplementation((code, context, options) => {
      if (typeof options === "object" && options.timeout !== undefined) limits.push(options.timeout);
      return original(code, context, options);
    });
    try {
      return { r: runScript({ name: "slow", source: `${busy}\n${source}` }, {}, createVisitorState(), { timeoutMs: 1_000 }), limits };
    } finally {
      spy.mockRestore();
    }
  };
  const oneBudget = (limits: number[]) => {
    // The body first, then at least one more step.
    expect(limits.length).toBeGreaterThan(1);
    expect(limits[limits.length - 1]).toBeLessThanOrEqual(700);
  };

  it("counts reading the return value against the same budget", () => {
    const { r, limits } = run("return { toJSON: function () { for (;;) {} } };");
    expect(r.error?.message).toBe("returned value cannot be stored: Script execution timed out after 1000ms");
    oneBudget(limits);
  });

  it("counts describing a thrown value against the same budget", () => {
    const { r, limits } = run("throw { get message() { for (;;) {} } };");
    expect(r.error?.message).toBe("Script threw a value that cannot be read as text");
    oneBudget(limits);
  });

  it("counts reading a rejection reason against the same budget", () => {
    const { r, limits } = run("Promise.reject({ get message() { for (;;) {} } });");
    expect(r.error?.message).toMatch(/cannot be read as text$/);
    oneBudget(limits);
  });

  it("does not count the runner's own setup against the script", () => {
    // Putting the sandbox objects in a fresh context can be slow on a busy machine; the
    // script still gets its whole budget. Slow that step down past the whole budget, nothing
    // else; 1 s gives the body room on a busy machine.
    const budget = 1_000;
    const run = vm.runInContext;
    const spy = vi.spyOn(vm, "runInContext").mockImplementation((code, ...rest) => {
      const out = run(code, ...rest);
      if (code.startsWith("[JSON.stringify,")) {
        const t = performance.now();
        while (performance.now() - t < budget + 100) {}
      }
      return out;
    });
    try {
      const r = runScript({ name: "quick", source: "return 1;" }, {}, createVisitorState(), { timeoutMs: budget });
      expect(spy).toHaveBeenCalled();
      expect(r.error).toBeUndefined();
      expect(r.value).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("runs a script on Node's longest vm time-out", () => {
    const r = runScript({ name: "long", source: "Promise.reject(0).catch(function () {}); return 1;" }, {}, createVisitorState(), { timeoutMs: 4_294_967_295 });
    expect(r.error).toBeUndefined();
    expect(r.value).toBe(1);
  });

  it("refuses a budget that is not a whole number of milliseconds from 1 to 4294967295, as --timeout does", () => {
    const state = createVisitorState();
    for (const timeoutMs of [Number.NaN, 0, -3, 1.5, 4_294_967_296, 1e10, Infinity, "100" as unknown as number]) {
      expect(() => runScript({ name: "t", source: "return 1;" }, {}, state, { timeoutMs }), String(timeoutMs)).toThrow(
        new RangeError(`timeoutMs needs a whole number of milliseconds from 1 to 4294967295, got ${String(timeoutMs)}`),
      );
    }
    expect(state.attributes.t).toBeUndefined();
    expect(runScript({ name: "t", source: "return 1;" }, {}, state, { timeoutMs: 1_000 }).value).toBe(1);
  });

  it("names the whole budget in the timeout message", () => {
    expect(runScript({ name: "loop", source: "for (;;) {}" }, {}, createVisitorState(), { timeoutMs: 30 }).error?.message).toBe(
      "Script execution timed out after 30ms",
    );
  });
});

describe("runScript error messages", () => {
  const message = (source: string) => runScript({ name: "m", source }, {}, createVisitorState(), { timeoutMs: 2_000 }).error?.message;

  it("puts the circular-object message on one line", () => {
    const m = message("var o = {}; o.self = o; return o;");
    expect(m).not.toMatch(/\n/);
    expect(m).toMatch(/^returned value cannot be stored: Converting circular structure to JSON --> starting at object with constructor 'Object' --- property 'self' closes the circle$/);
  });

  it("puts a script's own multi-line message on one line", () => {
    expect(message("throw new Error('first\\n   second\\r\\nthird');")).toBe("first second third");
    expect(message("throw 'a\\nb';")).toBe("a b");
  });
});

describe("runScript sandbox escapes through constructors", () => {
  // Each path hands the script an object of the runner's realm, whose constructor's
  // constructor is that realm's Function and so returns the host's `process`.
  const reach = (path: string) => `try { return typeof ${path}.constructor('return process')(); } catch (e) { return 'blocked: ' + e.message; }`;
  const run = (source: string, state = createVisitorState({ stored: { x: 1 } })) =>
    runScript({ name: "escape", source }, { mbox: { name: "m" }, user: { categoryAffinities: ["a"] } }, state, roomy);

  it.each([
    ["mbox.constructor"],
    ["mbox.param.constructor"],
    ["page.constructor"],
    ["page.param.constructor"],
    ["profile.get.constructor"],
    ["profile.geolocation.constructor"],
    ["user.categoryAffinities.constructor"],
    ["user.get('stored').constructor"],
    ["crs.get.constructor"],
    ["console.constructor"],
    ["console.log.constructor"],
    ["this.constructor"],
    ["globalThis.constructor"],
    ["Object.getPrototypeOf(globalThis).constructor"],
    ["Object.getPrototypeOf(mbox).constructor"],
  ])("cannot reach the host process through %s", (path) => {
    const r = run(reach(path));
    expect(r.error).toBeUndefined();
    expect(r.value).toBe("blocked: process is not defined");
  });

  it("cannot reach it through an error the runner's own code threw", () => {
    const r = run(`try { user.get(); return 'no throw'; } catch (e) { ${reach("e.constructor")} }`);
    expect(r.value).toBe("blocked: process is not defined");
  });

  it("cannot reach it through what toJSON finds on the global while the result is stored", () => {
    const r = run(`return { toJSON: function () {
      var names = Object.getOwnPropertyNames(globalThis), out = [];
      for (var i = 0; i < names.length; i++) {
        var v = globalThis[names[i]];
        try { if (v !== null && v !== undefined) out.push(typeof v.constructor.constructor('return process')()); } catch (e) { out.push('blocked'); }
      }
      return out.indexOf('object') < 0 ? 'blocked' : 'escaped';
    } };`);
    expect(r.value).toBe("blocked");
  });

  it("cannot reach it through the global while its promises are settled", () => {
    const state = createVisitorState();
    const r = run(
      `var p = Promise.reject(1); Object.freeze(p);
      Object.defineProperty(Promise.prototype, 'constructor', { get: function () {
        var names = Object.getOwnPropertyNames(globalThis);
        for (var i = 0; i < names.length; i++) {
          var v = globalThis[names[i]];
          try { if (v !== null && v !== undefined && typeof v.constructor.constructor('return process')() === 'object') user.setLocal('escaped', names[i]); } catch (e) {}
        }
        return undefined;
      } });
      return 1;`,
      state,
    );
    expect(r.error?.message).toMatch(/rejected that nothing handled: 1$/);
    expect(state.locals.escape?.escaped).toBeUndefined();
  });

  it("still keeps the API working: values, methods, locals and stored attributes", () => {
    const state = createVisitorState({ stored: { x: 1 } });
    const r = run("user.setLocal('k', [1]); return [mbox.name, mbox.param(1), user.get('stored').x, user.getLocal('k')[0], user.header({}), Object.isFrozen(profile.geolocation)].join('|');", state);
    expect(r.value).toBe("m||1|1||true");
  });
});

// Each source closes the runner's old wrapper `(function () { try { return [false, (function () {`
// + source + `})()]; } catch (e) { return [true, e]; } })()` early, so the runner read what the
// script chose as its [thrown, value] pair, with no time limit: each of these hung runScript.
const close = "})()]; } catch (e) {} })(); ";
const reopen = " || (function () { try { return [false, (function () {";
const wrapperBreakouts: Record<string, string> = {
  "a getter on 0 that never returns": `${close}({ get 0() { for (;;) {} } })${reopen}`,
  "a getter on 1 that never returns": `${close}({ 0: false, get 1() { for (;;) {} } })${reopen}`,
  "a Proxy whose trap never returns": `${close}new Proxy({}, { get: function () { for (;;) {} } })${reopen}`,
  "a thrown stack getter that never returns": `${close}throw { get stack() { for (;;) {} } }; (function () { try { return [false, (function () {`,
  "a thrown Proxy whose trap never returns": `${close}throw new Proxy({}, { get: function () { for (;;) {} } }); (function () { try { return [false, (function () {`,
  "a forged value that skips the script": `${close}[false, 42]${reopen}`,
};

describe("runScript on a script that closes the runner's wrapper", () => {
  it("fails each one with a SyntaxError instead of hanging", () => {
    // In a child process, so a regression fails on the time limit instead of hanging Vitest:
    // a host-side loop cannot be interrupted from the same thread.
    const child = `import { runScript } from "./src/run.ts";
import { createVisitorState } from "./src/user.ts";
const sources = JSON.parse(process.argv[1]);
const out = {};
for (const [k, source] of Object.entries(sources)) {
  const r = runScript({ name: "p", source }, {}, createVisitorState(), { timeoutMs: 2000 });
  out[k] = [r.error?.name, r.value];
}
console.log(JSON.stringify(out));`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, JSON.stringify(wrapperBreakouts)], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 45_000,
    });
    expect(result.error, "the child hung").toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const want = Object.fromEntries(Object.keys(wrapperBreakouts).map((k) => [k, ["SyntaxError", null]]));
    expect(JSON.parse(result.stdout)).toEqual(want);
  }, 60_000);

  it("keeps a script's own line numbers in its stack", () => {
    const r = runScript({ name: "lines", source: "var a = 1;\nvar b = 2;\nthrow new Error('third');" }, {}, createVisitorState(), roomy);
    expect(r.error?.message).toBe("third");
    expect(r.error?.stack).toMatch(/lines\.js:3:/);
  });
});

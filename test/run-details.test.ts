import { spawnSync } from "node:child_process";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { runScript, scriptWatch, type RequestInput, type RunResult } from "../src/run.js";
import { createVisitorState } from "../src/user.js";
import { roomy } from "./helpers.js";
const run = (source: string, request: RequestInput = {}, state = createVisitorState()) => runScript({ name: "s", source }, request, state, roomy);

/** Runs with process-level unhandled rejections counted instead of reported, and returns the count. */
async function countingLeaks(body: () => void): Promise<number> {
  const others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  let leaked = 0;
  process.on("unhandledRejection", () => (leaked += 1));
  try {
    body();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return leaked;
  } finally {
    process.removeAllListeners("unhandledRejection");
    for (const other of others) process.on("unhandledRejection", other);
  }
}

/**
 * The time limit of each step settle runs: pin, mark (the pinned promises, then the rest) and
 * drain, in order; the first `count`. With `pauseAfterPin` the runner's own code waits out the
 * whole budget after pinning, as a paused machine would.
 */
function stepTimeouts(
  source: string,
  timeoutMs: number,
  { pauseAfterPin = false, count = 3 } = {},
): { result: RunResult; steps: [string, number | undefined][] } {
  const original = vm.Script.prototype.runInContext;
  const steps: [string, number | undefined][] = [];
  const spy = vi.spyOn(vm.Script.prototype, "runInContext").mockImplementation(function (this: vm.Script, context, options) {
    const call = (context as { call?: unknown[] }).call;
    const timeout = typeof options === "object" ? options.timeout : undefined;
    if (Array.isArray(call)) steps.push([call[5] === true ? "pin" : "mark", timeout]);
    else if (steps.length > 0) steps.push(["drain", timeout]);
    const out = original.call(this, context, options);
    if (pauseAfterPin && steps.length === 1) {
      const t = Date.now();
      while (Date.now() - t < timeoutMs + 50) {}
    }
    return out;
  });
  try {
    // Whatever runs after settle's steps (describing a reason) is not settle's.
    return { result: runScript({ name: "s", source }, {}, createVisitorState(), { timeoutMs }), steps: steps.slice(0, count) };
  } finally {
    spy.mockRestore();
  }
}

describe("runScript request details", () => {
  it("takes only mbox params named profile.<name> as profile params", () => {
    const r = run("return [profile.param('tier'), profile.param('favoriteColor'), profile.param(''), profile.param('profile.tier')];", {
      mbox: { name: "home", params: { "profile.tier": "gold", favoriteColor: "red", "profile.": "x" } },
    });
    expect(r.value).toEqual(["gold", null, null, null]);
    // and keeps nothing else as a profile param for later requests
    const state = createVisitorState();
    runScript({ name: "s", source: "return 1;" }, { mbox: { params: { "profile.tier": "gold", favoriteColor: "red", "profile.": "x" } } }, state, roomy);
    expect({ ...state.profileParams }).toEqual({ tier: "gold" });
  });

  it("gives the script the real clock when the request pins none", () => {
    const before = Date.now();
    const r = run("return [Date.now(), new Date().getTime()];");
    const after = Date.now();
    for (const t of r.value as number[]) {
      expect(t).toBeGreaterThanOrEqual(before);
      expect(t).toBeLessThanOrEqual(after);
    }
  });

  it("hands the script a copy of a stored object with no prototype, made in its own context", () => {
    const state = createVisitorState({ cfg: Object.assign(Object.create(null), { a: 1 }) });
    const r = run("var c = user.get('cfg'); return [c.a, Object.getPrototypeOf(c) === Object.prototype];", {}, state);
    expect(r.value).toEqual([1, true]);
  });

  it("takes 1 ms as the smallest time budget", () => {
    expect(() => runScript({ name: "s", source: "return 1;" }, {}, createVisitorState(), { timeoutMs: 1 })).not.toThrow();
  });
});

describe("runScript errors", () => {
  it("trims a thrown message and keeps a stack for a thrown string", () => {
    expect(run("throw new Error('  boom\\n');").error?.message).toBe("boom");
    const plain = run("throw 'plain';").error;
    expect(plain?.message).toBe("plain");
    expect(typeof plain?.stack).toBe("string");
  });

  it("marks a time-out with Node's code", () => {
    const r = runScript({ name: "s", source: "for (;;) {}" }, {}, createVisitorState(), { timeoutMs: 50 });
    expect(r.error).toMatchObject({ message: "Script execution timed out after 50ms", code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
  });

  it("keeps the reason a value cannot be stored as the error's cause", () => {
    const r = run("return BigInt(1);");
    expect(r.error?.message).toBe("returned value cannot be stored: a BigInt is not JSON data");
    expect(r.error?.cause).toBeInstanceOf(TypeError);
    expect((r.error?.cause as Error).message).toBe("a BigInt is not JSON data");
  });

  it("keeps the first rejection reason as the cause of a left-rejected error", () => {
    const r = run("Promise.reject(new Error('gone')); return 1;");
    expect((r.error?.cause as Error).message).toBe("gone");
  });

  it("stores the result through names the script cannot have trapped", () => {
    const trap = "function () { return '\"trapped\"'; }";
    const source = ["", "f", "v"].map((k) => `Object.defineProperty(globalThis, '${k}', { value: ${trap}, writable: false, configurable: false });`).join(" ");
    expect(run(`${source} return { a: 1 };`)).toMatchObject({ value: { a: 1 } });
  });
});

describe("runScript return size", () => {
  it("measures an array's objects by their JSON", () => {
    const r = run("return [{ k: new Array(2100).join('x') }];");
    expect(r.error?.message).toBe(
      "returned value cannot be stored: Target disables a script whose return value is over 2,048 characters; the array's values together are 2,107",
    );
  });

  it("groups the thousands of a big size", () => {
    expect(run("return new Array(12346).join('x');").error?.message).toMatch(/this one is 12,345$/);
    // A 1.2 MB string to build and measure: 0.25 s on a busy Mac, over 2 s in a loaded Linux VM.
    // The run never spends its budget, so a big one costs nothing.
    const big = runScript({ name: "s", source: "return new Array(1234568).join('x');" }, {}, createVisitorState(), { timeoutMs: 10_000 });
    expect(big.error?.message).toMatch(/this one is 1,234,567$/);
  });
});

describe("runScript promise handling under the budget", () => {
  // A frozen rejected promise whose prototype's constructor getter hands `then` a species
  // that queues a job which never ends, in the script's own context.
  const trap =
    "var p = Promise.reject(1); Object.freeze(p);" +
    "var queued = false;" +
    "function S(ex) { if (!queued) { queued = true; Promise.resolve().then(function () { for (;;) {} }); } return new Promise(ex); }" +
    "var C = {}; C[Symbol.species] = S;" +
    "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { return C; } });";

  it("runs a job queued while it handles a rejection under the budget, not forever", () => {
    const r = runScript({ name: "s", source: `${trap} return 1;` }, {}, createVisitorState(), { timeoutMs: 300 });
    expect(r.error?.message).toBe("Script execution timed out after 300ms");
  });

  it("runs none of those jobs once the script has failed", () => {
    const r = runScript({ name: "s", source: `${trap} throw new Error('first');` }, {}, createVisitorState(), roomy);
    expect(r.error?.message).toBe("first");
    expect(r.durationMs).toBeLessThan(1_000);
  });

  // A frozen fulfilled promise: the runner cannot pin its constructor, so script code runs
  // while it marks the promises (a getter) or drains the queue (a job the species queued).
  const spin = (ms: number) => `var t = Date.now(); while (Date.now() - t < ${ms}) {}`;
  const unpinned = (getterMs: number, jobMs: number) =>
    "var p = Promise.resolve(1); Object.freeze(p); var queued = false;" +
    `function S(ex) { if (!queued) { queued = true; Promise.resolve().then(function () { ${spin(jobMs)} }); } return new Promise(ex); }` +
    `var C = {}; C[Symbol.species] = S; Object.defineProperty(Promise.prototype, 'constructor', { get: function () { ${spin(getterMs)} return C; } });`;
  const overruns: [string, string][] = [
    [
      "a constructor getter",
      `var p = Promise.resolve(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { ${spin(200)} return Promise; } });`,
    ],
    ["a job its species queued", unpinned(0, 200)],
    // The getter runs twice, once for the frozen promise and once inside S.
    ["both", unpinned(110, 200)],
    // No getter: a data constructor whose species `then` calls, on a promise that is sealed,
    // only made non-extensible, or given an own constructor that cannot be replaced.
    ...[
      ["sealed", "Object.seal(p); Promise.prototype.constructor = C;"],
      ["not extensible", "Object.preventExtensions(p); Promise.prototype.constructor = C;"],
      ["with its own constructor that cannot be replaced", "Object.defineProperty(p, 'constructor', { value: C });"],
    ].map(([how, make]): [string, string] => [
      `a species constructor, ${how}`,
      `var p = Promise.resolve(1); function S(ex) { ${spin(200)} return new Promise(ex); } var C = {}; C[Symbol.species] = S; ${make}`,
    ]),
  ];

  for (const [what, source] of overruns) {
    it(`times out a run whose own code went over the budget while its promises were handled: ${what}`, () => {
      const state = createVisitorState();
      const r = runScript({ name: "s", source: `${source} return 'kept';` }, {}, state, { timeoutMs: 100 });
      expect(r.error?.message).toBe("Script execution timed out after 100ms");
      expect(r.value).toBeUndefined();
      expect(state.attributes.s).toBeUndefined();
    });
  }

  // Pinning a constructor reads the descriptor's fields, inherited ones too.
  for (const field of ["enumerable", "writable", "get", "set"]) {
    it(`reads no ${field} the script put on Object.prototype while it pins constructors`, () => {
      const state = createVisitorState();
      const source = `Promise.resolve(1); Promise.reject(2).catch(function () {}); Object.defineProperty(Object.prototype, '${field}', { get: function () { for (;;) {} } }); return 'kept';`;
      // The getter never returns, so any budget catches it; 1 s keeps a busy machine from failing the body.
      const r = runScript({ name: "s", source }, {}, state, { timeoutMs: 1_000 });
      expect(r.error).toBeUndefined();
      expect(state.attributes.s).toBe("kept");
    });
  }

  it("keeps the value when that code stays inside the budget", () => {
    const state = createVisitorState();
    const r = runScript({ name: "s", source: `${unpinned(10, 20)} return 'kept';` }, {}, state, { timeoutMs: 1_000 });
    expect(r.error).toBeUndefined();
    expect(state.attributes.s).toBe("kept");
  });

  it("counts the promises it could not handle", async () => {
    const source =
      "var p = Promise.reject(1), q = Promise.reject(2); Object.freeze(p); Object.freeze(q);" +
      "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { throw 0; } }); return 1;";
    let r: ReturnType<typeof runScript> | undefined;
    expect(await countingLeaks(() => (r = run(source)))).toBe(2);
    expect(r?.error?.message).toMatch(/^script "s" left 2 promises the runner could not handle/);
  });

  it("gives a constructor getter that never returns what is left of the budget when that is over 250 ms", async () => {
    const source =
      "var t = Date.now(); while (Date.now() - t < 300) {}" +
      "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); return 1;";
    let out: ReturnType<typeof stepTimeouts> | undefined;
    // That one promise is not handled and reaches the process (docs/runner-limits.md).
    // The body spins 300 ms of the 1 s budget, so up to 700 ms are left, and a busy machine has
    // that much room to pause before the promise is frozen.
    expect(await countingLeaks(() => (out = stepTimeouts(source, 1_000)))).toBe(1);
    expect(out?.result.error?.message).toBe("Script execution timed out after 1000ms");
    // The limit marking got, not the run's time: a paused machine makes that longer, not this.
    expect(out?.steps.map(([step]) => step)).toEqual(["pin", "mark"]);
    expect(out?.steps[1][1]).toBeLessThanOrEqual(700);
  });
});

describe("runScript on a promise it cannot mark handled", () => {
  // The family docs/runner-limits.md describes: a rejected promise the script made
  // non-extensible or gave an own constructor that is not configurable, whose constructor or
  // species lookup throws or gives no constructor.
  const getterThrows = "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { throw 0; } });";
  const cases: [string, string][] = [
    ["frozen, a constructor getter that throws", `var p = Promise.reject(1); Object.freeze(p); ${getterThrows}`],
    ["sealed, a constructor getter that throws", `var p = Promise.reject(1); Object.seal(p); ${getterThrows}`],
    ["not extensible, a constructor getter that throws", `var p = Promise.reject(1); Object.preventExtensions(p); ${getterThrows}`],
    ["frozen, a constructor that is a number", "var p = Promise.reject(1); Object.freeze(p); Promise.prototype.constructor = 5;"],
    ["frozen with its own constructor that is a number", "var p = Promise.reject(1); p.constructor = 5; Object.freeze(p);"],
    [
      "frozen, a species getter that throws",
      "var p = Promise.reject(1); Object.freeze(p); var C = {}; Object.defineProperty(C, Symbol.species, { get: function () { throw 0; } }); Promise.prototype.constructor = C;",
    ],
    ["an own constructor that is a number and not configurable", "var p = Promise.reject(1); Object.defineProperty(p, 'constructor', { value: 5 });"],
    ["an own constructor getter that throws and is not configurable", "var p = Promise.reject(1); Object.defineProperty(p, 'constructor', { get: function () { throw 0; } });"],
    ["frozen, a species that is not a constructor", "var p = Promise.reject(1); Object.freeze(p); var C = {}; C[Symbol.species] = 5; Promise.prototype.constructor = C;"],
  ];

  it("still handles a frozen promise when nothing hides its constructor", async () => {
    let r: ReturnType<typeof runScript> | undefined;
    expect(await countingLeaks(() => (r = run("var p = Promise.reject(1); Object.freeze(p); return 1;")))).toBe(0);
    expect(r?.error?.message).toBe('script "s" left a promise rejected that nothing handled: 1');
  });

  for (const [what, source] of cases) {
    it(`fails the run and leaks that one rejection: ${what}`, async () => {
      let r: ReturnType<typeof runScript> | undefined;
      expect(await countingLeaks(() => (r = run(`${source} return 1;`)))).toBe(1);
      expect(r?.error?.message).toMatch(/^script "s" left a promise the runner could not handle/);
    });
  }
});

describe("runScript promise handling after a time-out", () => {
  // The run is already out of time when its promises are handled. A getter that takes
  // 60 ms stands in for a machine so busy that handling them takes that long; the
  // rejection must still be handled and not reach the process.
  const slowGetter =
    "var p = Promise.reject(1); Object.freeze(p);" +
    "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { var t = Date.now(); while (Date.now() - t < 60) {} return Promise; } });";

  it("still handles what the script left rejected when that is slow", async () => {
    let r: ReturnType<typeof runScript> | undefined;
    expect(await countingLeaks(() => (r = runScript({ name: "s", source: `${slowGetter} for (;;) {}` }, {}, createVisitorState(), { timeoutMs: 100 })))).toBe(0);
    expect(r?.error?.message).toBe("Script execution timed out after 100ms");
  });

  it("pins, marks and drains with no time limit when every constructor took the pin", () => {
    const { result, steps } = stepTimeouts("Promise.reject(new Error('gone')); return 1;", roomy.timeoutMs);
    // Not the reason: describing it gets what is left of the budget, which a busy machine can use up.
    expect(result.error?.message).toMatch(/^script "s" left a promise rejected that nothing handled: /);
    expect(steps).toEqual([
      ["pin", undefined],
      ["mark", undefined],
      ["drain", undefined],
    ]);
  });

  it("gives marking and draining at least 250 ms when a constructor could not be pinned", () => {
    // Only the limits: past the budget, this run times out (the floors are not the script's).
    // The budget is spent by a pause after pinning, not by the body, which 100 ms did not
    // always leave room for on a loaded machine: so both steps get exactly their floor.
    const { steps } = stepTimeouts("var p = Promise.reject(new Error('gone')); Object.freeze(p); return 1;", 1_000, { pauseAfterPin: true });
    expect(steps).toEqual([
      ["pin", undefined],
      ["mark", 250],
      ["drain", 250],
    ]);
  });

  it("marks the pinned promises with no time limit before the ones that could not be pinned", () => {
    // One frozen promise must not put the others under the floor: marking many of them could
    // run out of time part way and leave the rest to reach the process.
    // The budget is spent by a pause after pinning, as in the test above, so the unpinned
    // promise's steps get exactly their floor.
    const source = "Promise.reject(new Error('a')); var p = Promise.reject(new Error('gone')); Object.freeze(p); return 1;";
    const { steps } = stepTimeouts(source, 1_000, { pauseAfterPin: true, count: 4 });
    expect(steps).toEqual([
      ["pin", undefined],
      ["mark", undefined],
      ["mark", 250],
      ["drain", 250],
    ]);
  });

  for (const step of ["mark", "drain"] as const) {
    it(`keeps the value when the process is paused past the budget while it ${step}s`, () => {
      // A wait in the runner's own code, after the step, stands in for a machine pause:
      // no script code runs in it, so the time is not the script's. It is longer than the whole
      // budget, so the run ends past it; 1 s gives the body room to finish first on a busy machine.
      const budget = 1_000;
      const original = vm.Script.prototype.runInContext;
      let marked = false;
      const spy = vi.spyOn(vm.Script.prototype, "runInContext").mockImplementation(function (this: vm.Script, context, options) {
        const marking = Array.isArray((context as { call?: unknown }).call);
        const out = original.call(this, context, options);
        if ((step === "mark" && marking) || (step === "drain" && marked && !marking)) {
          const t = Date.now();
          while (Date.now() - t < budget + 50) {}
        }
        if (marking) marked = true;
        return out;
      });
      const state = createVisitorState();
      try {
        const r = runScript({ name: "s", source: "Promise.resolve(1); return 'kept';" }, {}, state, { timeoutMs: budget });
        expect(r.error).toBeUndefined();
        expect(r.value).toBe("kept");
        expect(r.durationMs).toBeGreaterThan(budget);
      } finally {
        spy.mockRestore();
      }
      expect(state.attributes.s).toBe("kept");
    });
  }

  it("drains nothing after marking ran out of time part way", async () => {
    // The getter never returns, so marking is cut off; draining then could run jobs the script's
    // code queued in it, and the run has timed out anyway. That one promise reaches the process.
    const source =
      "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); return 1;";
    let out: ReturnType<typeof stepTimeouts> | undefined;
    // The getter spends the budget; 1 s lets a busy machine finish the body before it is spent.
    expect(await countingLeaks(() => (out = stepTimeouts(source, 1_000)))).toBe(1);
    expect(out?.result.error?.message).toBe("Script execution timed out after 1000ms");
    expect(out?.steps.map(([step]) => step)).toEqual(["pin", "mark"]);
  });

  it("gives a constructor getter that never returns a bounded time once the budget is spent", async () => {
    const source =
      "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); for (;;) {}";
    let out: ReturnType<typeof stepTimeouts> | undefined;
    // The body spends the budget; 1 s lets a busy machine freeze the promise first.
    expect(await countingLeaks(() => (out = stepTimeouts(source, 1_000)))).toBe(1);
    expect(out?.result.error?.message).toBe("Script execution timed out after 1000ms");
    // With the budget spent, marking gets its floor and no more, however long the run took.
    expect(out?.steps).toEqual([
      ["pin", undefined],
      ["mark", 250],
    ]);
  });
});

describe("runScript promise handling when Node reports a time-out after the step finished", () => {
  // Node's vm watchdog is a timer on a thread of its own. On a busy machine the process
  // can be paused after a step's work is done and before the watchdog is stopped; the
  // timer then fires and Node throws its time-out for work that finished. This stands
  // in for that: the step runs, then Node's time-out error is thrown. Only a promise whose
  // constructor could not be pinned (here a frozen one) gets steps with a time limit, and only
  // a step with a time limit can time out.
  function lateWatchdog(step: "mark" | "drain", source: string): RunResult {
    const original = vm.Script.prototype.runInContext;
    let marked = false;
    let fired = false;
    const spy = vi.spyOn(vm.Script.prototype, "runInContext").mockImplementation(function (this: vm.Script, context, options) {
      const call = (context as { call?: unknown[] }).call;
      const marking = Array.isArray(call) && call[5] === false && typeof options === "object" && options.timeout !== undefined;
      const draining = marked && !Array.isArray(call);
      const out = original.call(this, context, options);
      if (marking) marked = true;
      if (!fired && ((step === "mark" && marking) || (step === "drain" && draining))) {
        fired = true;
        throw Object.assign(new Error("Script execution timed out after 20ms"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
      }
      return out;
    });
    try {
      // The watchdog here is a stand-in, so the budget only has to outlast a busy machine.
      const r = runScript({ name: "s", source }, {}, createVisitorState(), { timeoutMs: 1_000 });
      expect(fired, `the ${step} step ran`).toBe(true);
      return r;
    } finally {
      spy.mockRestore();
    }
  }

  it("keeps the value of a script that finished, after the mark step", () => {
    const r = lateWatchdog("mark", "var p = Promise.resolve(1); Object.freeze(p); new Promise(function () {}); return 1;");
    expect(r.error).toBeUndefined();
    expect(r.value).toBe(1);
  });

  it("reports what the script left rejected, after the mark step", async () => {
    let r: RunResult | undefined;
    expect(await countingLeaks(() => (r = lateWatchdog("mark", "var p = Promise.reject(new Error('gone')); Object.freeze(p); return 1;")))).toBe(0);
    expect(r?.error?.message).toBe('script "s" left a promise rejected that nothing handled: gone');
  });

  it("runs no then the script gave a promise's value after the promise was fulfilled", () => {
    // Handing that value on would queue a job that calls it, behind the runner's own last job.
    const r = run("var o = {}; Promise.resolve(o); o.then = function () { for (;;) {} }; return 1;");
    expect(r.error).toBeUndefined();
    expect(r.value).toBe(1);
    expect(r.durationMs).toBeLessThan(1_000);
  });

  it("keeps the time-out of a drain that may have run the script's own jobs", () => {
    // The script's constructor handled this promise, so its jobs may be queued after ours.
    const source =
      "var p = Promise.resolve(1); Object.freeze(p);" +
      "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { return Promise; } }); return 1;";
    expect(lateWatchdog("drain", source).error?.message).toBe("Script execution timed out after 1000ms");
  });
});

describe("runScript promise handling against a script that tries to run code in it", () => {
  // Every trap is code that never returns. If the runner ran any of it while it handled the
  // promises, the run would time out or, in a step with no time limit, never end; so these
  // run in a child process with a time limit of its own (test/fixtures/run-each.ts).
  const F = "function () { for (;;) {} }";
  const trap = (target: string, key: string) => `Object.defineProperty(${target}, ${key}, { __proto__: null, get: ${F}, configurable: true });`;
  // Promises of each kind the runner handles: fulfilled, pending, rejected and caught, and
  // made by an async function and an async generator left waiting. None of the script's own
  // jobs, which run before the body returns, may pass a trap: that would be the body's time.
  const made =
    "Promise.resolve(1); new Promise(function () {}); Promise.reject(2).catch(function () {});" +
    "var never = { then: function () {} }; (async function () { await never; })();" +
    "var g = (async function* () { await never; })(); g.next(); g.next();";
  const kept: [string, string][] = [
    ["getters for every descriptor field on Object.prototype", ["value", "writable", "get", "set", "enumerable", "configurable"].map((k) => trap("Object.prototype", `'${k}'`)).join("")],
    ["a constructor getter on Promise.prototype", trap("Promise.prototype", "'constructor'")],
    ["a Symbol.species getter on Promise", trap("Promise", "Symbol.species")],
    ["then replaced on Promise.prototype", `Promise.prototype.then = ${F};`],
    ["a then getter on Promise.prototype", trap("Promise.prototype", "'then'")],
    ["a then getter on Object.prototype", trap("Object.prototype", "'then'")],
    ["a thenable fulfilment value", `var o = {}; Promise.resolve(o); o.then = ${F};`],
    ["a thenable rejection reason that is caught", `var o = {}; Promise.reject(o).catch(function () {}); o.then = ${F};`],
    [
      "a Proxy as a promise's prototype",
      `var h = {}; ['get', 'has', 'getOwnPropertyDescriptor', 'defineProperty', 'set', 'getPrototypeOf'].forEach(function (k) { h[k] = ${F}; });` +
        "var p = Promise.resolve(1); Object.setPrototypeOf(p, new Proxy(Promise.prototype, h));",
    ],
    ["index and length setters on Array.prototype", `${trap("Array.prototype", "'0'")}${trap("Array.prototype", "'1'")}${trap("Array.prototype", "'2'")}`],
    [
      "the built-ins the runner calls replaced",
      `Reflect.apply = ${F}; Reflect.defineProperty = ${F}; Object.defineProperty = ${F}; Object.freeze = ${F}; Function.prototype.call = ${F}; Function.prototype.apply = ${F};`,
    ],
    ["the global Promise replaced by a getter", trap("globalThis", "'Promise'")],
    ["Error.prepareStackTrace and Error.stackTraceLimit", `Error.prepareStackTrace = ${F}; ${trap("Error", "'stackTraceLimit'")}`],
    ["Symbol.asyncIterator, toPrimitive and toStringTag getters", `${trap("Object.prototype", "Symbol.asyncIterator")}${trap("Object.prototype", "Symbol.toPrimitive")}${trap("Object.prototype", "Symbol.toStringTag")}`],
    [
      "a Promise subclass with a species and constructor getter",
      `class Q extends Promise { static get [Symbol.species]() { for (;;) {} } } Q.resolve(1); new Q(function () {}); ${trap("Q.prototype", "'constructor'")}`,
    ],
  ];
  const cases: { what: string; source: string; expect: string; withinMs?: number; timeoutMs?: number }[] = [
    ...kept.map(([what, source]) => ({ what, source: `${made} ${source} return 'kept';`, expect: "kept" })),
    // Handling many promises is the runner's work past the budget (each takes a few
    // microseconds, most of it Node's rejection tracking); it must not stop part way and
    // leak the rest to the process. With far more, Node's own list of unhandled rejections
    // overflows while the body runs, whatever the runner does. The body stops making them at
    // 200,000 or after 3 s, whichever comes first, so it always returns inside its 5 s and the
    // time-out comes while the return value is read, in a call of its own: when Node's time
    // limit ends the call that made the rejected promises, a busy machine can make it miss the
    // limit for good (4 to 6 of 10 loaded processes on Linux; docs/runner-limits.md), which no
    // runner can help. Making and handling 200,000 took 3.6 to 20.6 s in one loaded container.
    {
      what: "200,000 rejected promises, then a time-out",
      source: "var t = Date.now(); for (var i = 0; i < 2e5 && Date.now() - t < 3000; i++) Promise.reject(1); return { toJSON: function () { for (;;) {} } };",
      expect: "store timed out",
      withinMs: 20_000,
      timeoutMs: 5_000,
    },
    // A body cut off by its time limit leaves the jobs it queued in the context's queue. Every
    // promise took the pin, so marking has no time limit, and the run failed, so nothing may drain
    // that queue: draining it would run the script's job with no time limit.
    { what: "a job left queued by a body that timed out", source: `Promise.resolve().then(${F}); for (;;) {}`, expect: "timed out" },
    // One promise that cannot be pinned must not take the no-limit marking from the others: the
    // body spends most of its budget, so marking 200,000 promises under what is left would stop
    // part way and leak the rest. Every promise it made is rejected, so a run that finishes in time
    // reports them; whether it times out instead depends on the machine's speed.
    {
      what: "200,000 rejected promises beside one that cannot be pinned",
      source:
        "var t = Date.now(); for (var i = 0; i < 2e5 && Date.now() - t < 1500; i++) Promise.reject(1);" +
        "Object.preventExtensions(Promise.resolve(0)); while (Date.now() - t < 2500) {} return 'kept';",
      expect: "left many rejected or timed out",
      withinMs: 20_000,
      timeoutMs: 3_000,
    },
    // A promise whose constructor cannot be pinned: the runner may run its getter, under a time limit.
    {
      what: "an own constructor getter that cannot be replaced",
      source: `var p = Promise.resolve(1); Object.defineProperty(p, 'constructor', { __proto__: null, get: ${F} }); return 'kept';`,
      expect: "timed out",
    },
    {
      what: "a rejected promise with a Proxy reason whose traps never return",
      source: `var h = {}; ['get', 'has', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'ownKeys'].forEach(function (k) { h[k] = ${F}; }); Promise.reject(new Proxy({}, h)); return 'kept';`,
      expect: "left rejected",
    },
  ];

  it("ends every run, keeps the value when the script finished, and leaks nothing", () => {
    // A trap never returns, so any budget catches it; 500 ms keeps a busy machine from failing a body.
    const input = JSON.stringify(cases.map(({ source, timeoutMs = 500 }) => ({ source, timeoutMs })));
    // The child took 10-14 s on a busy Mac, 30 s with two suites in loaded Linux VMs and 62 s
    // once at VM load 50 (2026-12-17).
    const child = spawnSync(process.execPath, ["--import", "tsx", "test/fixtures/run-each.ts", input], { encoding: "utf8", timeout: 120_000 });
    const last = child.stderr.trim().split("\n").pop() ?? "";
    const stuck = /^case (\d+)$/.exec(last);
    expect(child.signal, `stuck on: ${stuck ? cases[Number(stuck[1])].what : last}`).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    const out = JSON.parse(child.stdout) as { error?: string; stored: unknown; ms: number; leaked: number }[];
    expect(out).toHaveLength(cases.length);
    cases.forEach(({ what, expect: want, withinMs = 2_000 }, i) => {
      const r = out[i];
      if (want === "kept") {
        expect(r.error, what).toBeUndefined();
        expect(r.stored, what).toBe("kept");
      } else if (want === "timed out") {
        expect(r.error, what).toMatch(/^Script execution timed out after \d+ms$/);
      } else if (want === "left many rejected or timed out") {
        expect(r.error, what).toMatch(/^(script "s" left [1-9]\d* promises rejected that nothing handled; the first: 1|Script execution timed out after \d+ms)$/);
      } else if (want === "store timed out") {
        expect(r.error, what).toMatch(/^returned value cannot be stored: Script execution timed out after \d+ms$/);
      } else {
        expect(r.error, what).toMatch(/^script "s" left a promise rejected that nothing handled/);
      }
      expect(r.leaked, what).toBe(0);
      expect(r.ms, what).toBeLessThan(withinMs);
    });
    // Longer than the child's own 120 s, so a stuck child is named instead of a bare test time-out.
  }, 150_000);
});

describe("runScript method results", () => {
  it("gives the script undefined, not null, from a method that returns nothing", () => {
    expect(run("return user.setLocal('a', 1) === undefined;").value).toBe(true);
  });
});

// The command line kills a run whose script outlives a time limit (src/hardstop.ts), so it
// must hear of every call that has one and of no step without: the runner's work after a
// script, which can take seconds after a long budget, has none and must not be cut off.
describe("runScript watcher", () => {
  function watched(source: string, timeoutMs: number): unknown[][] {
    const notes: unknown[][] = [];
    scriptWatch.start = (name, ms) => notes.push(["start", name, ms]);
    scriptWatch.limit = (ms) => notes.push(["limit", ms]);
    scriptWatch.free = () => notes.push(["free"]);
    scriptWatch.end = () => notes.push(["end"]);
    try {
      runScript({ name: "s", source }, {}, createVisitorState(), { timeoutMs });
    } finally {
      for (const key of ["start", "limit", "free", "end"] as const) delete scriptWatch[key];
    }
    return notes;
  }

  // Spends its budget on purpose, so it gets 1 s like the other such cases: on a loaded machine
  // 300 ms could run out before the body starts, and then no call has a limit to tell of.
  it("brackets the body, and nothing after it, when every promise took the pin", () => {
    const notes = watched("for (var i = 0; i < 1e5; i++) Promise.resolve(1); for (;;) {}", 1_000);
    expect(notes).toEqual([["start", "s", 1_000], ["limit", expect.any(Number)], ["free"], ["end"]]);
    expect(notes[1][1] as number).toBeLessThanOrEqual(1_000);
  });

  it("brackets each call that reads the script's values", () => {
    const notes = watched("return { a: 1 };", roomy.timeoutMs);
    expect(notes.map(([n]) => n)).toEqual(["start", "limit", "free", "limit", "free", "end"]);
    for (const [n, ms] of notes) if (n === "limit") expect(ms as number).toBeLessThanOrEqual(roomy.timeoutMs);
  });

  it("brackets marking and draining a promise that could not be pinned, with their floors", () => {
    // The body, marking and draining; the reason, a number, is turned into text outside the context.
    const notes = watched("Object.preventExtensions(Promise.reject(1)); return 1;", roomy.timeoutMs);
    expect(notes.map(([n]) => n)).toEqual(["start", "limit", "free", "limit", "free", "limit", "free", "end"]);
    // Each is told the limit its call gets: at most the budget, and for marking and draining
    // (the second and third) at least their 250 ms floor, which holds on any machine however
    // loaded. A watcher told less than the call gets would kill a healthy child.
    const limits = notes.filter(([n]) => n === "limit").map(([, ms]) => ms as number);
    for (const ms of limits) expect(ms).toBeLessThanOrEqual(roomy.timeoutMs);
    for (const ms of limits.slice(1, 3)) expect(ms).toBeGreaterThanOrEqual(250);
  });
});

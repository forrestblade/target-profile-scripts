import { describe, expect, it } from "vitest";
import { runScript, type RequestInput } from "../src/run.js";
import { createVisitorState } from "../src/user.js";

const roomy = { timeoutMs: 2_000 };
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
    expect(run("return new Array(1234568).join('x');").error?.message).toMatch(/this one is 1,234,567$/);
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

  it("counts the promises it could not handle", async () => {
    const source =
      "var p = Promise.reject(1), q = Promise.reject(2); Object.freeze(p); Object.freeze(q);" +
      "Object.defineProperty(Promise.prototype, 'constructor', { get: function () { throw 0; } }); return 1;";
    let r: ReturnType<typeof runScript> | undefined;
    expect(await countingLeaks(() => (r = run(source)))).toBe(2);
    expect(r?.error?.message).toMatch(/^script "s" left 2 promises the runner could not handle/);
  });

  it("gives a constructor getter that never returns only what is left of the budget", async () => {
    const source =
      "var t = Date.now(); while (Date.now() - t < 300) {}" +
      "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); return 1;";
    let r: ReturnType<typeof runScript> | undefined;
    // That one promise is not handled and reaches the process (docs/runner-limits.md).
    expect(await countingLeaks(() => (r = runScript({ name: "s", source }, {}, createVisitorState(), { timeoutMs: 600 })))).toBe(1);
    expect(r?.error?.message).toBe("Script execution timed out after 600ms");
    expect(r?.durationMs).toBeLessThan(800);
  });
});

describe("runScript on a promise it cannot mark handled", () => {
  // The family docs/runner-limits.md describes: a rejected promise the script made
  // non-extensible, whose constructor or species lookup throws or gives no constructor.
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

  it("gives a constructor getter that never returns a bounded time once the budget is spent", async () => {
    const source =
      "var p = Promise.reject(1); Object.freeze(p); Object.defineProperty(Promise.prototype, 'constructor', { get: function () { for (;;) {} } }); for (;;) {}";
    let r: ReturnType<typeof runScript> | undefined;
    expect(await countingLeaks(() => (r = runScript({ name: "s", source }, {}, createVisitorState(), { timeoutMs: 100 })))).toBe(1);
    expect(r?.error?.message).toBe("Script execution timed out after 100ms");
    expect(r?.durationMs).toBeLessThan(1_000);
  });
});

describe("runScript method results", () => {
  it("gives the script undefined, not null, from a method that returns nothing", () => {
    expect(run("return user.setLocal('a', 1) === undefined;").value).toBe(true);
  });
});

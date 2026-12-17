import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runScript, type RequestInput, type RunResult } from "../src/run.js";
import { simulate } from "../src/simulate.js";
import { createVisitorState, type VisitorState } from "../src/user.js";
import { es5Script, expr, request } from "./arbitraries.js";
import { cpuLimit, script } from "./helpers.js";

// A generous wall-clock cap: these properties are about results, and a busy CI
// machine with coverage on must not turn a slow run into a different answer.
const options = { timeoutMs: 2_000 };

/** A visitor that has been seen before, with attributes, locals and profile parameters. */
const visitor: fc.Arbitrary<VisitorState> = fc
  .record({
    attributes: fc.dictionary(fc.constantFrom("s", "x", "visitCount", "purchaseCount"), fc.oneof(fc.string({ maxLength: 8 }), fc.integer())),
    locals: fc.dictionary(fc.constantFrom("x", "orderId", "visits"), fc.oneof(fc.string({ maxLength: 8 }), fc.integer())),
    profileParams: fc.dictionary(fc.constantFrom("tier", "visits"), fc.string({ maxLength: 8 })),
  })
  .map(({ attributes, locals, profileParams }) => {
    const state = createVisitorState(attributes);
    state.locals.s = Object.assign(Object.create(null), locals);
    Object.assign(state.profileParams, profileParams);
    return state;
  });

/** A deep copy that keeps the null prototypes createVisitorState uses. */
function cloneState(state: VisitorState): VisitorState {
  const copy = createVisitorState(structuredClone({ ...state.attributes }));
  for (const [name, locals] of Object.entries(state.locals)) copy.locals[name] = Object.assign(Object.create(null), structuredClone({ ...locals }));
  Object.assign(copy.profileParams, state.profileParams);
  return copy;
}

/** What a run produced, in plain data so results from two vm contexts compare. */
function outcome(result: RunResult, state: VisitorState) {
  const plain = (v: unknown) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v) ?? "null"));
  return {
    value: plain(result.value),
    error: result.error && `${result.error.name}: ${result.error.message}`,
    attributes: plain({ ...state.attributes }),
    locals: plain(Object.fromEntries(Object.entries(state.locals).map(([k, v]) => [k, { ...v }]))),
    profileParams: { ...state.profileParams },
  };
}

const scriptsDir = fileURLToPath(new URL("../scripts/", import.meta.url));
// trafficBucket draws Math.random() on purpose; every other shipped script is a function of its inputs.
const deterministic = readdirSync(scriptsDir)
  .filter((f) => f.endsWith(".js") && f !== "trafficBucket.js")
  .map((f) => script(f.replace(/\.js$/, "")));

describe("runScript on random scripts", () => {
  it("never throws to the caller and keeps user.<name> in step with the value returned", () => {
    fc.assert(
      fc.property(es5Script, request, visitor, (source, req, state) => {
        const before = { ...state.attributes };
        const result = runScript({ name: "s", source }, req, state, options);
        if (result.error) {
          expect(result.value).toBeUndefined();
          expect(result.error).toBeInstanceOf(Error);
          expect(result.error.message).not.toMatch(/[\r\n]/);
        }
        if (result.value === undefined) expect(state.attributes.s).toEqual(before.s);
        else expect(state.attributes.s).toBe(result.value);
      }),
    );
  }, cpuLimit(5_000));

  it("gives the same result and leaves the same profile when run twice on copies of one profile", () => {
    fc.assert(
      fc.property(es5Script, request, visitor, (source, req, state) => {
        const first = cloneState(state);
        const second = cloneState(state);
        const a = outcome(runScript({ name: "s", source }, req, first, options), first);
        const b = outcome(runScript({ name: "s", source }, req, second, options), second);
        expect(b).toEqual(a);
      }),
    );
  }, cpuLimit(6_500));

  it("turns whatever a script throws into an Error, without throwing itself", () => {
    const thrown = fc.oneof(
      expr,
      fc.constantFrom(
        "Object.create(null)",
        "{ toString: function () { throw new Error('inner'); } }",
        "{ get message() { throw new Error('inner'); } }",
        "{ message: 'plain object' }",
        "{ name: 7, message: 'odd name', stack: {} }",
        "new TypeError('typed')",
        "undefined",
      ),
    );
    fc.assert(
      fc.property(thrown, fc.boolean(), request, (value, inside, req) => {
        const source = inside ? `try { throw 1; } finally { throw ${value}; }` : `throw ${value};`;
        const result = runScript({ name: "s", source }, req, createVisitorState(), options);
        expect(result.error).toBeInstanceOf(Error);
        expect(typeof result.error!.message).toBe("string");
        expect(typeof result.error!.name).toBe("string");
      }),
    );
  }, cpuLimit(3_500));

  it("keeps only plain data from whatever a script returns, or refuses it with an Error", () => {
    const hostile = fc.constantFrom(
      "{ toJSON: function () { throw new Error('inner'); } }",
      "{ get x() { throw 1; } }",
      "{ get x() { for (;;) {} } }",
      "(function () { var o = {}; o.o = o; return o; })()",
      "1n",
      "{ n: 2n }",
      "Symbol('s')",
      "function () {}",
      "new Proxy({}, { ownKeys: function () { throw 1; } })",
      "new Proxy([], { get: function () { for (;;) {} } })",
      "{ toJSON: function () { return undefined; } }",
      "new Date(0)",
    );
    const value = fc.oneof(expr, hostile, fc.tuple(expr, hostile).map(([e, h]) => `[${e}, ${h}]`));
    fc.assert(
      fc.property(value, request, (returned, req) => {
        const state = createVisitorState();
        const result = runScript({ name: "s", source: `return ${returned};` }, req, state, { timeoutMs: 200 });
        if (result.error) {
          expect(result.error).toBeInstanceOf(Error);
          expect(state.attributes.s).toBeUndefined();
          return;
        }
        expect(state.attributes.s).toBe(result.value);
        if (result.value !== null && typeof result.value === "object") {
          expect(JSON.parse(JSON.stringify(result.value))).toEqual(result.value);
        } else {
          expect(result.value === null || ["undefined", "string", "number", "boolean"].includes(typeof result.value)).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  }, cpuLimit(10_500));

  it("does not change the request it was given", () => {
    fc.assert(
      fc.property(es5Script, request, visitor, (source, req, state) => {
        const copy = structuredClone(req);
        runScript({ name: "s", source }, req, state, options);
        expect(req).toEqual(copy);
      }),
    );
  }, cpuLimit(2_600));
});

describe("shipped scripts are deterministic", () => {
  it("each gives the same result twice on copies of one profile, for any request", () => {
    fc.assert(
      fc.property(fc.constantFrom(...deterministic), request, visitor, (s, req, state) => {
        const first = cloneState(state);
        const second = cloneState(state);
        const a = outcome(runScript(s, req, first, options), first);
        const b = outcome(runScript(s, req, second, options), second);
        expect(b).toEqual(a);
      }),
    );
  }, cpuLimit(4_200));

  it("replaying the same requests twice gives the same journey", () => {
    fc.assert(
      fc.property(fc.array(request, { minLength: 1, maxLength: 5 }), (requests: RequestInput[]) => {
        const a = simulate(deterministic, requests, options);
        const b = simulate(deterministic, requests, options);
        const steps = (sim: typeof a) => JSON.parse(JSON.stringify(sim.steps.map((s) => ({ attributes: s.attributes, errors: s.results.map((r) => r.error?.message) }))));
        expect(steps(b)).toEqual(steps(a));
      }),
      { numRuns: 30 },
    );
    // About 5,000 sandboxes: 34 s on a busy Mac, up to 196 s with two suites in loaded Linux VMs.
  }, cpuLimit(34_000));
});

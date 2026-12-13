import fc from "fast-check";
import type { RequestInput } from "../src/run.js";

// Generators shared by the property tests. `es5Script` builds random profile
// scripts that are valid ES5, read only declared names and Target's objects,
// and always terminate (every loop has small literal bounds, no recursion), so
// any lint error or runner crash on them is a bug in the harness.

const VARS = ["a", "b", "c"] as const;
const KEYS = ["x", "orderId", "category", "profile.tier", "visits", "__proto__", "constructor"] as const;

/** A string literal Rhino accepts: printable ASCII, escaped as JSON does. */
const stringLiteral = fc.string({ unit: "grapheme-ascii", maxLength: 12 }).map((s) => JSON.stringify(s));
const numberLiteral = fc.oneof(
  fc.integer({ min: 0, max: 1000 }).map(String),
  fc.double({ min: 0, max: 1000, noNaN: true }).map((n) => String(n)),
);
const key = fc.constantFrom(...KEYS).map((k) => JSON.stringify(k));

const { expr } = fc.letrec<{ expr: string; atom: string }>((tie) => ({
  atom: fc.oneof(
    numberLiteral,
    stringLiteral,
    fc.constantFrom(...VARS),
    fc.constantFrom("true", "false", "null", "undefined", "NaN"),
    key.map((k) => `mbox.param(${k})`),
    key.map((k) => `profile.get(${k})`),
    key.map((k) => `user.get(${k})`),
    key.map((k) => `user.getLocal(${k})`),
    key.map((k) => `page.param(${k})`),
    key.map((k) => `crs.get(${k})`),
    key.map((k) => `user.header(${k})`),
    fc.constantFrom(
      "mbox.name", "page.url", "page.domain", "page.query", "landing.url", "referrer.domain",
      "user.isNewSession", "user.isFirstSession", "user.daysSinceLastVisit", "user.sessionId",
      "user.activeActivities.length", "profile.geolocation.state", "profile.mobile.isTablet",
      "new Date().getTime()", "Date.now()", "new Date(2026, 0, 1).getDay()", "Date()",
      "[1, 2, 3]", "{ k: 1 }", "Math.PI",
    ),
  ),
  expr: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    tie("atom"),
    fc.tuple(tie("expr"), fc.constantFrom("+", "-", "*", "/", "%", "===", "!==", "<", ">=", "&&", "||"), tie("expr"))
      .map(([l, op, r]) => `(${l} ${op} ${r})`),
    fc.tuple(tie("expr"), tie("expr"), tie("expr")).map(([t, y, n]) => `(${t} ? ${y} : ${n})`),
    tie("expr").map((e) => `typeof ${e}`),
    tie("expr").map((e) => `!${e}`),
    tie("expr").map((e) => `String(${e})`),
    tie("expr").map((e) => `parseInt(${e}, 10)`),
    tie("expr").map((e) => `Math.max(0, ${e})`),
    tie("expr").map((e) => `(${e} + "").length`),
    tie("expr").map((e) => `[${e}].join(",")`),
    tie("expr").map((e) => `/ab+c/.test(${e})`),
    tie("expr").map((e) => `JSON.stringify(${e})`),
  ),
}));

export { expr };

const counters = ["i", "j", "k"];

function statements(depth: number): fc.Arbitrary<string> {
  const simple = fc.oneof(
    fc.tuple(fc.constantFrom(...VARS), expr).map(([v, e]) => `${v} = ${e};`),
    fc.tuple(key, expr).map(([k, e]) => `user.setLocal(${k}, ${e});`),
    expr.map((e) => `return ${e};`),
    expr.map((e) => `${e};`),
  );
  if (depth === 0) return simple;
  const block = fc.array(statements(depth - 1), { maxLength: 3 }).map((s) => `{ ${s.join(" ")} }`);
  const counter = counters[depth % counters.length];
  return fc.oneof(
    { weight: 3, arbitrary: simple },
    { weight: 1, arbitrary: fc.tuple(expr, block, block).map(([t, y, n]) => `if (${t}) ${y} else ${n}`) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 6 }), block)
        .map(([from, to, body]) => `for (var ${counter} = ${from}; ${counter} < ${to}; ${counter}++) ${body}`),
    },
    { weight: 1, arbitrary: fc.tuple(block, block).map(([t, c]) => `try ${t} catch (e) ${c}`) },
    { weight: 1, arbitrary: fc.tuple(block, expr).map(([body, e]) => `${VARS[0]} = (function () ${body})() || ${e};`) },
  );
}

/** Whitespace and comments Rhino ignores, to vary layout. */
const gap = fc.constantFrom(" ", "\n", "\t", "  ", "\r\n", " /* c */ ", "\n// note\n");

/** A random, terminating, valid ES5 profile script that declares every name it reads. */
export const es5Script: fc.Arbitrary<string> = fc
  .tuple(fc.tuple(expr, expr, expr), fc.array(fc.tuple(statements(2), gap), { maxLength: 6 }), fc.option(expr, { nil: undefined }))
  .map(([[a, b, c], body, ret]) => {
    const head = `var a = ${a}, b = ${b}, c = ${c};`;
    const tail = ret === undefined ? "" : `return ${ret};`;
    return [head, ...body.map(([s, g]) => s + g), tail].join("\n");
  });

const shortString = fc.string({ maxLength: 10 });
const params = fc.dictionary(fc.constantFrom(...KEYS, "profile.visits", "profile.", "q"), shortString, { maxKeys: 4 });
const url = fc.oneof(fc.webUrl({ withQueryParameters: true }), shortString);

/**
 * A random mbox request. `now` is always set so Date is fixed: without it the
 * script sees the wall clock and two runs may legitimately differ.
 */
export const request: fc.Arbitrary<RequestInput> = fc.record(
  {
    mbox: fc.record({ name: fc.constantFrom("home", "orderConfirmPage", "category", ""), params }, { requiredKeys: [] }),
    page: url,
    landing: url,
    referrer: url,
    profile: fc.record(
      {
        params,
        geolocation: fc.record({ country: shortString, state: shortString }, { requiredKeys: [] }),
        mobile: fc.record({ isTablet: fc.boolean(), isMobilePhone: fc.boolean() }, { requiredKeys: [] }),
      },
      { requiredKeys: [] },
    ),
    user: fc.record(
      {
        isNewSession: fc.boolean(),
        isFirstSession: fc.boolean(),
        daysSinceLastVisit: fc.integer({ min: 0, max: 400 }),
        sessionId: shortString,
        activeActivities: fc.array(fc.integer({ min: 1, max: 999 }), { maxLength: 3 }),
        categoryAffinities: fc.array(shortString, { maxLength: 3 }),
        browser: shortString,
        headers: fc.dictionary(fc.constantFrom("user-agent", "Accept-Language", "x"), shortString, { maxKeys: 2 }),
      },
      { requiredKeys: [] },
    ),
    crs: params,
    now: fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
  },
  { requiredKeys: ["now"] },
);

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LIMITS, RULES, lint, lintAll, type LintResult } from "../src/lint.js";
import { es5Script } from "./arbitraries.js";
import { cpuLimit } from "./helpers.js";

const rulesOf = (r: LintResult) => r.problems.map((p) => p.rule);

/** Pads a script with a trailing comment so it is exactly `length` characters long. */
function padTo(source: string, length: number): string {
  const comment = "\n//";
  if (source.length + comment.length > length) throw new Error("source too long to pad");
  return source + comment + "x".repeat(length - source.length - comment.length);
}

describe("lint on random valid scripts", () => {
  it("never throws, and reports only well-formed problems", () => {
    fc.assert(
      fc.property(es5Script, (source) => {
        const r = lint(source);
        expect(r.stats.length).toBe(source.length);
        expect(r.ok).toBe(!r.problems.some((p) => p.severity === "error"));
        for (const p of r.problems) {
          expect(RULES[p.rule].severity).toBe(p.severity);
          if (p.line !== undefined) {
            expect(p.line).toBeGreaterThanOrEqual(1);
            expect(p.line).toBeLessThanOrEqual(source.split("\n").length);
            expect(p.column).toBeGreaterThanOrEqual(1);
          }
        }
      }),
    );
  }, cpuLimit(3_400));

  it("finds no errors in scripts that are valid ES5 and declare every name they read", () => {
    fc.assert(
      fc.property(es5Script, (source) => {
        expect(lint(source).problems.filter((p) => p.severity === "error")).toEqual([]);
      }),
    );
  });

  it("gives the same answer every time, alone or through lintAll", () => {
    fc.assert(
      fc.property(es5Script, (source) => {
        const once = lint(source, { name: "s" });
        expect(lint(source, { name: "s" })).toEqual(once);
        expect(lintAll([{ name: "s", source }]).scripts[0]).toEqual(once);
      }),
    );
  }, cpuLimit(2_700));

  it("never throws on arbitrary text or on cut-off scripts, and calls broken input an es5-syntax error", () => {
    const text = fc.oneof(
      fc.string({ unit: "binary", maxLength: 200 }),
      fc.tuple(es5Script, fc.nat()).map(([s, n]) => s.slice(0, n % (s.length + 1))),
    );
    fc.assert(
      fc.property(text, (source) => {
        const r = lint(source);
        if (rulesOf(r).includes("es5-syntax")) {
          expect(r.ok).toBe(false);
          expect(r.problems.filter((p) => p.rule !== "max-length").map((p) => p.rule)).toEqual(["es5-syntax"]);
        }
      }),
    );
  });
});

describe("length limit at the boundary", () => {
  it("allows exactly the limit and warns one character over it", () => {
    fc.assert(
      fc.property(es5Script, fc.integer({ min: 0, max: 400 }), (source, slack) => {
        const limit = Math.max(LIMITS.maxLength, source.length + 3) + slack;
        expect(rulesOf(lint(padTo(source, limit), { maxLength: limit }))).not.toContain("max-length");
        expect(rulesOf(lint(padTo(source, limit + 1), { maxLength: limit }))).toContain("max-length");
      }),
    );
  }, cpuLimit(2_900));

  it("uses Adobe's 1,300 characters by default", () => {
    fc.assert(
      fc.property(es5Script.filter((s) => s.length + 3 <= LIMITS.maxLength), (source) => {
        expect(rulesOf(lint(padTo(source, 1300)))).not.toContain("max-length");
        expect(rulesOf(lint(padTo(source, 1301)))).toContain("max-length");
      }),
    );
  }, cpuLimit(3_000));

  it("counts the length of a script that does not parse too", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2000 }), (limit) => {
        const broken = padTo("var = ;", Math.max(limit, 10));
        const r = lint(broken, { maxLength: broken.length - 1 });
        expect(rulesOf(r)).toEqual(["max-length", "es5-syntax"]);
        expect(rulesOf(lint(broken, { maxLength: broken.length }))).toEqual(["es5-syntax"]);
      }),
    );
  });
});

describe("instruction and account limits at the boundary", () => {
  it("warns exactly when the estimate passes maxInstructions", () => {
    fc.assert(
      fc.property(es5Script, (source) => {
        const estimate = lint(source).stats.estimatedInstructions;
        expect(rulesOf(lint(source, { maxInstructions: estimate }))).not.toContain("instruction-estimate");
        expect(rulesOf(lint(source, { maxInstructions: estimate - 1 }))).toContain("instruction-estimate");
      }),
    );
  }, cpuLimit(4_500));

  it("warns exactly when the account total passes maxTotalInstructions", () => {
    fc.assert(
      fc.property(fc.array(es5Script, { minLength: 1, maxLength: 4 }), (sources) => {
        const scripts = sources.map((source, i) => ({ name: `s${i}`, source }));
        const total = lintAll(scripts).totalEstimatedInstructions;
        expect(total).toBe(scripts.reduce((sum, s) => sum + lint(s.source).stats.estimatedInstructions, 0));
        const at = lintAll(scripts, { maxTotalInstructions: total }).problems.map((p) => p.rule);
        const over = lintAll(scripts, { maxTotalInstructions: total - 1 }).problems.map((p) => p.rule);
        expect(at).not.toContain("total-instructions");
        expect(over).toContain("total-instructions");
      }),
    );
  }, cpuLimit(7_200));

  it("warns exactly when the number of scripts passes maxActiveScripts", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (n) => {
        const scripts = Array.from({ length: n }, (_, i) => ({ name: `s${i}`, source: "return 1;" }));
        expect(lintAll(scripts, { maxActiveScripts: n }).problems.map((p) => p.rule)).not.toContain("max-active-scripts");
        expect(lintAll(scripts, { maxActiveScripts: n - 1 }).problems.map((p) => p.rule)).toEqual(["max-active-scripts"]);
      }),
    );
  });
});

/**
 * How many times the loop body really runs, or null when it does not stop
 * within `cap` passes. Executes the same loop header with V8's doubles, which
 * is the arithmetic Rhino uses too.
 */
function realIterations(loop: string, cap = 100_000): number | null {
  const run = new Function("cap", `var n = 0; ${loop.replace("BODY", "if (++n > cap) return null;")} return n;`);
  return run(cap) as number | null;
}

describe("loop iteration limit at the boundary", () => {
  const bound = fc.oneof(
    fc.integer({ min: -120, max: 120 }),
    fc.double({ min: -120, max: 120, noNaN: true, noDefaultInfinity: true }).map((n) => Math.round(n * 10) / 10),
  );
  const literal = (n: number) => (Object.is(n, -0) ? "0" : String(n));
  const loopHeader = fc.record({
    start: bound,
    end: bound,
    test: fc.constantFrom("<", "<=", ">", ">="),
    update: fc.constantFrom("i++", "++i", "i--", "--i"),
    declare: fc.boolean(),
  });
  // Bounds with the same fraction, such as 2.1 and 16.1: the difference of two
  // decimals is not exact in doubles, so this is where counting by subtraction slips.
  const sameFraction = fc
    .tuple(fc.integer({ min: -60, max: 60 }), fc.integer({ min: -60, max: 60 }), fc.integer({ min: 1, max: 99 }))
    .map(([a, b, f]) => [(a * 100 + f) / 100, (b * 100 + f) / 100]);
  const fractionHeader = fc
    .tuple(sameFraction, fc.boolean(), fc.boolean(), fc.boolean())
    .map(([[low, high], inclusive, up, declare]) => ({
      start: up ? Math.min(low, high) : Math.max(low, high),
      end: up ? Math.max(low, high) : Math.min(low, high),
      test: (up ? "<" : ">") + (inclusive ? "=" : ""),
      update: up ? "i++" : "i--",
      declare,
    }));
  const header = (h: { start: number; end: number; test: string; update: string; declare: boolean }) =>
    `for (${h.declare ? "var " : ""}i = ${literal(h.start)}; i ${h.test} ${literal(h.end)}; ${h.update}) { BODY }`;

  it("counts a literal-bound for loop exactly: no warning at its real count, a warning one below", () => {
    fc.assert(
      fc.property(fc.oneof(loopHeader, fractionHeader), (h) => {
        const loop = header(h);
        const real = realIterations(loop);
        const source = `${h.declare ? "" : "var i; "}var n = 0; ${loop.replace("BODY", "n++;")} return n;`;
        const r = lint(source, { maxLoopIterations: real ?? 0 });
        if (rulesOf(r).includes("open-ended-loop")) return; // the linter declined to count it
        expect(real).not.toBeNull();
        expect(rulesOf(r)).not.toContain("loop-iterations");
        if (real! > 0) expect(rulesOf(lint(source, { maxLoopIterations: real! - 1 }))).toContain("loop-iterations");
      }),
    );
  });

  it("counts every loop that runs a finite number of times with matching test and update", () => {
    const counting = loopHeader.filter((h) => (h.update.includes("++") ? h.test.startsWith("<") : h.test.startsWith(">")));
    fc.assert(
      fc.property(counting, (h) => {
        const loop = header(h);
        const source = `${h.declare ? "" : "var i; "}var n = 0; ${loop.replace("BODY", "n++;")} return n;`;
        expect(rulesOf(lint(source))).not.toContain("open-ended-loop");
      }),
    );
  });

  it("does not count a loop whose body changes the counter", () => {
    const change = fc.constantFrom("i = 0;", "i += 1;", "i--;", "var i = 0;", "i = i;", "for (i in { a: 1 }) {}", "for (var i in { a: 1 }) {}");
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 60 }), change, (end, body) => {
        const source = `var n = 0; for (var i = 0; i < ${end}; i++) { n++; ${body} } return n;`;
        const r = lint(source);
        expect(rulesOf(r)).toContain("open-ended-loop");
        expect(rulesOf(r)).not.toContain("loop-iterations");
      }),
    );
  });

  it("warns at 51 iterations and not at 50, for one loop or several in total", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 60 }), { minLength: 1, maxLength: 4 }), (counts) => {
        const loops = counts.map((c, i) => `for (var i${i} = 0; i${i} < ${c}; i${i}++) { n++; }`).join(" ");
        const total = counts.reduce((a, b) => a + b, 0);
        const r = lint(`var n = 0; ${loops} return n;`);
        expect(rulesOf(r).includes("loop-iterations")).toBe(total > LIMITS.maxLoopIterations);
      }),
    );
  });
});

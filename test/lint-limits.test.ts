import { describe, expect, it } from "vitest";
import { lint, lintAll } from "../src/lint.js";

// What the linter does not catch, as listed under "What lint does not catch" in the
// README. Each case passes lint (no errors) although Target could still disable or
// mis-run the script. If one of these starts failing, the linter got better: update
// the README list and move the case into lint.test.ts.
const errors = (source: string) => lint(source).problems.filter((p) => p.severity === "error").map((p) => p.rule);
const rules = (source: string) => lint(source).problems.map((p) => p.rule);

describe("documented lint limits", () => {
  it("does not see runtime errors such as reading a property of null", () => {
    expect(errors("var last = null; return last.length;")).toEqual([]);
  });

  it("does not see type mistakes such as adding a string parameter to a number", () => {
    expect(rules("return mbox.param('orderTotal') + 1;")).toEqual(["no-try-catch"]);
  });

  it("does not count iterations of a loop whose bound is not a literal", () => {
    const r = lint("var a = mbox.param('ids').split(','); var n = 0; for (var i = 0; i < a.length; i++) { n++; } return n;");
    expect(r.problems.map((p) => p.rule)).toContain("open-ended-loop");
    expect(r.problems.map((p) => p.rule)).not.toContain("loop-iterations");
  });

  it("flags only a leading .* as a dangerous regex, not other backtracking patterns", () => {
    expect(errors("return /(a+)+b/.test(page.url);")).toEqual([]);
    expect(rules("return /(a+)+b/.test(page.url);")).toContain("regex");
  });

  it("catches direct recursion but not functions that call each other", () => {
    const r = rules("function a(n) { return n ? b(n - 1) : 0; } function b(n) { return a(n); } return a(3);");
    expect(r).not.toContain("recursion");
  });

  it("sees a dependent script only through user.get with a literal name of a script linted with it", () => {
    const literal = lintAll([{ name: "a", source: "return user.get('b');" }, { name: "b", source: "return 1;" }]);
    expect(literal.scripts[0].problems.map((p) => p.rule)).toContain("dependent-script");
    const computed = lintAll([{ name: "a", source: "var k = 'b'; return user.get(k);" }, { name: "b", source: "return 1;" }]);
    expect(computed.scripts[0].problems.map((p) => p.rule)).not.toContain("dependent-script");
    expect(rules("return user.get('b');")).not.toContain("dependent-script");
  });

  it("finds forbidden globals by name, and Function through constructor.constructor only when both names are written out", () => {
    expect(errors("return eval('1');")).toEqual(["forbidden-global"]);
    expect(errors("return [].constructor.constructor('return 1')();")).toEqual(["forbidden-global"]);
    expect(errors("var c = 'constructor'; return [][c][c]('return 1')();")).toEqual([]);
  });

  it("does not see Function reached through one .constructor of a function", () => {
    expect(errors("return (function () {}).constructor('return 1')();")).toEqual([]);
    expect(errors("function f() {} return Object.getPrototypeOf(f).constructor('return 1')();")).toEqual([]);
  });
});

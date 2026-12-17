import { describe, expect, it } from "vitest";
import { lint, lintAll, LIMITS, RULES, type RuleId } from "../src/lint.js";

/**
 * One case per rule: a script that must trigger it and a close one that must
 * not. The first test fails if a rule is added to RULES without a case here.
 */
const wrap = (body: string) => `try {\n${body}\n} catch (e) {\n  return;\n}`;
const calls = (n: number) => Array.from({ length: n }, (_, i) => `var a${i} = mbox.param('p${i}');`).join("\n");

const cases: Record<Exclude<RuleId, "total-instructions" | "max-active-scripts" | "duplicate-name" | "max-name-length" | "recs-prefix">, { bad: string; good: string }> = {
  "es5-syntax": { bad: "let x = 1; return x;", good: "var x = 1; return x;" },
  "undefined-variable": {
    bad: "return visits + 1;",
    good: "var visits = user.get('visits') || 0; return typeof other === 'undefined' ? visits + 1 : 0;",
  },
  "forbidden-global": { bad: "return navigator.userAgent;", good: "return user.browser;" },
  "regex-dot-star": { bad: "return /a|.*b/.test(page.url);", good: "return page.url.indexOf('b') >= 0;" },
  "max-length": {
    bad: wrap("return 1; // " + "x".repeat(LIMITS.maxLength)),
    good: wrap("return 1; // " + "x".repeat(LIMITS.maxLength - 60)),
  },
  "loop-iterations": {
    // Every pass of every loop counts: 10 outer + 10 x 5 inner = 60.
    bad: "var s = 0; for (var i = 0; i < 10; i++) { for (var j = 0; j < 5; j++) { s++; } } return s;",
    // 5 outer + 5 x 5 inner = 30.
    good: "var s = 0; for (var i = 0; i < 5; i++) { for (var j = 0; j < 5; j++) { s++; } } return s;",
  },
  "open-ended-loop": {
    bad: "var i = 0; do { i++; } while (i < 3); return i;",
    good: "for (var i = 0; i < 3; i++) {} return i;",
  },
  "instruction-estimate": {
    bad: "var s = 0; for (var i = 0; i < 20; i++) { s += parseInt('1', 10); } return s;",
    good: "var s = 0; for (var i = 0; i < 5; i++) { s += parseInt('1', 10); } return s;",
  },
  regex: { bad: "return /^abc/.test(page.url);", good: "return page.url.indexOf('abc') === 0;" },
  recursion: {
    bad: "function f(n) { return n ? f(n - 1) : 0; } return f(3);",
    good: "function f(n) { return n; } return f(3);",
  },
  "dependent-script": { bad: "return user.get('other') ? 1 : 0;", good: "return user.get('self') ? 1 : 0;" },
  "param-fallback": {
    bad: "return mbox.param('ids').split(',').length;",
    good: "var ids = mbox.param('ids') || ''; return ids ? ids.split(',').length : 0;",
  },
  console: { bad: "console.log(1); return 1;", good: "return 1;" },
  "no-return": { bad: "var x = 1;", good: "var x = 1; return x;" },
  "no-try-catch": { bad: "return 1;", good: wrap("return 1;") },
};

const rules = (src: string) => lint(src, { name: "self", otherScriptNames: ["self", "other"] }).problems.map((p) => p.rule);

describe("lint rules", () => {
  it("has a case for every rule", () => {
    const covered = [...Object.keys(cases), "total-instructions", "max-active-scripts", "duplicate-name", "max-name-length", "recs-prefix"].sort();
    expect(covered).toEqual(Object.keys(RULES).sort());
  });

  it.each(Object.entries(cases))("%s fires on the bad case with its documented severity", (rule, { bad }) => {
    const problem = lint(bad, { name: "self", otherScriptNames: ["self", "other"] }).problems.find((p) => p.rule === rule);
    expect(problem, rules(bad).join(", ")).toBeDefined();
    expect(problem?.severity).toBe(RULES[rule as RuleId].severity);
  });

  it.each(Object.entries(cases))("%s stays quiet on the good case", (rule, { good }) => {
    expect(rules(good)).not.toContain(rule);
  });

  it("param-fallback covers every documented reader of a value that can be missing, and only a read straight off it", () => {
    const readers = ["mbox.param", "page.param", "landing.param", "referrer.param", "profile.get", "profile.param", "profile.parameter", "user.get", "user.getLocal", "user.header"];
    for (const reader of readers) {
      expect(rules(`return ${reader}('x').length;`), reader).toContain("param-fallback");
      expect(rules(`return ${reader}('x')[0];`), reader).toContain("param-fallback");
    }
    for (const fine of ["return parseInt(mbox.param('x'), 10);", "return mbox.param('x') + 1;", "return (mbox.param('x') || '').length;", "return page.url.length;", "return other.param('x').length;"]) {
      expect(rules(fine), fine).not.toContain("param-fallback");
    }
    const [problem] = lint("return mbox.param('ids').split(',');").problems.filter((p) => p.rule === "param-fallback");
    expect(problem).toMatchObject({ line: 1, column: 8 });
    expect(problem.message).toBe("Reads .split straight off mbox.param('ids'); Adobe does not document what Target gives for a missing one. Copy it to a variable with a fallback to a blank string and check it first.");
  });

  it("param-fallback says why user.getLocal and user.header can be missing", () => {
    const message = (src: string) => lint(src).problems.find((p) => p.rule === "param-fallback")?.message;
    expect(message("return user.getLocal('last').length;")).toBe(
      "Reads .length straight off user.getLocal('last'); it is missing until user.setLocal stores it, and Adobe's own example checks it first. Copy it to a variable with a fallback and check it first.",
    );
    expect(message("return user.header('referer').length;")).toBe(
      "Reads .length straight off user.header('referer'); a request may not send that header, and Adobe does not document what Target gives for one it did not send. Copy it to a variable with a fallback to a blank string and check it first.",
    );
    expect(message("return user.headers.length;")).toBeUndefined();
  });

  it("max-name-length fails a script whose name is over Target's hard limit of 50 characters", () => {
    const at = lint("return 1;", { name: "n".repeat(LIMITS.maxNameLength) });
    expect(at.problems.map((p) => p.rule)).not.toContain("max-name-length");
    const over = lint("return 1;", { name: "n".repeat(LIMITS.maxNameLength + 1) });
    expect(over.ok).toBe(false);
    expect(over.problems.find((p) => p.rule === "max-name-length")).toEqual({
      rule: "max-name-length",
      severity: RULES["max-name-length"].severity,
      message: "Script name is 51 characters; Target allows at most 50.",
    });
    // Also when the source does not parse.
    expect(lint("let x", { name: "n".repeat(51) }).problems.map((p) => p.rule)).toEqual(["max-name-length", "es5-syntax"]);
  });

  it("recs-prefix warns on a name that misspells Recommendations' recsAttribute prefix", () => {
    const named = (name: string) => lint("var r = mbox.param('r') || ''; return r;", { name }).problems.filter((p) => p.rule === "recs-prefix");
    for (const near of ["recsattributeRegion", "RecsAttributeRegion", "RECSATTRIBUTE_TIER", "recs_attribute_region", "recs-attribute-region", "recAttributeRegion", "recsattributeregion"]) {
      expect(named(near), near).toHaveLength(1);
    }
    for (const fine of ["recsAttributeRegion", "recsAttributeLoyaltyTier", "regionBucket", "recentVisits", "records", "attributeRegion"]) {
      expect(named(fine), fine).toEqual([]);
    }
    expect(named("recs_attribute_region")[0]).toEqual({
      rule: "recs-prefix",
      severity: RULES["recs-prefix"].severity,
      message: "Script name recs_attribute_region looks meant for Recommendations' profile attribute algorithms; Adobe says the name must begin with recsAttribute, spelled exactly so (recsAttributeRegion becomes user.recsAttributeRegion).",
    });
    // A warning: the script still runs, it just does not reach the Recommendations drop-down.
    expect(lint("var r = 1; return r;", { name: "recsattributeRegion" }).ok).toBe(true);
  });

  it("errors fail the script and warnings do not", () => {
    expect(lint("return visits;").ok).toBe(false);
    expect(lint(wrap("return /^a/.test(page.url);")).ok).toBe(true);
  });
});

describe("undefined-variable", () => {
  it("accepts declarations, parameters, catch bindings, Target objects and ES5 built-ins", () => {
    const src = wrap(`var d = new Date(); function f(x) { return x; }
var o = { key: 1 }; o.later = parseInt(mbox.param('n'), 10);
return f(o.key) + Math.floor(d.getTime()) + JSON.stringify(crs.get('a.b')).length;`);
    expect(rules(src)).not.toContain("undefined-variable");
  });

  it("flags implicit globals and reports each name once", () => {
    const r = lint("total = 1; total = total + 1; return total;");
    expect(r.problems.filter((p) => p.rule === "undefined-variable")).toHaveLength(1);
    expect(r.problems[0]).toMatchObject({ line: 1, column: 1 });
  });

  it("checks computed member keys but not property names or labels", () => {
    expect(rules("var o = {}; return o[key];")).toContain("undefined-variable");
    expect(rules("var o = {}; return o.key;")).not.toContain("undefined-variable");
    expect(rules("outer: for (var i = 0; i < 2; i++) { break outer; } return i;")).not.toContain("undefined-variable");
  });
});

describe("loop budget", () => {
  it("adds sequential loops and multiplies nested ones", () => {
    expect(rules("for (var i = 0; i < 30; i++) {} for (var j = 0; j < 30; j++) {} return 1;")).toContain("loop-iterations");
    expect(rules("for (var i = 0; i < 25; i++) {} for (var j = 0; j < 25; j++) {} return 1;")).not.toContain("loop-iterations");
  });

  it("counts loop bodies once per iteration in the instruction estimate", () => {
    const once = lint("var s = parseInt('1', 10); return s;").stats.estimatedInstructions;
    const tenTimes = lint("var s = 0; for (var i = 0; i < 10; i++) { s += parseInt('1', 10); } return s;").stats.estimatedInstructions;
    expect(tenTimes).toBeGreaterThan(once * 10);
  });
});

describe("account limits", () => {
  it("total-instructions warns when all scripts together pass 5,000", () => {
    const heavy = (n: number) => ({ name: `s${n}`, source: wrap(calls(15) + "\nreturn 1;") });
    const two = lintAll([heavy(1), heavy(2)]);
    expect(two.problems.map((p) => p.rule)).not.toContain("total-instructions");
    const four = lintAll([heavy(1), heavy(2), heavy(3), heavy(4)]);
    expect(four.totalEstimatedInstructions).toBeGreaterThan(LIMITS.maxTotalInstructions);
    expect(four.problems).toContainEqual(expect.objectContaining({ rule: "total-instructions", severity: "warning" }));
    expect(four.ok).toBe(true);
  });

  it("max-active-scripts warns above 300 scripts", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, source: "return 1;" }));
    expect(lintAll(many(300)).problems.map((p) => p.rule)).not.toContain("max-active-scripts");
    expect(lintAll(many(301)).problems).toContainEqual(expect.objectContaining({ rule: "max-active-scripts", severity: "warning" }));
  });

  it("duplicate-name is an error for each name two or more scripts share", () => {
    const a = { name: "a", source: "return 1;" };
    expect(lintAll([a, { name: "b", source: "return 1;" }]).problems.map((p) => p.rule)).not.toContain("duplicate-name");
    const twice = lintAll([a, { name: "b", source: "return 2;" }, a, { name: "b", source: "return 3;" }, a]);
    expect(twice.problems.filter((p) => p.rule === "duplicate-name")).toEqual([
      { rule: "duplicate-name", severity: "error", message: "3 scripts are named a; Target needs a different name for each, since each sets user.<name>." },
      { rule: "duplicate-name", severity: "error", message: "2 scripts are named b; Target needs a different name for each, since each sets user.<name>." },
    ]);
    expect(twice.scripts.every((r) => r.ok)).toBe(true);
    expect(twice.ok).toBe(false);
  });

  it("is not ok when any one script has an error", () => {
    expect(lintAll([{ name: "a", source: "return 1;" }, { name: "b", source: "return b2;" }]).ok).toBe(false);
  });
});

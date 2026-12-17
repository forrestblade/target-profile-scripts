import { describe, expect, it } from "vitest";
import { lint, lintAll, type LintOptions } from "../src/lint.js";

const noTry = {
  rule: "no-try-catch",
  severity: "info",
  message: "No try/catch. Adobe suggests wrapping the script so a bad input fails gracefully instead of disabling the script.",
};
/** Every problem lint reports for a source, with the no-try-catch note that comes with an unwrapped script left off. */
const problems = (source: string, options?: LintOptions) => lint(source, options).problems.filter((p) => p.rule !== "no-try-catch");

describe("what each rule says", () => {
  it.each([
    [
      "console",
      "console.log(1); return 1;",
      { rule: "console", severity: "warning", line: 1, column: 1, message: "console.* does nothing in a profile script; scripts run server-side. Use a response token or mboxTrace to debug." },
    ],
    [
      "forbidden-global, constructor",
      "var a = {}; return a.constructor.constructor;",
      { rule: "forbidden-global", severity: "error", line: 1, column: 20, message: "constructor.constructor reaches Function without naming it; this lint policy disallows dynamic code." },
    ],
    [
      "forbidden-global, constructor in brackets",
      "var a = {}; return a['constructor']['constructor'];",
      { rule: "forbidden-global", severity: "error", line: 1, column: 20, message: "constructor.constructor reaches Function without naming it; this lint policy disallows dynamic code." },
    ],
    [
      "forbidden-global, name",
      "return fetch;",
      { rule: "forbidden-global", severity: "error", line: 1, column: 8, message: "fetch is disallowed by this lint policy; avoid browser/Node APIs and dynamic code." },
    ],
    [
      "undefined-variable",
      "return visits;",
      { rule: "undefined-variable", severity: "error", line: 1, column: 8, message: "visits is never declared and is not a Target object or ES5 built-in; Target disables scripts that reference an undefined variable." },
    ],
    [
      "param-fallback, index",
      "return mbox.param('ids')[0];",
      {
        rule: "param-fallback",
        severity: "warning",
        line: 1,
        column: 8,
        message: "Reads an index straight off mbox.param('ids'); Adobe does not document what Target gives for a missing one. Copy it to a variable with a fallback to a blank string and check it first.",
      },
    ],
    [
      "regex-dot-star",
      "return /.*a/;",
      { rule: "regex-dot-star", severity: "error", line: 1, column: 8, message: "Regex /.*a/ starts an alternative with .*; Adobe says this can interrupt the script on long input." },
    ],
    [
      "regex, a .* that does not start an alternative",
      "return /a.*b/;",
      { rule: "regex", severity: "warning", line: 1, column: 8, message: "Avoid regular expressions; even simple ones cost many instructions." },
    ],
    [
      "open-ended-loop, while",
      "while (page.url) {} return 1;",
      { rule: "open-ended-loop", severity: "warning", line: 1, column: 1, message: "while loop has no fixed bound; Adobe asks for limited for loops (50 iterations max)." },
    ],
    [
      "open-ended-loop, for",
      "for (var i = 0; i < page.url.length; i++) {} return 1;",
      { rule: "open-ended-loop", severity: "warning", line: 1, column: 1, message: "Cannot determine a simple fixed iteration count; use a counter with literal bounds and a matching increment or decrement." },
    ],
    [
      "loop-iterations, one loop",
      "for (var i = 0; i < 60; i++) {} return 1;",
      { rule: "loop-iterations", severity: "warning", line: 1, column: 1, message: "for loop has 60 iterations; Adobe recommends at most 50." },
    ],
    [
      "loop-iterations, in total",
      "for (var i = 0; i < 10; i++) { for (var j = 0; j < 6; j++) {} } return 1;",
      { rule: "loop-iterations", severity: "warning", message: "Loops run 70 iterations in total (every pass of every loop, nested loops multiply); Adobe's limit is 50 loop iterations per script." },
    ],
    [
      "recursion",
      "function f() { f(); } return 1;",
      { rule: "recursion", severity: "warning", line: 1, column: 16, message: "f() calls itself; Adobe says to avoid recursion." },
    ],
    ["no-return", "var x = 1;", { rule: "no-return", severity: "warning", message: "Script never returns, so user.<name> is never set." }],
    [
      "instruction-estimate",
      "var s = 0; for (var i = 0; i < 20; i++) { s += parseInt('1', 10); } return s;",
      {
        rule: "instruction-estimate",
        severity: "warning",
        message: "Estimated 2252 instructions (calls cost 100 each, loop bodies count once per iteration); Target disables scripts over 2000. The real count depends on input data.",
      },
    ],
  ])("%s", (_, source, problem) => {
    expect(problems(source)).toEqual([problem]);
  });

  it("forbidden-global leaves other bracket reads alone", () => {
    expect(problems("var a = [[1]]; var o = {}; return a[0][1] + o['x']['y'] + o['constructor'];")).toEqual([]);
  });

  it("no-try-catch", () => {
    expect(lint("return 1;").problems).toEqual([noTry]);
  });

  it("dependent-script", () => {
    expect(problems("return user.get('other');", { name: "self", otherScriptNames: ["self", "other"] })).toEqual([
      { rule: "dependent-script", severity: "warning", line: 1, column: 8, message: "Reads another profile script (user.other); execution order is not guaranteed, so the value may be stale." },
    ]);
  });

  it("es5-syntax gives acorn's message without its position, and the position as line and column", () => {
    expect(problems("\n".repeat(11) + "var abcdefghijk = ;")).toEqual([
      { rule: "es5-syntax", severity: "error", line: 12, column: 19, message: "Not valid ES5 (Target runs Rhino): Unexpected token" },
    ]);
  });

  it("the account-wide rules", () => {
    const heavy = "var s = 0; for (var i = 0; i < 20; i++) { s += parseInt('1', 10); } return s;";
    const scripts = ["a", "b", "c"].map((name) => ({ name, source: heavy }));
    expect(lintAll(scripts, { maxActiveScripts: 2 }).problems).toEqual([
      { rule: "total-instructions", severity: "warning", message: "All scripts together estimate 6756 instructions per mbox call; Adobe recommends fewer than 5000." },
      { rule: "max-active-scripts", severity: "warning", message: "3 active scripts; Adobe says not to exceed 2." },
    ]);
  });
});

describe("which reads count as another script's result", () => {
  const read = (source: string) => problems(`return ${source};`, { name: "self", otherScriptNames: ["other", "auser.b"] }).map((p) => p.rule);

  it("only user.get with a string naming another script", () => {
    expect(read("user.get('user.other')")).toEqual(["dependent-script"]);
    expect(read("user.get('auser.b')")).toEqual(["dependent-script"]);
    for (const fine of ["user.get()", "user.get(1)", "profile.get('other')", "user.getLocal('other')", "user.get('self')"]) {
      expect(read(fine), fine).toEqual([]);
    }
  });
});

describe("recs-prefix", () => {
  it("looks only at the start of the name", () => {
    expect(problems("return 1;", { name: "topRecsAttributeRegion" })).toEqual([]);
  });
});

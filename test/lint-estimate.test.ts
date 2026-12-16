import { describe, expect, it } from "vitest";
import { lint } from "../src/lint.js";

/**
 * The estimate counts one per AST node and 100 per call or `new`; a for loop with literal
 * bounds counts its test, update and body once per iteration, its init once.
 */
describe("instruction estimate, node by node", () => {
  it.each([
    // Program, ReturnStatement, NewExpression (100), Identifier
    ["a new expression costs a call", "return new Date();", 103],
    // Program, ReturnStatement, Literal: the regex's pattern and flags are not nodes
    ["a regex literal is one node", "return /a/;", 3],
    // Program 1, For 1, init 4 (var, declarator, i, 0), then 3 x (test 3 + update 2 + body 103), return 2
    ["a counted loop multiplies test, update and body", "for (var i = 0; i < 3; i++) { f(); } return 1;", 332],
    // the same with a bound lint cannot read: everything once
    ["a loop it cannot count counts once", "for (var i = 0; i < n; i++) { f(); } return 1;", 116],
  ])("%s", (_, source, n) => {
    expect(lint(source).stats.estimatedInstructions).toBe(n);
  });

  it("counts regex literals in stats.regexes", () => {
    expect(lint("return /a/.test(page.url) || /b/.test(page.url);").stats.regexes).toBe(2);
  });
});

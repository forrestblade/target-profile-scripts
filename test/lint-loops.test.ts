import { describe, expect, it } from "vitest";
import { lint } from "../src/lint.js";

/** The loop problems of a script that declares o, j and n, as "rule: first words". */
const loops = (loop: string) =>
  lint(`try {\nvar o = {}, j = 0, n = 3;\n${loop}\nreturn 1;\n} catch (e) {\n  return 0;\n}`)
    .problems.filter((p) => p.rule === "loop-iterations" || p.rule === "open-ended-loop")
    .map((p) => `${p.rule}: ${p.message.split(";")[0]}`);
const openEnded = "open-ended-loop: Cannot determine a simple fixed iteration count";
const count = (n: number) => `loop-iterations: for loop has ${n} iterations`;

describe("for loops lint cannot count", () => {
  it.each([
    ["a counter declared with no start", "for (var i; i < 3; i++) {}"],
    ["no init", "for (; j < 3; j++) {}"],
    ["no test", "for (var i = 0; ; i++) { break; }"],
    ["no update", "for (var i = 0; i < 3;) { i++; }"],
    ["a test that is not a comparison", "for (var i = 0; i; i++) {}"],
    ["a property as counter", "for (o.i = 0; o.i < 60; o.i++) {}"],
    ["a test on another variable", "for (var i = 0; j < 60; i++) {}"],
    ["an update of another variable", "for (var i = 0; i < 60; j++) {}"],
    ["a counter that moves away from the bound", "for (var i = 5; i > 0; i++) {}"],
    ["a bound that is not a plain number", "for (var i = 0; i < ~-60; i++) {}"],
    ["a for-in in its body that reuses the counter", "for (var i = 0; i < 3; i++) { for (i in o) {} }"],
    ["a for-in var in its body that reuses the counter", "for (var i = 0; i < 3; i++) { for (var i in o) {} }"],
    ["another declarator that moves the counter", "for (var i = 0, k = i++; i < 3; i++) {}"],
    ["another declarator that assigns the counter", "for (var i = 0, k = (i = -100); i < 3; i++) {}"],
    ["the counter declared twice", "for (var i = 0, i = -100; i < 3; i++) {}"],
    ["the counter declared twice, the literal last", "for (var i = -100, i = 0; i < 3; i++) {}"],
    ["an update list that also moves the counter", "for (var i = 0, k = 10; i < 3; i++, i++) {}"],
    ["an update list that also assigns the counter", "for (var i = 0, k = 10; i < 3; i++, i = -100) {}"],
    ["an update list without the counter", "for (var i = 0, k = 10; i < 3; k++, k--) {}"],
    ["an init list that also assigns the counter", "for (i = 0, i = -100; i < 3; i++) {}"],
    ["an init list that moves the counter", "for (i = 0, k = i++; i < 3; i++) {}"],
    ["a unary minus as update", "for (var i = 60; i > 0; -i) {}"],
    ["an init without the counter", "for (var k = 0; i < 60; i++) {}"],
    ["an init list without the counter", "for (k = 0, m = 1; i < 60; i++) {}"],
  ])("calls a loop with %s open-ended, without throwing", (_, loop) => {
    expect(loops(loop).filter((p) => !p.startsWith("open-ended-loop: for-in"))).toEqual([openEnded]);
  });

  it("names a for-in loop as such", () => {
    expect(lint("for (var k in page) {} return 1;").problems.find((p) => p.rule === "open-ended-loop")?.message).toBe(
      "for-in loop has no fixed bound; Adobe asks for limited for loops (50 iterations max).",
    );
  });
});

describe("for loops lint counts", () => {
  it.each([
    ["a unary plus on the bounds", "for (var i = +0; i < +60; i++) {}", 60],
    ["a decreasing counter with >", "for (var i = 60; i > 9; i--) {}", 51],
    ["a decreasing counter with >=", "for (var i = 60; i >= 9; i--) {}", 52],
    ["a long loop that does not start at 0", "for (var i = 1; i < 200001; i++) {}", 200000],
    ["a long loop with <=", "for (var i = 0; i <= 200000; i++) {}", 200001],
    ["a long decreasing loop with >=", "for (var i = 200000; i >= 0; i--) {}", 200001],
    ["a counter declared first beside another variable", "for (var i = 0, k = 10; i < 60; i++) {}", 60],
    ["a counter declared last beside another variable", "for (var k = 10, i = 0; i < 60; i++) {}", 60],
    ["a counter between variables without a start", "for (var k, i = 0, m; i < 60; i++) {}", 60],
    ["an update list that moves another variable too", "for (var i = 0, k = 10; i < 60; i++, k--) {}", 60],
    ["an update list with the counter last", "for (var i = 0, k = 10; i < 60; k--, i++) {}", 60],
    ["an init list of assignments", "for (i = 0, k = 10; i < 60; i++, k--) {}", 60],
    ["an init list with the counter last", "for (k = 10, i = 0; i < 60; i++) {}", 60],
  ])("counts %s", (_, loop, n) => {
    expect(loops(loop)).toEqual([count(n)]);
  });

  it("does not warn for a short loop that declares several variables", () => {
    expect(loops("for (var i = 0, k = 10; i < 5; i++) {}")).toEqual([]);
  });

  it("warns once for one loop over the limit, not again for the script's total", () => {
    expect(loops("for (var i = 0; i < 60; i++) {}")).toEqual([count(60)]);
  });

  it("counts loops in stats.loops", () => {
    expect(lint("while (n) {} do {} while (n); for (var k in page) {} for (var i = 0; i < 2; i++) {} return 1;").stats.loops).toBe(4);
  });
});

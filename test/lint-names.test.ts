import { describe, expect, it } from "vitest";
import { lint } from "../src/lint.js";

/** Rule ids and the name each problem is about, for a script wrapped in try/catch with a return. */
const found = (body: string) =>
  lint(`try {\n${body}\nreturn 1;\n} catch (err) {\n  return 0;\n}`).problems.map((p) => `${p.rule}: ${p.message.split(" ")[0]}`);

describe("names a script may read", () => {
  it("knows every ES5 global and Target object it lists", () => {
    const names = [
      "page", "landing", "referrer", "mbox", "profile", "user", "crs",
      "undefined", "NaN", "Infinity", "arguments",
      "Object", "Array", "String", "Number", "Boolean", "Math", "Date", "RegExp", "JSON",
      "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError",
      "parseInt", "parseFloat", "isNaN", "isFinite",
      "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "escape", "unescape",
    ];
    expect(found(`var all = [${names.join(", ")}];`)).toEqual([]);
  });

  it.each([["Function"], ["importScripts"], ["eval"], ["fetch"]])("calls %s a forbidden global, not an undefined one", (name) => {
    expect(found(`var x = ${name};`)).toEqual([`forbidden-global: ${name}`]);
  });

  it("flags a forbidden global used as an object value but not as a key", () => {
    expect(found("var o = { fetch: 1, a: fetch };")).toEqual(["forbidden-global: fetch"]);
  });

  it("counts catch parameters and function expression parameters as declared", () => {
    expect(found("try { x(); } catch (e) { var m = e.message; }")).toEqual(["undefined-variable: x"]);
    expect(found("var f = function (a, b) { return a + b; }; f(1, 2);")).toEqual([]);
  });

  it("does not read a label after break or continue as a variable", () => {
    expect(found("outer: for (var i = 0; i < 3; i++) { if (i) continue outer; break outer; }")).toEqual([]);
  });

  it.each([
    ["the object of a member read", "var a = foo.bar;"],
    ["a computed member", "var a = mbox[foo];"],
    ["an object literal value", "var o = { a: foo };"],
    ["a var initialiser", "var a = foo;"],
    ["the operand of !", "var a = !foo;"],
    ["the operand of a minus", "var a = -foo;"],
  ])("reports an undeclared name as %s", (_, body) => {
    expect(found(body)).toEqual(["undefined-variable: foo"]);
  });

  it("does not report typeof on an undeclared name, or a property name", () => {
    expect(found("var a = typeof foo; var b = page.foo; var o = { foo: 1 };")).toEqual([]);
  });

  it("calls a script with no name 'script'", () => {
    expect(lint("return 1;").name).toBe("script");
  });
});

import { describe, expect, it } from "vitest";
import { lint } from "../src/lint.js";

describe("regex rule on RegExp", () => {
  // RegExp('a') without `new` builds a regex just as new RegExp('a') does (ES5 15.10.3.1).
  it.each([["new RegExp('a')"], ["RegExp('a')"]])("warns about %s and counts it", (expr) => {
    const r = lint(`try { return ${expr}.test(page.url); } catch (e) { return false; }`);
    expect(r.problems.map((p) => [p.rule, p.severity, p.message])).toEqual([
      ["regex", "warning", "Avoid regular expressions; even simple ones cost many instructions."],
    ]);
    expect(r.stats.regexes).toBe(1);
  });

  it("leaves other calls named like it alone", () => {
    const r = lint("try { return page.RegExp('a') + new page.RegExp('b'); } catch (e) { return false; }");
    expect(r.problems).toEqual([]);
    expect(r.stats.regexes).toBe(0);
  });
});

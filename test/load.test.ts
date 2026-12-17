import { describe, expect, it } from "vitest";
import { loadScript, loadScripts } from "../src/load.js";

describe("loadScript", () => {
  it("names a script after its file without the extension", () => {
    const script = loadScript("scripts/visitCount.js");
    expect(script.name).toBe("visitCount");
    expect(script.source).toContain("return");
  });

  it("loads several scripts in order", () => {
    const names = loadScripts(["scripts/qaFlag.js", "scripts/deviceClass.js"]).map((s) => s.name);
    expect(names).toEqual(["qaFlag", "deviceClass"]);
  });

  it("throws on a missing file", () => {
    expect(() => loadScript("scripts/does-not-exist.js")).toThrow(/ENOENT/);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/command.js";
import { roomy } from "./helpers.js";

// The same command line as test/cli.test.ts, run in this process so coverage sees it.
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "target-ps-command-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function file(name: string, text: string): string {
  const path = join(tmp, name);
  writeFileSync(path, text);
  return path;
}

/** Runs `target-ps`; `run` gets a roomy --timeout unless the test sets one (see test/helpers.ts). */
function targetPs(...argv: string[]) {
  if (argv[0] === "run" && !argv.some((a) => a.startsWith("--timeout"))) argv = [...argv, `--timeout=${roomy.timeoutMs}`];
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

const visitCount = root("scripts/visitCount.js");
const purchaseCount = root("scripts/purchaseCount.js");
const requests = root("examples/requests.json");
const throws = file("throws.js", "if (mbox.name == 'orderConfirmPage') { throw new Error('boom'); }\nreturn 1;\n");

describe("main", () => {
  it("prints usage on stderr and exits 2 with no command", () => {
    const r = targetPs();
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("target-ps lint <script.js>");
    expect(r.stdout).toBe("");
  });

  it("prints help and the version on stdout", () => {
    expect(targetPs("-h")).toMatchObject({ code: 0, stderr: "" });
    expect(targetPs("-h").stdout).toContain("--requests <file>");
    expect(targetPs("-v").stdout).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("rejects unknown options and commands with exit 2", () => {
    expect(targetPs("--nope")).toMatchObject({ code: 2 });
    expect(targetPs("--nope").stderr).toMatch(/^target-ps: unknown option --nope\ntarget-ps: Adobe Target/);
  });

  it("names a mistyped option and suggests the one it is close to", () => {
    const r = targetPs("run", visitCount, "--request", requests);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^target-ps: unknown option --request \(did you mean --requests\?\)\ntarget-ps: Adobe Target/);
    expect(targetPs("run", visitCount, "--tabel").stderr).toMatch(/^target-ps: unknown option --tabel \(did you mean --table\?\)\n/);
    expect(targetPs("run", visitCount, "-x").stderr).toMatch(/^target-ps: unknown option -x\n/);
  });

  it("says which option is missing its value", () => {
    const r = targetPs("run", visitCount, "--requests");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/^target-ps: --requests needs a value\ntarget-ps: Adobe Target/);
    expect(targetPs("run", visitCount, "--requests", requests, "--timeout").stderr).toMatch(/^target-ps: --timeout needs a value\n/);
    expect(main(["run", visitCount, "--requests"], { out: () => {}, err: (l) => expect(l).toMatch(/^target-ps: --requests needs a value\n/) })).toBe(2);
    expect(targetPs("run", visitCount, "--json=yes").stderr).toMatch(/^target-ps: Option '--json' does not take an argument\ntarget-ps: Adobe Target/);
    expect(targetPs("frobnicate").stderr).toMatch(/^target-ps: unknown command: frobnicate\ntarget-ps: Adobe Target/);
  });

  it("checks a negative number given after a space as the value it is", () => {
    const r = targetPs("run", visitCount, "--requests", requests, "--timeout", "-5");
    expect(r).toMatchObject({ code: 2, stdout: "" });
    expect(r.stderr).toBe(`target-ps: --timeout needs a whole number of milliseconds from 1 to 4294967295, got -5`);
    expect(targetPs("run", visitCount, "--requests", requests, "--lifetime", "-3").stderr).toBe("target-ps: --lifetime needs a number of days above 0, got -3");
    expect(targetPs("run", visitCount, "--requests", requests, "--lifetime", "-.5").stderr).toBe("target-ps: --lifetime needs a number of days above 0, got -.5");
    // A word that starts with a dash and is not a number is still an option left without its value.
    expect(targetPs("run", visitCount, "--requests", requests, "--timeout", "--json").stderr).toMatch(/^target-ps: --timeout needs a value\n/);
    expect(targetPs("run", visitCount, "--timeout", "-5", "--requests").stderr).toMatch(/^target-ps: --requests needs a value\n/);
    // After `--` every word is a file name, even one that looks like an option.
    expect(targetPs("run", "--requests", requests, "--", "--timeout", "-5").stderr).toBe("target-ps: cannot read script --timeout: ENOENT: no such file or directory");
  });

  describe("lint", () => {
    it("needs at least one file and says so", () => {
      const r = targetPs("lint");
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/^target-ps: lint needs at least one script file\ntarget-ps: Adobe Target/);
    });

    it("reports ok scripts with their size and estimate", () => {
      const r = targetPs("lint", visitCount);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^ok {3}visitCount {2}\d+ chars, ~\d+ instructions, 0 errors, 0 warnings$/);
      expect(r.stdout).not.toContain("all ");
    });

    it("lists each problem with rule and position and exits 1", () => {
      const r = targetPs("lint", root("test/fixtures/non-es5.js"));
      expect(r.code).toBe(1);
      expect(r.stdout).toMatch(/^FAIL non-es5/);
      expect(r.stdout).toMatch(/^ {2}error {3}es5-syntax .*\(\d+:\d+\)$/m);
    });

    it("prints a warning without a position and still exits 0", () => {
      const long = file("tooLong.js", `var s = "${"x".repeat(2100)}";\nreturn s.length;\n`);
      const r = targetPs("lint", long);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^ok {3}tooLong .*1 warnings$/m);
      expect(r.stdout).toMatch(/^ {2}warning max-length .*\S$/m);
      expect(r.stdout).not.toMatch(/max-length.*\(\d+:\d+\)/);
    });

    it("prints account-wide problems when there are too many scripts", () => {
      const r = targetPs("lint", ...Array.from({ length: 301 }, (_, i) => file(`s${i}.js`, "return 1;\n")));
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^all 301 scripts {2}~\d+ instructions per mbox call$/m);
      expect(r.stdout).toMatch(/^ {2}warning max-active-scripts/m);
    });

    it("fails two scripts with the same name, as run refuses them", () => {
      const other = file("visitCount.js", "return 5;\n");
      const r = targetPs("lint", visitCount, other);
      expect(r.code).toBe(1);
      expect(r.stdout.match(/^ok {3}visitCount /gm)).toHaveLength(2);
      expect(r.stdout).toMatch(/^all 2 scripts .*\n {2}error {3}duplicate-name {7}2 scripts are named visitCount; Target needs a different name for each/m);
    });

    it("reports a missing script in one line", () => {
      const missing = join(tmp, "missing.js");
      const r = targetPs("lint", missing);
      expect(r.code).toBe(2);
      // Node's message ends with ", open '<path>'"; the path is named once.
      expect(r.stderr).toBe(`target-ps: cannot read script ${missing}: ENOENT: no such file or directory`);
    });

    it("names a folder given as a script", () => {
      const r = targetPs("lint", visitCount, tmp);
      expect(r.code).toBe(2);
      expect(r.stderr).toBe(`target-ps: cannot read script ${tmp}: EISDIR: illegal operation on a directory, read`);
    });
  });

  describe("run", () => {
    it("needs scripts and --requests and says which is missing", () => {
      const noRequests = targetPs("run", visitCount);
      expect(noRequests.code).toBe(2);
      expect(noRequests.stderr).toMatch(/^target-ps: run needs --requests <file>\ntarget-ps: Adobe Target/);
      const noScripts = targetPs("run", "--requests", requests);
      expect(noScripts.code).toBe(2);
      expect(noScripts.stderr).toMatch(/^target-ps: run needs at least one script file\n/);
    });

    it("prints every request, every script result and the final attributes", () => {
      const r = targetPs("run", purchaseCount, "--requests", requests);
      expect(r.code).toBe(0);
      const lines = r.stdout.split("\n");
      expect(lines[0]).toBe("#1 home  https://shop.example.com/?utm_campaign=spring");
      expect(lines[1]).toBe("   purchaseCount -> 0");
      expect(lines).toContain("   purchaseCount -> 1");
      expect(lines.at(-1)).toBe('final user.*: {"purchaseCount":2}');
    });

    it("says (no change) when a script returns nothing", () => {
      const quiet = file("quiet.js", "if (mbox.name == 'home') { return 'seen'; }\n");
      const r = targetPs("run", quiet, "--requests", requests);
      expect(r.stdout.split("\n").slice(0, 4)).toEqual([
        "#1 home  https://shop.example.com/?utm_campaign=spring",
        "   quiet -> \"seen\"",
        "#2 orderConfirmPage",
        "   quiet -> (no change)",
      ]);
    });

    it("names a request without an mbox", () => {
      const r = targetPs("run", visitCount, "--requests", file("nombox.json", '[{ "user": { "isNewSession": true } }]'));
      expect(r.stdout.split("\n")[0]).toBe("#1 (no mbox)");
      const t = targetPs("run", visitCount, "--requests", file("nombox2.json", "[{}]"), "--table");
      expect(t.stdout).toContain("(no mbox)");
    });

    it("prints script errors inline and exits 1", () => {
      const r = targetPs("run", throws, "--requests", requests);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("   throws -> ERROR boom");
    });

    it("marks errors in the table and lists them on stderr", () => {
      const r = targetPs("run", throws, visitCount, "--requests", requests, "--table");
      expect(r.code).toBe(1);
      const rows = r.stdout.split("\n").map((l) => l.split(/\s+/));
      expect(rows[0]).toEqual(["#", "mbox", "throws", "visitCount"]);
      expect(rows[2]).toEqual(["1", "home", "1", "1"]);
      expect(rows[3]).toEqual(["2", "orderConfirmPage", "ERROR", "1"]);
      expect(r.stderr.split("\n")).toEqual(["#2 throws: boom", "#3 throws: boom", "#4 throws: boom"]);
    });

    it("leaves a table cell empty until a script sets a value and shows objects as JSON", () => {
      const obj = file("obj.js", "if (mbox.name == 'home') { return; }\nreturn { n: 1 };\n");
      const r = targetPs("run", obj, "--requests", requests, "--table");
      const lines = r.stdout.split("\n");
      expect(lines[2].trimEnd()).toBe("1  home");
      expect(lines[3]).toContain('{"n":1}');
    });

    it("refuses a script whose name is over Target's 50 characters, as input", () => {
      const long = file(`${"n".repeat(51)}.js`, "return 1;\n");
      const r = targetPs("run", long, "--requests", requests);
      expect(r).toMatchObject({ code: 2, stdout: "" });
      expect(r.stderr).toBe(`target-ps: script name ${"n".repeat(51)} is 51 characters; Target allows at most 50`);
      expect(targetPs("run", file(`${"n".repeat(50)}.js`, "return 1;\n"), "--requests", requests).code).toBe(0);
    });

    it("prints NaN and Infinity as stored, not as JSON's null", () => {
      const odd = file("odd.js", "if (mbox.name == 'a') { return 0 / 0; }\nif (mbox.name == 'b') { return 1 / 0; }\nreturn -1 / 0;\n");
      const steps = file("abc.json", '[{"mbox":{"name":"a"}},{"mbox":{"name":"b"}},{"mbox":{"name":"c"}}]');
      const plain = targetPs("run", odd, "--requests", steps);
      expect(plain.code).toBe(0);
      expect(plain.stdout.split("\n")).toEqual(["#1 a", "   odd -> NaN", "#2 b", "   odd -> Infinity", "#3 c", "   odd -> -Infinity", 'final user.*: {"odd":-Infinity}']);
      const table = targetPs("run", odd, "--requests", steps, "--table");
      expect(table.stdout.split("\n").slice(2).map((l) => l.split(/\s+/).at(-1))).toEqual(["NaN", "Infinity", "-Infinity"]);
      // JSON has no NaN or Infinity: stdout stays JSON and stderr says what null stands for.
      const json = targetPs("run", odd, "--requests", steps, "--json");
      expect(json.code).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual({ odd: null });
      expect(json.stderr).toBe("user.odd is -Infinity, which JSON shows as null");
    });

    it("adds an info line for a value over Adobe's recommended 256 characters, without failing", () => {
      const long = file("long.js", "return new Array(301).join('x');\n");
      const one = file("one.json", '[{"mbox":{"name":"a"}}]');
      const info = "info: Adobe recommends a return value of no more than 256 characters, for performance; this one is 300";
      const plain = targetPs("run", long, "--requests", one);
      expect(plain.code).toBe(0);
      expect(plain.stdout.split("\n")).toEqual(["#1 a", `   long -> "${"x".repeat(300)}"`, `      ${info}`, `final user.*: {"long":"${"x".repeat(300)}"}`]);
      // --json and --table keep stdout for data, so the note goes to stderr like an error, marked info.
      for (const mode of ["--json", "--table"]) {
        const r = targetPs("run", long, "--requests", one, mode);
        expect(r.code, mode).toBe(0);
        expect(r.stderr, mode).toBe(`#1 long: ${info}`);
      }
      expect(JSON.parse(targetPs("run", long, "--requests", one, "--json").stdout)).toEqual({ long: "x".repeat(300) });
    });

    it("reports a return value that cannot be stored instead of crashing, in every output mode", () => {
      const bad = file("badjson.js", "return { toJSON: function () { throw new Error('nope'); } };\n");
      const hang = file("hang.js", "return { get x() { for (;;) {} } };\n");
      const one = file("one.json", '[{"mbox":{"name":"a"}}]');
      // bad never spends its budget, so it gets the roomy one. hang spends it on each run; 1 s
      // lets the body finish first on a busy machine, and one request keeps that to 3 s.
      for (const [script, budget] of [
        [bad, String(roomy.timeoutMs)],
        [hang, "1000"],
      ]) {
        const plain = targetPs("run", script, visitCount, "--requests", one, "--timeout", budget);
        expect(plain.code).toBe(1);
        expect(plain.stdout).toMatch(/-> ERROR returned value cannot be stored: /);
        expect(plain.stdout.split("\n").at(-1)).toBe('final user.*: {"visitCount":1}');
        const json = targetPs("run", script, visitCount, "--requests", one, "--json", "--timeout", budget);
        expect(json.code).toBe(1);
        expect(JSON.parse(json.stdout)).toEqual({ visitCount: 1 });
        const table = targetPs("run", script, "--requests", one, "--table", "--timeout", budget);
        expect(table.code).toBe(1);
        expect(table.stderr).toMatch(/^#1 \w+: returned value cannot be stored: /);
      }
    });

    it("prints each script error to stderr with --json, keeping stdout JSON", () => {
      const r = targetPs("run", throws, visitCount, "--requests", requests, "--json");
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ throws: 1, visitCount: 1 });
      expect(r.stderr.split("\n")).toEqual(["#2 throws: boom", "#3 throws: boom", "#4 throws: boom"]);
    });

    it("prints only the final attributes with --json", () => {
      const r = targetPs("run", purchaseCount, "--requests", requests, "--json");
      expect(JSON.parse(r.stdout)).toEqual({ purchaseCount: 2 });
    });

    it("refuses two scripts with the same name, since one result would hide the other", () => {
      const other = file("visitCount.js", "return 5;\n");
      const r = targetPs("run", visitCount, other, "--requests", requests);
      expect(r).toMatchObject({ code: 2, stdout: "" });
      expect(r.stderr).toBe(`target-ps: two scripts are named visitCount (${visitCount} and ${other}); Target needs a different name for each`);
    });

    it("refuses --json with --table instead of dropping one", () => {
      const r = targetPs("run", visitCount, "--requests", requests, "--json", "--table");
      expect(r).toMatchObject({ code: 2, stdout: "", stderr: "target-ps: choose --json or --table, not both" });
    });

    it("checks --lifetime", () => {
      for (const bad of ["0", "-3", "soon"]) {
        const r = targetPs("run", visitCount, "--requests", requests, `--lifetime=${bad}`);
        expect(r.code).toBe(2);
        expect(r.stderr).toBe(`target-ps: --lifetime needs a number of days above 0, got ${bad}`);
      }
      expect(targetPs("run", visitCount, "--requests", requests, "--lifetime", "14", "--json").code).toBe(0);
    });

    it("checks --timeout and gives each script that budget", () => {
      for (const bad of ["0", "-3", "soon", "Infinity", "1e10", "4294967296", "1.5", "0x10", " 7", ""]) {
        const r = targetPs("run", visitCount, "--requests", requests, `--timeout=${bad}`);
        expect(r.code, bad).toBe(2);
        expect(r.stderr).toBe(`target-ps: --timeout needs a whole number of milliseconds from 1 to 4294967295, got ${bad}`);
      }
      expect(targetPs("run", visitCount, "--requests", requests, "--timeout", "4294967295").code).toBe(0);
      const loop = file("loop.js", "for (;;) {}\n");
      const r = targetPs("run", loop, "--requests", requests, "--timeout", "7");
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("loop -> ERROR Script execution timed out after 7ms");
    });

    it("reports a request of the wrong shape in one line instead of crashing", () => {
      const cases: [string, string][] = [
        ["[null]", "request #1 must be an object"],
        ['[{}, {"user": null}]', "request #2 has user null; it must be an object"],
        ['[{"mbox": "home"}]', 'request #1 has mbox "home"; it must be an object'],
        ['[{"now": "today"}]', 'request #1 has now "today"; it must be a number'],
        ['[{"mbox": {"params": null}}]', "request #1 has mbox.params null; it must be an object"],
        ['[{"user": {"activeCampaigns": 5}}]', "request #1 has user.activeCampaigns 5; it must be an array"],
        [
          '[{"mbox": {"name": "thanks", "params": {"orderId": "A1", "orderTotal": 19.99}}}]',
          "request #1 has mbox.params.orderTotal 19.99; it must be a string, as Target sends parameters as text",
        ],
        ['[{}, {"profile": {"params": {"vip": true}}}]', "request #2 has profile.params.vip true; it must be a string, as Target sends parameters as text"],
      ];
      for (const [json, problem] of cases) {
        const path = file("shape.json", json);
        const r = targetPs("run", visitCount, "--requests", path);
        expect(r.code, json).toBe(2);
        expect(r.stderr, json).toBe(`target-ps: ${path}: ${problem}`);
        expect(r.stdout, json).toBe("");
      }
    });

    it("reports a requests file that is missing, not JSON or not an array", () => {
      const none = join(tmp, "none.json");
      expect(targetPs("run", visitCount, "--requests", none).stderr).toBe(`target-ps: cannot read requests ${none}: ENOENT: no such file or directory`);
      const bad = file("bad.json", "[{");
      expect(targetPs("run", visitCount, "--requests", bad).stderr).toContain(`target-ps: ${bad} is not valid JSON: `);
      // Node quotes the input around the mistake, line breaks included; the message stays one line.
      const comma = file("comma.json", '[{"mbox": {"name": "a"}},\n]\n');
      const r = targetPs("run", visitCount, "--requests", comma);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(new RegExp(`^target-ps: ${comma} is not valid JSON: \\S`));
      expect(r.stderr).not.toContain("\n");
      const obj = file("obj.json", "{}");
      expect(targetPs("run", visitCount, "--requests", obj)).toMatchObject({
        code: 2,
        stderr: `target-ps: ${obj} must hold a JSON array of requests`,
      });
    });
  });
});

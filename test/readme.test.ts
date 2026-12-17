import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/command.js";
import { roomy } from "./helpers.js";

// Every ```console block in the README is a transcript: `$ target-ps ...` lines are run
// through the command line from the repo root, and the lines up to the next `$`
// must be exactly what it prints (stdout and stderr in order, trailing spaces
// ignored). `$ echo $?` must be followed by the exit code of the command before it.
const root = fileURLToPath(new URL("../", import.meta.url));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

interface Step {
  command: string;
  expected: string[];
}

function transcripts(markdown: string): Step[][] {
  const blocks = [...markdown.matchAll(/^```console\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
  return blocks.map((block) => {
    const steps: Step[] = [];
    for (const line of block.replace(/\n$/, "").split("\n")) {
      if (line.startsWith("$ ")) steps.push({ command: line.slice(2), expected: [] });
      else if (steps.length) steps[steps.length - 1].expected.push(line);
      else throw new Error(`console block must start with a $ line: ${line}`);
    }
    return steps;
  });
}

/** Expands `dir/*.ext` the way the shell would, from the repo root. */
function expand(arg: string): string[] {
  const m = /^(.*\/)\*(\.\w+)$/.exec(arg);
  if (!m) return [arg];
  return readdirSync(root + m[1])
    .filter((f) => f.endsWith(m[2]))
    .sort()
    .map((f) => m[1] + f);
}

const trim = (lines: string[]) => {
  const out = lines.map((l) => l.trimEnd());
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
};

const blocks = transcripts(readme);

describe("README transcripts", () => {
  it("has transcripts for every command and option", () => {
    const commands = blocks.flat().map((s) => s.command);
    for (const needle of ["target-ps lint ", "target-ps run ", "--requests", "--json", "--table", "--lifetime", "--timeout", "target-ps --help", "target-ps --version"]) {
      expect(commands.some((c) => c.includes(needle)), needle).toBe(true);
    }
  });

  blocks.forEach((steps, b) => {
    it(`block ${b + 1}: ${steps[0].command}`, () => {
      const cwd = process.cwd();
      process.chdir(root);
      try {
        let lastCode: number | undefined;
        for (const step of steps) {
          if (step.command === "echo $?") {
            expect(lastCode, "echo $? needs a command before it").not.toBeUndefined();
            expect(trim(step.expected)).toEqual([String(lastCode)]);
            continue;
          }
          const [bin, ...args] = step.command.split(/\s+/);
          expect(bin, step.command).toBe("target-ps");
          // The transcripts show the default budget; a busy machine needs more room (see test/helpers.ts).
          if (args[0] === "run" && !args.includes("--timeout")) args.push("--timeout", String(roomy.timeoutMs));
          const printed: string[] = [];
          const sink = (text: string) => printed.push(...text.split("\n"));
          lastCode = main(args.flatMap(expand), { out: sink, err: sink });
          expect(trim(printed), step.command).toEqual(trim(step.expected));
        }
      } finally {
        process.chdir(cwd);
      }
    });
  });
});

#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { lintAll, type Problem } from "./lint.js";
import { loadScripts } from "./load.js";
import type { RequestInput } from "./run.js";
import { simulate, type Simulation } from "./simulate.js";

const USAGE = `tps: Adobe Target profile scripts, locally

  tps lint <script.js>...                 check scripts against Target's limits (exit 1 on errors)
  tps run <script.js>... --requests f.json  replay a JSON array of requests through the scripts
  tps --help | --version

Options for run:
  --requests <file>   JSON array of requests: { mbox: {name, params}, page, landing, referrer, profile, user, now }
  --json              print the final user.* attributes as JSON only
  --table             print user.* after every request as a table, one column per script
  --lifetime <days>   drop the visitor's profile after this many idle days (Target's default is 14)
`;

class InputError extends Error {}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

function readScripts(files: string[]) {
  try {
    return loadScripts(files);
  } catch (err) {
    throw new InputError(`cannot read script: ${(err as Error).message}`);
  }
}

function readRequests(file: string): RequestInput[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new InputError(`cannot read requests: ${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new InputError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(data)) throw new InputError(`${file} must hold a JSON array of requests`);
  return data as RequestInput[];
}

/** One row per request, one column per script, showing user.* after that request. */
function table(sim: Simulation, names: string[]): string {
  const cell = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
  const header = ["#", "mbox", ...names];
  const rows = sim.steps.map((step, i) => [
    String(i + 1),
    step.request.mbox?.name ?? "(no mbox)",
    ...names.map((n) => (step.results.find((r) => r.name === n)?.error ? "ERROR" : cell(step.attributes[n]))),
  ]);
  const widths = header.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  const line = (r: string[]) => r.map((v, c) => v.padEnd(widths[c])).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

function fmt(p: Problem): string {
  const where = p.line ? `:${p.line}:${p.column ?? 1}` : "";
  return `  ${p.severity.padEnd(7)} ${p.rule.padEnd(20)} ${p.message}${where ? `  (${where.slice(1)})` : ""}`;
}

function cmdLint(files: string[]): number {
  if (files.length === 0) {
    console.error(USAGE);
    return 2;
  }
  const scripts = readScripts(files);
  const account = lintAll(scripts);
  let failed = 0;
  for (const r of account.scripts) {
    const errors = r.problems.filter((p) => p.severity === "error").length;
    const warnings = r.problems.filter((p) => p.severity === "warning").length;
    console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}  ${r.stats.length} chars, ~${r.stats.estimatedInstructions} instructions, ${errors} errors, ${warnings} warnings`);
    for (const p of r.problems) console.log(fmt(p));
    if (!r.ok) failed += 1;
  }
  if (scripts.length > 1) {
    console.log(`all ${scripts.length} scripts  ~${account.totalEstimatedInstructions} instructions per mbox call`);
    for (const p of account.problems) console.log(fmt(p));
  }
  return failed ? 1 : 0;
}

function cmdRun(files: string[], requestsFile: string | undefined, json: boolean, asTable: boolean, lifetime?: string): number {
  if (files.length === 0 || !requestsFile) {
    console.error(USAGE);
    return 2;
  }
  const profileLifetimeDays = lifetime === undefined ? undefined : Number(lifetime);
  if (profileLifetimeDays !== undefined && !(profileLifetimeDays > 0)) {
    throw new InputError(`--lifetime needs a number of days above 0, got ${lifetime}`);
  }
  const scripts = readScripts(files);
  const requests = readRequests(requestsFile);
  const sim = simulate(scripts, requests, { profileLifetimeDays });
  if (json) {
    console.log(JSON.stringify(sim.state.attributes, null, 2));
  } else if (asTable) {
    console.log(table(sim, scripts.map((s) => s.name)));
    for (const { step, result } of sim.errors) console.error(`#${step + 1} ${result.name}: ${result.error?.message}`);
  } else {
    sim.steps.forEach((step, i) => {
      console.log(`#${i + 1} ${step.request.mbox?.name ?? "(no mbox)"}  ${step.request.page ?? ""}`);
      for (const r of step.results) {
        const v = r.error ? `ERROR ${r.error.message}` : r.value === undefined ? "(no change)" : JSON.stringify(r.value);
        console.log(`   ${r.name} -> ${v}`);
      }
    });
    console.log("final user.*:", JSON.stringify(sim.state.attributes));
  }
  return sim.errors.length ? 1 : 0;
}

function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        requests: { type: "string" },
        json: { type: "boolean", default: false },
        table: { type: "boolean", default: false },
        lifetime: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...files] = positionals;

  if (values.version) {
    console.log(version());
    return 0;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command === "lint") return cmdLint(files);
    if (command === "run") return cmdRun(files, values.requests, values.json ?? false, values.table ?? false, values.lifetime);
  } catch (err) {
    if (err instanceof InputError) {
      console.error(`tps: ${err.message}`);
      return 2;
    }
    throw err;
  }
  if (!command) {
    console.error(USAGE);
    return 2;
  }
  console.error(`unknown command: ${command}\n${USAGE}`);
  return 2;
}

process.exit(main(process.argv.slice(2)));

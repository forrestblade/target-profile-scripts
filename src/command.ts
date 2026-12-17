import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LIMITS, lintAll, type Problem } from "./lint.js";
import { loadScript } from "./load.js";
import { type RequestInput, VM_TIMEOUT_MAX_MS as MAX_TIMEOUT_MS } from "./run.js";
import { simulate, type Simulation } from "./simulate.js";

const USAGE = `target-ps: Adobe Target profile scripts, locally

  target-ps lint <script.js>...                 check scripts against Target's limits (exit 1 on errors)
  target-ps run <script.js>... --requests f.json  replay a JSON array of requests through the scripts
  target-ps --help | --version

Options for run:
  --requests <file>   JSON array of requests: { mbox: {name, params}, page, landing, referrer, profile, user, crs, now }
  --json              print the final user.* attributes as JSON only (errors go to stderr)
  --table             print user.* after every request as a table, one column per script
  --lifetime <days>   drop the visitor's profile after this many idle days (Target's default is 14)
  --timeout <ms>      time budget for each script on each request (default 100)
`;

/** Where the command line writes; the binary uses the console, tests capture it. */
export interface Output {
  out(line: string): void;
  err(line: string): void;
}

const consoleOutput: Output = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

class InputError extends Error {}

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

/** Node's file error without its closing ", open '<path>'", since the line already names the file. */
function fileProblem(err: unknown): string {
  const { message, syscall, path } = err as NodeJS.ErrnoException;
  const tail = `, ${syscall} '${path}'`;
  return syscall && path && message.endsWith(tail) ? message.slice(0, -tail.length) : message;
}

function readScripts(files: string[]) {
  return files.map((file) => {
    try {
      return loadScript(file);
    } catch (err) {
      throw new InputError(`cannot read script ${file}: ${fileProblem(err)}`);
    }
  });
}

function readRequests(file: string): RequestInput[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new InputError(`cannot read requests ${file}: ${fileProblem(err)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new InputError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(data)) throw new InputError(`${file} must hold a JSON array of requests`);
  data.forEach((request, i) => {
    const problem = requestProblem(request);
    if (problem) throw new InputError(`${file}: request #${i + 1} ${problem}`);
  });
  return data as RequestInput[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What is wrong with the shape of one request, or undefined. Checks the fields the runner reads. */
function requestProblem(request: unknown): string | undefined {
  if (!isObject(request)) return "must be an object";
  const fields: [string, (v: unknown) => boolean, string][] = [
    ["mbox", isObject, "an object"],
    ["page", (v) => typeof v === "string", "a string"],
    ["landing", (v) => typeof v === "string", "a string"],
    ["referrer", (v) => typeof v === "string", "a string"],
    ["profile", isObject, "an object"],
    ["user", isObject, "an object"],
    ["crs", isObject, "an object"],
    ["now", (v) => typeof v === "number" && Number.isFinite(v), "a number"],
  ];
  for (const [name, ok, what] of fields) {
    if (request[name] !== undefined && !ok(request[name])) return `has ${name} ${JSON.stringify(request[name])}; it must be ${what}`;
  }
  const nested: [Record<string, unknown> | undefined, string, string, (v: unknown) => boolean, string][] = [
    [request.mbox as Record<string, unknown> | undefined, "mbox", "name", (v) => typeof v === "string", "a string"],
    [request.mbox as Record<string, unknown> | undefined, "mbox", "params", isObject, "an object"],
    [request.profile as Record<string, unknown> | undefined, "profile", "params", isObject, "an object"],
    [request.user as Record<string, unknown> | undefined, "user", "headers", isObject, "an object"],
    [request.user as Record<string, unknown> | undefined, "user", "activeCampaigns", Array.isArray, "an array"],
    [request.user as Record<string, unknown> | undefined, "user", "activeActivities", Array.isArray, "an array"],
    [request.user as Record<string, unknown> | undefined, "user", "categoryAffinities", Array.isArray, "an array"],
  ];
  for (const [parent, pname, name, ok, what] of nested) {
    if (parent?.[name] !== undefined && !ok(parent[name])) return `has ${pname}.${name} ${JSON.stringify(parent[name])}; it must be ${what}`;
  }
  // Target hands every mbox and profile parameter to a script as text. A number here would
  // hide the mistake test/lint-limits.test.ts describes: `mbox.param('orderTotal') + 1` concatenates.
  for (const pname of ["mbox", "profile"]) {
    const params = (request[pname] as Record<string, unknown> | undefined)?.params as Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(params ?? {})) {
      if (typeof value !== "string") return `has ${pname}.params.${key} ${JSON.stringify(value)}; it must be a string, as Target sends parameters as text`;
    }
  }
  return undefined;
}

/** A stored value as JSON, except NaN and ±Infinity, which JSON would print as null. */
function shown(v: unknown): string {
  return typeof v === "number" && !Number.isFinite(v) ? String(v) : JSON.stringify(v);
}

/** One row per request, one column per script, showing user.* after that request. */
function table(sim: Simulation, names: string[]): string {
  const cell = (v: unknown) => (v === undefined ? "" : typeof v === "string" ? v : shown(v));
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

function cmdLint(files: string[], io: Output): number {
  if (files.length === 0) {
    io.err(`target-ps: lint needs at least one script file\n${USAGE}`);
    return 2;
  }
  const scripts = readScripts(files);
  const account = lintAll(scripts);
  let failed = 0;
  for (const r of account.scripts) {
    const errors = r.problems.filter((p) => p.severity === "error").length;
    const warnings = r.problems.filter((p) => p.severity === "warning").length;
    io.out(`${r.ok ? "ok  " : "FAIL"} ${r.name}  ${r.stats.length} chars, ~${r.stats.estimatedInstructions} instructions, ${errors} errors, ${warnings} warnings`);
    for (const p of r.problems) io.out(fmt(p));
    if (!r.ok) failed += 1;
  }
  if (scripts.length > 1) {
    io.out(`all ${scripts.length} scripts  ~${account.totalEstimatedInstructions} instructions per mbox call`);
    for (const p of account.problems) io.out(fmt(p));
  }
  return failed || !account.ok ? 1 : 0;
}

function cmdRun(io: Output, files: string[], requestsFile: string | undefined, json: boolean, asTable: boolean, lifetime?: string, timeout?: string): number {
  if (files.length === 0 || !requestsFile) {
    io.err(`target-ps: run needs ${files.length === 0 ? "at least one script file" : "--requests <file>"}\n${USAGE}`);
    return 2;
  }
  if (json && asTable) throw new InputError("choose --json or --table, not both");
  const profileLifetimeDays = lifetime === undefined ? undefined : Number(lifetime);
  if (profileLifetimeDays !== undefined && !(profileLifetimeDays > 0)) {
    throw new InputError(`--lifetime needs a number of days above 0, got ${lifetime}`);
  }
  // Whole milliseconds up to Node's limit for a vm time-out (2^32 - 1, about 50 days).
  const timeoutMs = timeout === undefined ? undefined : /^[0-9]+$/.test(timeout) ? Number(timeout) : NaN;
  if (timeoutMs !== undefined && !(timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new InputError(`--timeout needs a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, got ${timeout}`);
  }
  const scripts = readScripts(files);
  scripts.forEach((s, i) => {
    if (s.name.length > LIMITS.maxNameLength) throw new InputError(`script name ${s.name} is ${s.name.length} characters; Target allows at most ${LIMITS.maxNameLength}`);
    const j = scripts.findIndex((t) => t.name === s.name);
    if (j < i) throw new InputError(`two scripts are named ${s.name} (${files[j]} and ${files[i]}); Target needs a different name for each`);
  });
  const requests = readRequests(requestsFile);
  const sim = simulate(scripts, requests, { profileLifetimeDays, timeoutMs });
  if (json || asTable) {
    io.out(json ? JSON.stringify(sim.state.attributes, null, 2) : table(sim, scripts.map((s) => s.name)));
    if (json) {
      for (const [name, v] of Object.entries(sim.state.attributes)) {
        if (typeof v === "number" && !Number.isFinite(v)) io.err(`user.${name} is ${v}, which JSON shows as null`);
      }
    }
    // stdout stays machine-readable; what went wrong goes to stderr, one line each.
    // Notes on stored values go there too, marked info, in request order.
    sim.steps.forEach((step, i) => {
      for (const r of step.results) {
        if (r.error) io.err(`#${i + 1} ${r.name}: ${r.error.message}`);
        for (const n of r.notes ?? []) io.err(`#${i + 1} ${r.name}: info: ${n}`);
      }
    });
  } else {
    sim.steps.forEach((step, i) => {
      io.out(`#${i + 1} ${step.request.mbox?.name ?? "(no mbox)"}${step.request.page ? `  ${step.request.page}` : ""}`);
      for (const r of step.results) {
        const v = r.error ? `ERROR ${r.error.message}` : r.value === undefined ? "(no change)" : shown(r.value);
        io.out(`   ${r.name} -> ${v}`);
        for (const n of r.notes ?? []) io.out(`      info: ${n}`);
      }
    });
    const attributes = Object.entries(sim.state.attributes).map(([name, v]) => `${JSON.stringify(name)}:${shown(v)}`);
    io.out(`final user.*: {${attributes.join(",")}}`);
  }
  return sim.errors.length ? 1 : 0;
}

const OPTIONS = ["--requests", "--json", "--table", "--lifetime", "--timeout", "--help", "--version"];

/** parseArgs's message, shortened to what a person needs: the option, and the one they likely meant. */
function optionProblem(err: Error & { code?: string }): string {
  const name = /'(-[^'\s]*)/.exec(err.message)?.[1];
  if (!name) return err.message;
  if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const near = OPTIONS.find((o) => editDistance(o, name) <= 2);
    return `unknown option ${name}${near ? ` (did you mean ${near}?)` : ""}`;
  }
  // "argument missing" at the end, "argument is ambiguous" when the next word is another option.
  if (err.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && /argument (missing|is ambiguous)/.test(err.message)) return `${name} needs a value`;
  return err.message.replace(/\s*\n\s*/g, " ");
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/**
 * parseArgs takes `--timeout -5` for an option with no value, since -5 looks like an option.
 * A negative number cannot be one here, so it is joined to its option and checked as a value.
 */
function joinNegativeValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") return [...out, ...argv.slice(i)];
    if ((argv[i] === "--timeout" || argv[i] === "--lifetime") && /^-\.?[0-9]/.test(argv[i + 1] ?? "")) {
      out.push(`${argv[i]}=${argv[i + 1]}`);
      i += 1;
    } else out.push(argv[i]);
  }
  return out;
}

/** Runs `target-ps` with these arguments and returns the exit code. */
export function main(argv: string[], io: Output = consoleOutput): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: joinNegativeValues(argv),
      allowPositionals: true,
      options: {
        requests: { type: "string" },
        json: { type: "boolean", default: false },
        table: { type: "boolean", default: false },
        lifetime: { type: "string" },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    io.err(`target-ps: ${optionProblem(err as Error & { code?: string })}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...files] = positionals;

  if (values.version) {
    io.out(version());
    return 0;
  }
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  try {
    if (command === "lint") return cmdLint(files, io);
    if (command === "run") return cmdRun(io, files, values.requests, values.json ?? false, values.table ?? false, values.lifetime, values.timeout);
  } catch (err) {
    if (err instanceof InputError) {
      // One line, even when Node's message has a line break in it (JSON.parse quotes the input).
      io.err(`target-ps: ${err.message.replace(/\s*\n\s*/g, " ")}`);
      return 2;
    }
    throw err;
  }
  if (!command) {
    io.err(USAGE);
    return 2;
  }
  io.err(`target-ps: unknown command: ${command}\n${USAGE}`);
  return 2;
}

import * as acorn from "acorn";

/**
 * Static checks for the limits Adobe documents for profile scripts:
 * Rhino / ES5 syntax, 1,300 characters, 50 loop iterations, roughly 2,000
 * instructions with every call costing 100, no dot-star regexes, no
 * dependence on other scripts (execution order is not guaranteed), and the
 * fact that scripts run server-side with no browser or network access.
 */
export type Severity = "error" | "warning" | "info";

export interface Problem {
  rule: RuleId;
  severity: Severity;
  message: string;
  line?: number;
  column?: number;
}

export interface LintStats {
  length: number;
  estimatedInstructions: number;
  loops: number;
  regexes: number;
  calls: number;
}

export interface LintResult {
  name: string;
  /** True when there are no errors. Warnings do not fail a script. */
  ok: boolean;
  problems: Problem[];
  stats: LintStats;
}

export interface LintOptions {
  name?: string;
  /** Names of the other scripts in the same Target account, to flag dependent scripts. */
  otherScriptNames?: string[];
  maxLength?: number;
  maxLoopIterations?: number;
  maxInstructions?: number;
}

/** Adobe's "Stay within the limits" table and its instruction-count note. */
export const LIMITS = {
  maxLength: 1300,
  maxLoopIterations: 50,
  maxInstructions: 2000,
  callCost: 100,
  maxTotalInstructions: 5000,
  maxActiveScripts: 300,
  maxNameLength: 50,
} as const;

/**
 * Most Viewed by Profile Attribute and Top Sellers by Profile Attribute read a profile script
 * only if its name begins with this prefix (stored as user.recsAttribute<Name>):
 * https://github.com/AdobeDocs/target.en/blob/main/help/main/c-recommendations/c-algorithms/base-the-recommendation-on-a-recommendation-key.md
 * Adobe spells it one way only; a name that looks like a try at it in another spelling is flagged.
 */
const RECS_PREFIX = "recsAttribute";
const RECS_NEAR_MISS = /^recs?[_-]?attribute/i;

/** Every rule the linter reports, with its default severity and the source of the rule. */
export const RULES = {
  "es5-syntax": { severity: "error", basis: "Target runs scripts in Rhino; only ES5 parses." },
  "undefined-variable": { severity: "error", basis: "Adobe: an undefined variable reference is a typical reason Target disables a script." },
  "forbidden-global": { severity: "error", basis: "Scripts run server-side; browser, Node and dynamic-code APIs are not there." },
  "regex-dot-star": { severity: "error", basis: "Adobe: a leading .* can interrupt the script on input of a few hundred characters." },
  "max-name-length": { severity: "error", basis: "Adobe's limits page: script names have a hard limit of 50 characters." },
  "recs-prefix": { severity: "warning", basis: "Adobe: a script for Recommendations' profile attribute algorithms must be named with the recsAttribute prefix." },
  "max-length": { severity: "warning", basis: "Adobe: do not exceed 1,300 characters." },
  "loop-iterations": { severity: "warning", basis: "Adobe: do not exceed 50 loop iterations in a script." },
  "open-ended-loop": { severity: "warning", basis: "Adobe: use limited for loops instead of open-ended for or while loops." },
  "instruction-estimate": { severity: "warning", basis: "Adobe: scripts over 2,000 instructions are disabled; every call costs 100." },
  "regex": { severity: "warning", basis: "Adobe: avoid regular expressions; even simple ones take many instructions." },
  "recursion": { severity: "warning", basis: "Adobe: avoid recursion." },
  "dependent-script": { severity: "warning", basis: "Adobe: execution order is not guaranteed, so do not read another script's result." },
  "param-fallback": { severity: "warning", basis: "Adobe: copy a value to a local variable with a fallback to a blank string, and check it is not blank." },
  "console": { severity: "warning", basis: "Adobe: console.log outputs nothing because scripts run server-side." },
  "no-return": { severity: "warning", basis: "The return value becomes user.<name>; a script that never returns sets nothing." },
  "no-try-catch": { severity: "info", basis: "Adobe: if all fails, wrap the script in a try/catch." },
  "total-instructions": { severity: "warning", basis: "Adobe recommends fewer than 5,000 instructions across all scripts." },
  "max-active-scripts": { severity: "warning", basis: "Adobe: active profile scripts should not exceed 300." },
  "duplicate-name": { severity: "error", basis: "A script's return value becomes user.<name>; two scripts with one name would set the same attribute." },
} as const satisfies Record<string, { severity: Severity; basis: string }>;

export type RuleId = keyof typeof RULES;

/**
 * Names a script may read without declaring them: the objects Target documents
 * for profile scripts plus the ECMAScript 5 built-ins. Anything else that is
 * read without a var, function or catch declaration is an undefined variable,
 * which Adobe lists first among the reasons Target disables a script.
 */
export const KNOWN_GLOBALS = new Set([
  // Target
  "page", "landing", "referrer", "mbox", "profile", "user", "crs",
  // ES5
  "undefined", "NaN", "Infinity", "arguments",
  "Object", "Array", "String", "Number", "Boolean", "Math", "Date", "RegExp", "JSON",
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError",
  "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "escape", "unescape",
  // exists but prints nothing; the console rule warns
  "console",
]);

const FORBIDDEN_GLOBALS = new Set([
  "fetch",
  "XMLHttpRequest",
  "require",
  "process",
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "setTimeout",
  "setInterval",
  "eval",
  "Function",
  "importScripts",
]);

type Node = acorn.Node & Record<string, unknown>;

/** `x.constructor` or `x["constructor"]`. */
function isConstructorAccess(n: Node): boolean {
  if (n.type !== "MemberExpression") return false;
  const prop = n.property as Node;
  return n.computed ? prop.type === "Literal" && prop.value === "constructor" : prop.type === "Identifier" && prop.name === "constructor";
}

const PARAM_MISSING = "Adobe does not document what Target gives for a missing one. Copy it to a variable with a fallback to a blank string and check it first";
const NULL_MISSING = "it is null when not set. Copy it to a variable with a fallback and check it first";

/**
 * The readers whose value can be missing, each with why: the param readers, whose value for a
 * missing name Adobe does not document (the runtime gives ""); the getters documented to give null;
 * user.getLocal before user.setLocal has stored the value (Adobe's own user.recency example
 * checks it); and user.header for a header the request did not send (the runtime gives null).
 */
const MAYBE_MISSING: Record<string, Record<string, string>> = {
  mbox: { param: PARAM_MISSING },
  page: { param: PARAM_MISSING },
  landing: { param: PARAM_MISSING },
  referrer: { param: PARAM_MISSING },
  profile: { get: NULL_MISSING, param: NULL_MISSING, parameter: NULL_MISSING },
  user: {
    get: NULL_MISSING,
    getLocal: "it is missing until user.setLocal stores it, and Adobe's own example checks it first. Copy it to a variable with a fallback and check it first",
    header:
      "a request may not send that header, and Adobe does not document what Target gives for one it did not send. Copy it to a variable with a fallback to a blank string and check it first",
  },
};

/** For `x.y` or `x[y]` read straight off a call such as mbox.param('ids'), why that reader's value can be missing. */
function readOffMaybeMissing(n: Node): string | undefined {
  const call = n.object as Node;
  if (call.type !== "CallExpression") return undefined;
  const callee = call.callee as Node;
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  const obj = callee.object as Node;
  const method = (callee.property as Node).name as string;
  if (obj.type !== "Identifier" || !Object.prototype.hasOwnProperty.call(MAYBE_MISSING, obj.name as string)) return undefined;
  const reader = MAYBE_MISSING[obj.name as string];
  return Object.prototype.hasOwnProperty.call(reader, method) ? reader[method] : undefined;
}

function walk(node: unknown, visit: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent);
    return;
  }
  const n = node as Node;
  if (typeof n.type !== "string") return;
  visit(n, parent);
  for (const key of Object.keys(n)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    walk(n[key], visit, n);
  }
}

function loc(n: Node, source: string): { line: number; column: number } {
  const before = source.slice(0, n.start);
  const line = before.split("\n").length;
  const column = n.start - before.lastIndexOf("\n");
  return { line, column };
}

/** The value of a number literal, signed (`-1` is a unary minus on 1 in the AST), or null. */
function numberLiteral(n: Node | null): number | null {
  if (n?.type === "Literal" && typeof n.value === "number") return n.value;
  if (n?.type === "UnaryExpression" && (n.operator === "-" || n.operator === "+")) {
    const value = numberLiteral(n.argument as Node);
    return value === null ? null : n.operator === "-" ? -value : value;
  }
  return null;
}

function simpleLoopIterations(forNode: Node): number | null {
  const init = forNode.init as Node | null;
  const test = forNode.test as Node | null;
  const update = forNode.update as Node | null;
  if (test?.type !== "BinaryExpression" || !update) return null;
  const testName = (test.left as Node).name;
  const isCounter = (n: Node) => n.type === "Identifier" && n.name === testName;
  // The parts of `i++, n--` or `i = 0, n = 10`, or the one expression.
  const parts = (n: Node) => (n.type === "SequenceExpression" ? (n.expressions as Node[]) : [n]);
  // `var i = 0` or `i = 0` (counter declared earlier, common in ES5), also beside
  // other variables: `var i = 0, n = 10` or `i = 0, n = 10`.
  let variable: Node;
  let start: Node | null;
  let others: Node[];
  if (init?.type === "VariableDeclaration") {
    const declarations = init.declarations as Node[];
    const counter = declarations.find((d) => isCounter(d.id as Node)) ?? declarations[0];
    variable = counter.id as Node;
    start = counter.init as Node | null;
    others = declarations.filter((d) => d !== counter);
  } else if (init) {
    const assignments = parts(init);
    const counter = assignments.find((a) => a.type === "AssignmentExpression" && isCounter(a.left as Node)) ?? assignments[0];
    if (counter.type !== "AssignmentExpression" || counter.operator !== "=") return null;
    variable = counter.left as Node;
    start = counter.right as Node;
    others = assignments.filter((a) => a !== counter);
  } else {
    return null;
  }
  // `i++`, or `i++` in a list like `i++, n--`.
  const updates = parts(update);
  const step = updates.find((u) => u.type === "UpdateExpression" && isCounter(u.argument as Node));
  if (!step) return null;
  others.push(...updates.filter((u) => u !== step));
  const left = test.left as Node;
  const end = test.right as Node;
  if (variable.type !== "Identifier" || left.type !== "Identifier") return null;
  if (left.name !== variable.name) return null;
  const from = numberLiteral(start);
  const to = numberLiteral(end);
  if (from === null || to === null) return null;

  let counterChanged = false;
  // Anything that writes the counter: i = .., i += .., i++, var i = .. (var does not
  // make a new scope in ES5) and for (i in ..) / for (var i in ..), in the body or
  // in the rest of the init and update lists (`var i = 0, n = i++`, `i++, i = 9`).
  walk([others, forNode.body], (n) => {
    let target: Node | null = null;
    if (n.type === "AssignmentExpression") target = n.left as Node;
    else if (n.type === "UpdateExpression") target = n.argument as Node;
    else if (n.type === "VariableDeclarator" && n.init) target = n.id as Node;
    else if (n.type === "ForInStatement") {
      const left = n.left as Node;
      target = left.type === "VariableDeclaration" ? (left.declarations as Node[])[0].id as Node : left;
    }
    if (target?.type === "Identifier" && target.name === variable.name) counterChanged = true;
  });
  if (counterChanged) return null;

  const direction = step.operator === "++" ? 1 : -1;
  const op = test.operator as string;
  if (direction === 1 ? op !== "<" && op !== "<=" : op !== ">" && op !== ">=") return null;
  return countSteps(from, to, direction, op);
}

/** Loops spanning up to this many steps are counted by stepping; longer ones by arithmetic. */
const STEP_COUNT_LIMIT = 100_000;

/**
 * Iterations of `for (i = from; i <op> to; i += step)`, or null when the counter
 * stops moving (past 2^53, adding 1 changes nothing). Stepping with doubles is
 * what Rhino does; subtracting the bounds is not exact for decimals
 * (16.1 - 2.1 is 14.000000000000002, which rounds up to 15 iterations).
 */
function countSteps(from: number, to: number, step: 1 | -1, op: string): number | null {
  const holds = (i: number) => (op === "<" ? i < to : op === "<=" ? i <= to : op === ">" ? i > to : i >= to);
  if (!(Math.abs(to - from) <= STEP_COUNT_LIMIT)) {
    const span = step * (to - from);
    return Math.max(0, op.length === 1 ? Math.ceil(span) : Math.floor(span) + 1);
  }
  let n = 0;
  for (let i = from; holds(i); i += step) {
    if (i + step === i) return null;
    n += 1;
  }
  return n;
}

/**
 * Instruction estimate and loop totals in one pass. A for loop with literal
 * bounds multiplies the cost of its test, update and body by its iteration
 * count, and nested loops multiply, because that is what Rhino executes.
 * Loops without a known bound count once; the open-ended-loop rule covers them.
 */
function measure(node: unknown, multiplier: number, out: { instructions: number; iterations: number }): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) measure(child, multiplier, out);
    return;
  }
  const n = node as Node;
  if (typeof n.type !== "string") return;
  out.instructions += multiplier * (n.type === "CallExpression" || n.type === "NewExpression" ? LIMITS.callCost : 1);
  if (n.type === "ForStatement") {
    const bound = simpleLoopIterations(n);
    measure(n.init, multiplier, out);
    if (bound !== null) {
      out.iterations += multiplier * bound;
      for (const key of ["test", "update", "body"]) measure(n[key], multiplier * bound, out);
      return;
    }
    for (const key of ["test", "update", "body"]) measure(n[key], multiplier, out);
    return;
  }
  for (const key of Object.keys(n)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    measure(n[key], multiplier, out);
  }
}

/** Identifiers declared anywhere in the script with var, function, a parameter or catch. */
function declaredNames(ast: unknown): Set<string> {
  const names = new Set<string>();
  const add = (id: unknown) => {
    const n = id as Node | null;
    if (n?.type === "Identifier") names.add(n.name as string);
  };
  walk(ast, (n) => {
    if (n.type === "VariableDeclarator") add(n.id);
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") {
      add(n.id);
      for (const param of n.params as Node[]) add(param);
    }
    if (n.type === "CatchClause") add(n.param);
  });
  return names;
}

/** True when an Identifier node is a variable reference, not a property name, key, label or declaration. */
function isReference(n: Node, parent: Node | null): boolean {
  if (!parent) return true;
  switch (parent.type) {
    case "MemberExpression":
      return parent.object === n || parent.computed === true;
    case "Property":
      return parent.value === n;
    case "VariableDeclarator":
      return parent.init === n;
    case "FunctionDeclaration":
    case "FunctionExpression":
      return false;
    case "CatchClause":
      return parent.param !== n;
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    default:
      return true;
  }
}

export function lint(source: string, options: LintOptions = {}): LintResult {
  const name = options.name ?? "script";
  const maxLength = options.maxLength ?? LIMITS.maxLength;
  const maxLoop = options.maxLoopIterations ?? LIMITS.maxLoopIterations;
  const maxInstructions = options.maxInstructions ?? LIMITS.maxInstructions;
  const maxLoopTotal = options.maxLoopIterations ?? LIMITS.maxLoopIterations;
  const others = new Set((options.otherScriptNames ?? []).filter((n) => n !== name));

  const problems: Problem[] = [];
  const stats: LintStats = { length: source.length, estimatedInstructions: 0, loops: 0, regexes: 0, calls: 0 };
  const push = (p: Problem) => problems.push(p);

  if (name.length > LIMITS.maxNameLength) {
    push({ rule: "max-name-length", severity: "error", message: `Script name is ${name.length} characters; Target allows at most ${LIMITS.maxNameLength}.` });
  }
  if (RECS_NEAR_MISS.test(name) && !name.startsWith(RECS_PREFIX)) {
    push({
      rule: "recs-prefix",
      severity: "warning",
      message: `Script name ${name} looks meant for Recommendations' profile attribute algorithms; Adobe says the name must begin with ${RECS_PREFIX}, spelled exactly so (${RECS_PREFIX}Region becomes user.${RECS_PREFIX}Region).`,
    });
  }
  if (source.length > maxLength) {
    push({
      rule: "max-length",
      severity: "warning",
      message: `Script is ${source.length} characters; Adobe recommends staying under ${maxLength}.`,
    });
  }

  let ast: acorn.Node;
  try {
    ast = acorn.parse(source, { ecmaVersion: 5, sourceType: "script", allowReturnOutsideFunction: true });
  } catch (e) {
    const err = e as Error & { loc?: { line: number; column: number } };
    // acorn's ES5 message for `let x` or `() =>` is a bare "Unexpected token"; say when it is newer JavaScript.
    let modern = false;
    try {
      acorn.parse(source, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
      modern = true;
    } catch {
      // A plain syntax error; acorn's message says enough.
    }
    const hint = modern ? "; this is newer JavaScript (let, const, arrow functions, template strings, classes...), write it as ES5" : "";
    push({
      rule: "es5-syntax",
      severity: "error",
      message: `Not valid ES5 (Target runs Rhino): ${err.message.replace(/ \(\d+:\d+\)$/, "")}${hint}`,
      line: err.loc?.line,
      column: err.loc?.column !== undefined ? err.loc.column + 1 : undefined,
    });
    return { name, ok: false, problems, stats };
  }

  let hasReturn = false;
  let hasTry = false;
  const declaredFunctions = new Map<string, Node>();
  const declared = declaredNames(ast);
  const reportedUndefined = new Set<string>();
  let loopFlagged = false;
  const measured = { instructions: 0, iterations: 0 };
  measure(ast, 1, measured);
  stats.estimatedInstructions = measured.instructions;

  walk(ast, (n, parent) => {
    switch (n.type) {
      case "ReturnStatement":
        hasReturn = true;
        break;
      case "TryStatement":
        hasTry = true;
        break;
      case "CallExpression":
      case "NewExpression": {
        stats.calls += 1;
        const callee = n.callee as Node;
        // RegExp('a') makes a regex as new RegExp('a') does.
        if (callee.type === "Identifier" && callee.name === "RegExp") {
          stats.regexes += 1;
          push({ rule: "regex", severity: "warning", message: "Avoid regular expressions; even simple ones cost many instructions.", ...loc(n, source) });
        }
        if (callee.type === "MemberExpression") {
          const obj = callee.object as Node;
          const prop = callee.property as Node;
          if (obj.type === "Identifier" && obj.name === "console") {
            push({ rule: "console", severity: "warning", message: "console.* does nothing in a profile script; scripts run server-side. Use a response token or mboxTrace to debug.", ...loc(n, source) });
          }
          if (obj.type === "Identifier" && obj.name === "user" && prop.type === "Identifier" && prop.name === "get") {
            const arg = (n.arguments as Node[])[0];
            if (arg?.type === "Literal" && typeof arg.value === "string") {
              const ref = arg.value.replace(/^user\./, "");
              if (ref !== name && others.has(ref)) {
                push({ rule: "dependent-script", severity: "warning", message: `Reads another profile script (user.${ref}); execution order is not guaranteed, so the value may be stale.`, ...loc(n, source) });
              }
            }
          }
        }
        break;
      }
      case "MemberExpression": {
        // x.constructor.constructor is Function, reached without naming it: dynamic code,
        // and on a runner that hands scripts its own objects, the way out to the host.
        if (isConstructorAccess(n) && isConstructorAccess(n.object as Node)) {
          push({ rule: "forbidden-global", severity: "error", message: "constructor.constructor reaches Function without naming it; this lint policy disallows dynamic code.", ...loc(n, source) });
        }
        const missing = readOffMaybeMissing(n);
        if (missing) {
          const call = n.object as Node;
          const prop = n.property as Node;
          const what = n.computed ? "an index" : `.${prop.name as string}`;
          push({
            rule: "param-fallback",
            severity: "warning",
            message: `Reads ${what} straight off ${source.slice(call.start, call.end)}; ${missing}.`,
            ...loc(n, source),
          });
        }
        break;
      }
      case "Identifier": {
        const id = n.name as string;
        const isPropertyName = parent?.type === "MemberExpression" && parent.property === n && !parent.computed;
        const isKey = parent?.type === "Property" && parent.key === n;
        if (FORBIDDEN_GLOBALS.has(id) && !isPropertyName && !isKey) {
          push({ rule: "forbidden-global", severity: "error", message: `${id} is disallowed by this lint policy; avoid browser/Node APIs and dynamic code.`, ...loc(n, source) });
        } else if (
          isReference(n, parent) &&
          !declared.has(id) &&
          !KNOWN_GLOBALS.has(id) &&
          !(parent?.type === "UnaryExpression" && parent.operator === "typeof") &&
          !reportedUndefined.has(id)
        ) {
          reportedUndefined.add(id);
          push({ rule: "undefined-variable", severity: "error", message: `${id} is never declared and is not a Target object or ES5 built-in; Target disables scripts that reference an undefined variable.`, ...loc(n, source) });
        }
        break;
      }
      case "Literal": {
        const regex = n.regex as { pattern: string } | undefined;
        if (regex) {
          stats.regexes += 1;
          if (/^\.\*/.test(regex.pattern) || /\|\.\*/.test(regex.pattern)) {
            push({ rule: "regex-dot-star", severity: "error", message: `Regex /${regex.pattern}/ starts an alternative with .*; Adobe says this can interrupt the script on long input.`, ...loc(n, source) });
          } else {
            push({ rule: "regex", severity: "warning", message: "Avoid regular expressions; even simple ones cost many instructions.", ...loc(n, source) });
          }
        }
        break;
      }
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForInStatement":
        stats.loops += 1;
        push({ rule: "open-ended-loop", severity: "warning", message: `${n.type === "ForInStatement" ? "for-in" : "while"} loop has no fixed bound; Adobe asks for limited for loops (50 iterations max).`, ...loc(n, source) });
        break;
      case "ForStatement": {
        stats.loops += 1;
        const bound = simpleLoopIterations(n);
        if (bound === null) {
          push({ rule: "open-ended-loop", severity: "warning", message: "Cannot determine a simple fixed iteration count; use a counter with literal bounds and a matching increment or decrement.", ...loc(n, source) });
        } else if (bound > maxLoop) {
          loopFlagged = true;
          push({ rule: "loop-iterations", severity: "warning", message: `for loop has ${bound} iterations; Adobe recommends at most ${maxLoop}.`, ...loc(n, source) });
        }
        break;
      }
      case "FunctionDeclaration":
        declaredFunctions.set((n.id as Node).name as string, n);
        break;
    }
  });

  for (const [fnName, fn] of declaredFunctions) {
    walk(fn.body, (n) => {
      if (n.type === "CallExpression" && (n.callee as Node).type === "Identifier" && (n.callee as Node).name === fnName) {
        push({ rule: "recursion", severity: "warning", message: `${fnName}() calls itself; Adobe says to avoid recursion.`, ...loc(n, source) });
      }
    });
  }

  if (measured.iterations > maxLoopTotal && !loopFlagged) {
    push({
      rule: "loop-iterations",
      severity: "warning",
      message: `Loops run ${measured.iterations} iterations in total (every pass of every loop, nested loops multiply); Adobe's limit is ${maxLoopTotal} loop iterations per script.`,
    });
  }
  if (!hasReturn) {
    push({ rule: "no-return", severity: "warning", message: "Script never returns, so user.<name> is never set." });
  }
  if (!hasTry) {
    push({ rule: "no-try-catch", severity: "info", message: "No try/catch. Adobe suggests wrapping the script so a bad input fails gracefully instead of disabling the script." });
  }
  if (stats.estimatedInstructions > maxInstructions) {
    push({
      rule: "instruction-estimate",
      severity: "warning",
      message: `Estimated ${stats.estimatedInstructions} instructions (calls cost 100 each, loop bodies count once per iteration); Target disables scripts over ${maxInstructions}. The real count depends on input data.`,
    });
  }

  return { name, ok: !problems.some((p) => p.severity === "error"), problems, stats };
}

export interface AccountLintResult {
  scripts: LintResult[];
  /** Problems that come from the scripts together, not from one script. */
  problems: Problem[];
  totalEstimatedInstructions: number;
  /** True when no script has an error and no account-wide problem is an error. */
  ok: boolean;
}

export interface AccountLintOptions {
  maxTotalInstructions?: number;
  maxActiveScripts?: number;
}

/**
 * Lints every active script in an account together: each script on its own,
 * plus Adobe's account-wide limits, since every active script runs on every
 * mbox call.
 */
export function lintAll(scripts: { name: string; source: string }[], options: AccountLintOptions = {}): AccountLintResult {
  const names = scripts.map((s) => s.name);
  const results = scripts.map((s) => lint(s.source, { name: s.name, otherScriptNames: names }));
  const total = results.reduce((sum, r) => sum + r.stats.estimatedInstructions, 0);
  const maxTotal = options.maxTotalInstructions ?? LIMITS.maxTotalInstructions;
  const maxScripts = options.maxActiveScripts ?? LIMITS.maxActiveScripts;
  const problems: Problem[] = [];
  if (total > maxTotal) {
    problems.push({
      rule: "total-instructions",
      severity: "warning",
      message: `All scripts together estimate ${total} instructions per mbox call; Adobe recommends fewer than ${maxTotal}.`,
    });
  }
  if (scripts.length > maxScripts) {
    problems.push({
      rule: "max-active-scripts",
      severity: "warning",
      message: `${scripts.length} active scripts; Adobe says not to exceed ${maxScripts}.`,
    });
  }
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [name, n] of counts) {
    if (n > 1) {
      problems.push({
        rule: "duplicate-name",
        severity: "error",
        message: `${n} scripts are named ${name}; Target needs a different name for each, since each sets user.<name>.`,
      });
    }
  }
  const ok = results.every((r) => r.ok) && !problems.some((p) => p.severity === "error");
  return { scripts: results, problems, totalEstimatedInstructions: total, ok };
}

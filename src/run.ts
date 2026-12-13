import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { createMbox, type TargetMbox } from "./mbox.js";
import { createProfile, type ProfileInput, type TargetProfile } from "./profile.js";
import { createTargetUrl, type TargetUrl } from "./url.js";
import { createUser, type TargetUser, type UserInput, type VisitorState } from "./user.js";

export interface ProfileScript {
  /** The script name in Target. Its return value becomes `user.<name>`. */
  name: string;
  source: string;
}

/** One location (mbox) request, the unit a profile script runs for. */
export interface RequestInput {
  mbox?: { name?: string; params?: Record<string, string> };
  page?: string;
  landing?: string;
  referrer?: string;
  profile?: ProfileInput;
  user?: UserInput;
  /**
   * Customer attributes for `crs.get('<Datasource Name>.<Attribute name>')`,
   * keyed by that full dotted name.
   */
  crs?: Record<string, string>;
  /** Fixed clock for `new Date()` and `Date.now()` inside the script, ms since epoch. */
  now?: number;
}

export interface RunOptions {
  /**
   * Wall-clock cap in ms for one script, independent of Target's instruction counter. Default 100.
   * It is one budget for the whole run: the body and its promise jobs, reading the return value,
   * and describing what the script threw all come out of it.
   */
  timeoutMs?: number;
}

export interface RunResult {
  name: string;
  /** What the script returned. `undefined` means it returned nothing and the attribute was left alone. */
  value: unknown;
  error?: Error;
  durationMs: number;
}

export interface Sandbox {
  page: TargetUrl;
  landing: TargetUrl;
  referrer: TargetUrl;
  mbox: TargetMbox;
  profile: TargetProfile;
  user: TargetUser;
  crs: TargetCrs;
}

/** Customer attributes, read with `crs.get('<Datasource Name>.<Attribute name>')`. Null when not set. */
export interface TargetCrs {
  get(name: string): string | null;
}

export function createCrs(values: Record<string, string> = {}): TargetCrs {
  return Object.freeze({
    get(name: string): string | null {
      return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : null;
    },
  });
}

export function createSandbox(scriptName: string, request: RequestInput, state: VisitorState): Sandbox {
  for (const [key, value] of Object.entries(request.mbox?.params ?? {})) {
    if (key.startsWith("profile.") && key.length > 8) {
      state.profileParams[key.slice(8)] = value;
    }
  }
  Object.assign(state.profileParams, request.profile?.params);

  return {
    page: createTargetUrl(request.page),
    landing: createTargetUrl(request.landing ?? request.page),
    referrer: createTargetUrl(request.referrer),
    mbox: createMbox(request.mbox?.name, request.mbox?.params),
    profile: createProfile({ ...request.profile, params: state.profileParams }),
    user: createUser(state, scriptName, request.user),
    crs: createCrs(request.crs),
  };
}

// Replaces Date inside the sandbox so scripts see a fixed "now". Runs inside the
// vm context, so it must only touch that context's own globals.
const FIXED_CLOCK_PRELUDE = `
(function (fixedNow) {
  var RealDate = Date;
  function FakeDate() {
    if (!(this instanceof FakeDate)) return new RealDate(fixedNow).toString();
    if (arguments.length === 0) return new RealDate(fixedNow);
    return new (Function.prototype.bind.apply(RealDate, [null].concat(Array.prototype.slice.call(arguments))))();
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = function () { return fixedNow; };
  FakeDate.UTC = RealDate.UTC;
  FakeDate.parse = RealDate.parse;
  Date = FakeDate;
})`;

/**
 * Runs one profile script for one request against a visitor's state, the way
 * Target runs every active script on every mbox call.
 *
 * The script body is wrapped in a function, so top-level `return` works. The
 * context holds only the documented objects plus ECMAScript built-ins: no
 * fetch, no require, no process, no timers. `console` exists and does nothing,
 * which is what Adobe documents for server-side scripts. Promise jobs a script
 * queues run before this returns and count against its time limit.
 *
 * For trusted local scripts only. Node's vm is not a security boundary.
 */
export function runScript(
  script: ProfileScript,
  request: RequestInput,
  state: VisitorState,
  options: RunOptions = {},
): RunResult {
  const sandbox = createSandbox(script.name, request, state);
  // afterEvaluate gives the context its own promise job queue, drained at the end
  // of each runInContext and so under its time limit. On the shared queue a
  // `.then` that never returns would run after the runner had returned and hang it.
  const context = vm.createContext(
    {
      ...sandbox,
      console: Object.freeze({ log() {}, warn() {}, error() {}, info() {} }),
    },
    { microtaskMode: "afterEvaluate" },
  );

  const clock = new Budget(options.timeoutMs ?? 100);
  let stringify: unknown;
  let returned: unknown;
  try {
    if (request.now !== undefined) {
      (inContext(FIXED_CLOCK_PRELUDE, context, clock) as (now: number) => void)(request.now);
    }
    // JSON.stringify is read before the body runs, so a script that replaces JSON
    // cannot change how its result is stored. Same call, so no extra round trip.
    const pair = inContext(`[JSON.stringify, (function () {\n${script.source}\n})()]`, context, clock, `${script.name}.js`) as [unknown, unknown];
    [stringify, returned] = [pair[0], pair[1]];
  } catch (e) {
    return failed(script.name, toError(e, context, clock), clock);
  }
  let value: unknown;
  try {
    value = storable(returned, stringify, context, clock);
  } catch (e) {
    const cause = toError(e, context, clock);
    return failed(script.name, new Error(`returned value cannot be stored: ${cause.message}`, { cause }), clock);
  }
  if (value !== undefined) {
    state.attributes[script.name] = value;
  }
  return { name: script.name, value, durationMs: clock.elapsed() };
}

/**
 * A result for a run that went wrong, with the error message on one line: V8 spreads
 * some messages (a circular structure) over several, and so can a script's own.
 */
function failed(name: string, error: Error, clock: Budget): RunResult {
  error.message = error.message.replace(/\s*[\r\n]+\s*/g, " ").trim();
  return { name, value: undefined, error, durationMs: clock.elapsed() };
}

/** The one time budget of a run, shared by every call into the script's context. */
class Budget {
  private readonly started = performance.now();
  constructor(readonly limitMs: number) {}

  elapsed(): number {
    return performance.now() - this.started;
  }

  /** Whole milliseconds left for the next call into the script; throws the timeout error when none are. */
  left(): number {
    const left = Math.floor(this.limitMs - this.elapsed());
    if (left < 1) throw this.timedOut();
    return left;
  }

  /** Node's timeout error names the slice a call was given; this names the script's whole budget. */
  timedOut(): Error {
    return Object.assign(new Error(`Script execution timed out after ${this.limitMs}ms`), { code: TIMEOUT });
  }
}

const TIMEOUT = "ERR_SCRIPT_EXECUTION_TIMEOUT";

/** Runs code in the script's context with what is left of the budget. */
function inContext(code: string, context: vm.Context, clock: Budget, filename?: string): unknown {
  try {
    return vm.runInContext(code, context, { filename, timeout: clock.left() });
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === TIMEOUT) throw clock.timedOut();
    throw e;
  }
}

/**
 * What a script returned, as plain data the runner can keep and print. Primitives
 * pass through. Objects, arrays and Proxies are turned into JSON inside the
 * script's own context, under what is left of the script's time budget, and parsed back here,
 * because reading them runs script code: a `toJSON` or getter that throws or
 * never returns, a Proxy trap, a cycle or a BigInt. Anything else is refused.
 * Throws whatever went wrong, for the caller to report.
 */
function storable(value: unknown, stringify: unknown, context: vm.Context, clock: Budget): unknown {
  switch (typeof value) {
    case "undefined":
    case "string":
    case "number":
    case "boolean":
      return value;
    case "bigint":
      throw new TypeError("a BigInt is not JSON data");
    case "symbol":
      throw new TypeError("a symbol is not JSON data");
    case "function":
      throw new TypeError("a function is not JSON data");
  }
  if (value === null) return null;
  // A name the script cannot guess, so it cannot have set a trap on it.
  const slot = `__tps_${randomUUID().replaceAll("-", "")}`;
  let json: unknown;
  try {
    context[slot] = [stringify, value];
    json = inContext(`${slot}[0](${slot}[1])`, context, clock);
  } finally {
    delete context[slot];
  }
  if (typeof json !== "string") throw new TypeError("its toJSON returned nothing that JSON can hold");
  return JSON.parse(json);
}

// Reads name, message and stack of whatever a script threw, inside the script's
// own context and under what is left of its time budget: a thrown value can be an object with no
// prototype, a toString that throws, or a getter that never returns, and none
// of those may break or hang the runner. Only strings come back out.
const DESCRIBE_THROWN = `(function (e) {
  function text(read) {
    try { var v = read(); return typeof v === "string" ? v : undefined; } catch (_) { return undefined; }
  }
  var message, name, stack;
  if (e !== null && (typeof e === "object" || typeof e === "function")) {
    message = text(function () { return e.message; });
    if (message !== undefined) {
      name = text(function () { return e.name; });
      stack = text(function () { return e.stack; });
    }
  }
  if (message === undefined) message = text(function () { return String(e); });
  return [message, name, stack];
})(__tpsThrown)`;

/**
 * Errors thrown by a script come from the sandbox's realm, so `instanceof Error`
 * is false for them; copy name, message and stack instead of stringifying in
 * this realm. Errors from this realm (the time limit) pass through.
 */
function toError(e: unknown, context: vm.Context, clock: Budget): Error {
  if (e instanceof Error) return e;
  let described: [string | undefined, string | undefined, string | undefined] = [undefined, undefined, undefined];
  try {
    context.__tpsThrown = e;
    described = inContext(DESCRIBE_THROWN, context, clock) as typeof described;
  } catch {
    // The budget ran out before or while describing it; fall through to the generic message.
  } finally {
    delete context.__tpsThrown;
  }
  const [message, name, stack] = described;
  const error = new Error(message ?? "Script threw a value that cannot be read as text");
  if (name !== undefined) error.name = name;
  if (stack !== undefined) error.stack = stack;
  return error;
}

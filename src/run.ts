import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { promiseHooks } from "node:v8";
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
   * and describing what the script threw all come out of it. It starts when the script's
   * own code starts, so the runner's setup of the context does not count. A whole number
   * from 1 to 4294967295 (Node's longest vm time-out); anything else throws a RangeError.
   */
  timeoutMs?: number;
}

export interface RunResult {
  name: string;
  /** What the script returned. `undefined` means it returned nothing and the attribute was left alone. */
  value: unknown;
  error?: Error;
  /**
   * Info about a value that was stored but goes past Adobe's advice: a string, or an
   * array's values together, over the recommended 256 characters. Absent when there is none.
   */
  notes?: string[];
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
 * queues run before this returns and count against its time budget. A promise
 * the script leaves rejected with nothing to handle it is reported as the run's
 * error, and does not reach the process as an unhandled rejection, except for a
 * promise the script made non-extensible or gave an own constructor that is not configurable,
 * whose constructor or species lookup throws, never returns or gives no constructor; that run fails (docs/runner-limits.md).
 *
 * Every object the script can reach is made inside its context, so no constructor
 * chain leads back to the host's Function and `process`. That closes the known path
 * out, not every one: run trusted local scripts only, Node's vm is not a security boundary.
 */
export function runScript(
  script: ProfileScript,
  request: RequestInput,
  state: VisitorState,
  options: RunOptions = {},
): RunResult {
  const timeoutMs = options.timeoutMs ?? 100;
  // A caller's mistake, not the script's, so it throws: Node would reject NaN with its own
  // message and run 0, a negative or a fraction as an instant time-out.
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > VM_TIMEOUT_MAX_MS) {
    throw new RangeError(`timeoutMs needs a whole number of milliseconds from 1 to ${VM_TIMEOUT_MAX_MS}, got ${String(timeoutMs)}`);
  }
  scriptWatch.start?.(script.name, timeoutMs);
  try {
    return run(script, request, state, timeoutMs);
  } finally {
    scriptWatch.end?.();
  }
}

/**
 * Told when each script starts and ends, and around each call into the script's context
 * that has a time limit (`limit` with its milliseconds before, `free` after). Node can lose
 * a time limit for good (docs/runner-limits.md), and nothing in the process that runs the
 * script can stop it then; the command line runs scripts in a child process and its parent
 * uses this to kill the child when such a call outlives its limit. The runner's own steps
 * with no time limit, which can take seconds after a long budget, are left out on purpose.
 * Not exported from the package.
 */
export const scriptWatch: {
  start?: (name: string, timeoutMs: number) => void;
  limit?: (ms: number) => void;
  free?: () => void;
  end?: () => void;
} = {};

/** Runs a call that has a time limit of `ms`, with the watcher told before and after. */
function limited<T>(ms: number, call: () => T): T {
  scriptWatch.limit?.(ms);
  try {
    return call();
  } finally {
    scriptWatch.free?.();
  }
}

function run(script: ProfileScript, request: RequestInput, state: VisitorState, timeoutMs: number): RunResult {
  const sandbox = createSandbox(script.name, request, state);
  // afterEvaluate gives the context its own promise job queue, drained at the end
  // of each runInContext and so under its time limit. On the shared queue a
  // `.then` that never returns would run after the runner had returned and hang it.
  // The global starts empty with no prototype: a contextified object of this realm
  // would hand the script this realm's Object, and through its constructor, Function.
  // runBody puts copies of the sandbox objects made inside the context on it.
  const context = vm.createContext(Object.create(null), { microtaskMode: "afterEvaluate" });

  const clock = new Budget(timeoutMs);
  // [JSON.stringify, the function that settles its promises], read before the body runs.
  const intrinsics: unknown[] = [];
  const promises = trackPromises();
  let error: Error | undefined;
  let value: unknown;
  let note: string | undefined;
  try {
    let returned: unknown;
    try {
      returned = runBody(script, request, sandbox, context, clock, intrinsics);
    } catch (e) {
      error = toError(e, context, clock);
    }
    if (!error) {
      try {
        value = storable(returned, intrinsics[0], context, clock);
        overLimit(value);
        note = overRecommended(value);
      } catch (e) {
        const cause = toError(e, context, clock);
        error = new Error(`returned value cannot be stored: ${cause.message}`, { cause });
      }
    }
  } finally {
    promises.stop();
  }
  // Always handle what the script left rejected, even after an error, or it would reach
  // the process; read the reasons only when nothing else went wrong.
  try {
    const { reasons, unhandled } = settle(intrinsics[1], promises.unchained(), context, clock, !error);
    if (!error && unhandled > 0) error = notHandled(script.name, unhandled);
    if (!error && reasons.length > 0) error = leftRejected(script.name, reasons, context, clock);
  } catch (e) {
    error ??= toError(e, context, clock);
  }
  if (error) return failed(script.name, error, clock);
  if (value !== undefined) {
    state.attributes[script.name] = value;
  }
  return { name: script.name, value, ...(note ? { notes: [note] } : {}), durationMs: clock.elapsed() };
}

/** Puts the sandbox objects in the context, pins the clock if asked, then runs the body and returns what it returned. */
function runBody(script: ProfileScript, request: RequestInput, sandbox: Sandbox, context: vm.Context, clock: Budget, intrinsics: unknown[]): unknown {
  // Only this module's code runs here, before the script exists, so it needs no time
  // limit (a limit costs a watchdog thread per call). What it reads, the script cannot replace.
  const [stringify, settleFn, pinClock, install] = vm.runInContext(
    `[JSON.stringify, ${SETTLE}, ${FIXED_CLOCK_PRELUDE}, ${INSTALL}]`,
    context,
  ) as [unknown, unknown, (now: number) => void, (api: Sandbox, call: typeof callHost) => void];
  intrinsics.push(stringify, settleFn);
  install(sandbox, callHost);
  if (request.now !== undefined) pinClock(request.now);
  // The budget is the script's: the setup above is ours and can be slow on a busy machine.
  clock.start();
  // Compiled as a function body on its own, never pasted into the runner's code: a source
  // that closes a wrapper early is a SyntaxError here, and its line 1 is the file's line 1.
  // A name the script cannot guess, as in storable.
  const body = vm.compileFunction(script.source, [], { parsingContext: context, filename: `${script.name}.js` });
  const slot = `__tps_${randomUUID().replaceAll("-", "")}`;
  context[slot] = body;
  try {
    return inContext(`${slot}()`, context, clock);
  } finally {
    forget(context, slot);
  }
}

// Made in the script's context, and run once before the script exists. It puts a copy
// of each sandbox object on the global, built from the context's own built-ins, so
// nothing the script can reach leads back to this realm: no object, function, array
// or error of ours, whose constructor's constructor would be this realm's Function.
// Plain values are copied as JSON. Each method becomes a function of the context that
// turns its first argument into a string there (so our code never runs the script's
// toString) and calls ours through callHost, which hands back only a primitive or
// JSON text. Whatever our side throws comes back as a TypeError of the context.
const INSTALL = `(function (freeze, keys, parse, stringify, str, TypeErr, define, global) {
  function frozen(v) {
    if (v !== null && typeof v === "object") {
      var k = keys(v);
      for (var i = 0; i < k.length; i++) frozen(v[k[i]]);
      freeze(v);
    }
    return v;
  }
  function message(e) {
    try { var m = e.message; return typeof m === "string" ? m : "failed"; } catch (_) { return "failed"; }
  }
  function method(fn, call) {
    return function () {
      var n = arguments.length;
      var name = n > 0 ? str(arguments[0]) : undefined;
      var out;
      try { out = call(fn, n, name, arguments[1]); } catch (e) { throw new TypeErr(message(e)); }
      return out[0] ? parse(out[1]) : out[1];
    };
  }
  return function (api, call) {
    var names = keys(api);
    for (var i = 0; i < names.length; i++) {
      var host = api[names[i]], copy = {}, props = keys(host);
      for (var j = 0; j < props.length; j++) {
        var v = host[props[j]];
        copy[props[j]] = typeof v === "function" ? method(v, call) : v !== null && typeof v === "object" ? frozen(parse(stringify(v))) : v;
      }
      define(global, names[i], { value: freeze(copy), writable: true, enumerable: true, configurable: true });
    }
    var none = function () {};
    define(global, "console", { value: freeze({ log: none, warn: none, error: none, info: none }), writable: true, enumerable: true, configurable: true });
  };
})(Object.freeze, Object.keys, JSON.parse, JSON.stringify, String, TypeError, Object.defineProperty, globalThis)`;

/**
 * Calls one of our sandbox methods for the script's copy of it, with at most the two
 * arguments any of them takes. Returns [false, value] for a primitive and [true, JSON]
 * for an object of ours (a stored attribute, or a local the caller put in the state),
 * so no object of this realm reaches the script.
 */
function callHost(fn: (...args: unknown[]) => unknown, n: number, a: unknown, b: unknown): [boolean, unknown] {
  const value = fn(...[a, b].slice(0, n));
  if (value !== null && (typeof value === "object" || typeof value === "function") && (value instanceof Object || Object.getPrototypeOf(value) === null)) {
    return [true, JSON.stringify(value) ?? "null"];
  }
  return [false, value];
}

/**
 * Promises created while the script runs, and which of them something chained onto
 * (a `.then`, `.catch`, `await` or `Promise.all` makes a promise whose parent is the
 * one it waits on). The rest are the ones that could be left rejected unhandled.
 */
function trackPromises(): { stop(): void; unchained(): Promise<unknown>[] } {
  const created: Promise<unknown>[] = [];
  const chained = new WeakSet<Promise<unknown>>();
  const stop = promiseHooks.createHook({
    init(promise, parent) {
      created.push(promise);
      if (parent) chained.add(parent);
    },
  }) as () => void;
  return { stop, unchained: () => created.filter((p) => !chained.has(p)) };
}

// Made in the script's context before the body runs, with the built-ins it started
// with. Adds a rejection handler to each promise, which marks it handled at once,
// so it never reaches the process; the handlers run, and record the reasons, only
// when the context's job queue is next drained. `then` reads the promise's
// constructor, which a script could have made a getter; an own `constructor` of
// undefined makes it use the built-in Promise without reading anything else.
// With `pin` it only sets that own constructor on each promise and sorts them into the
// ones that took it and the ones that did not (the second and third arguments):
// Reflect.defineProperty on an ordinary object with a descriptor of its own fields calls
// nothing and returns false on a non-extensible promise or one whose constructor cannot be
// replaced. Without `pin` it adds the handlers to the promises it is given; when the lookup
// fails on a promise left unpinned, that promise stays unhandled and is counted in failed.
// done[0] says every promise given was gone through.
// The fulfilment handler returns undefined, never the script's value, which could be a
// thenable by now, so the handlers queue nothing (docs/runner-limits.md).
const SETTLE = `(function (then, apply, define, freeze) {
  // define reads the descriptor's fields, inherited ones too: with no prototype, none is the script's.
  var unset = freeze({ __proto__: null, value: undefined, configurable: true });
  function ignore() {}
  return function (promises, reasons, failed, done, pin) {
    var i;
    if (pin) {
      for (i = 0; i < promises.length; i++) {
        if (define(promises[i], "constructor", unset)) reasons[reasons.length] = promises[i];
        else failed[failed.length] = promises[i];
      }
      return;
    }
    for (i = 0; i < promises.length; i++) {
      try { apply(then, promises[i], [ignore, function (r) { reasons[reasons.length] = r; }]); } catch (_) { failed[failed.length] = i; }
    }
    done[0] = true;
  };
})(Promise.prototype.then, Reflect.apply, Reflect.defineProperty, Object.freeze)`;

// Calls a function, under a time limit if given, from a context of its own, so the script's
// context does not drain its job queue afterwards, as it does after each runInContext.
const caller = vm.createContext(Object.create(null));
const CALL = new vm.Script("call[0](call[1], call[2], call[3], call[4], call[5])");
// Runs nothing, so the script's context drains its job queue and nothing else.
const DRAIN = new vm.Script("void 0");
// When a constructor could not be pinned, marking may run a getter the script hid and
// gets a time limit: what is left of the budget, and at least this even with the budget
// spent, so a paused process does not leave a rejection to reach the process.
const MARK_FLOOR_MS = 250;
// The same for draining, which may then run jobs that getter queued, after a run that
// went well: a process paused past it would time out a run that finished.
const DRAIN_FLOOR_MS = 250;
/** The longest time-out Node's vm takes, 2^32 - 1 ms (about 50 days). */
export const VM_TIMEOUT_MAX_MS = 4_294_967_295;

/**
 * Handles every unchained promise and returns the reasons of the ones that were
 * rejected, and how many it could not handle. It marks them from another context, so nothing of ours is on the
 * script's global while script code could run. With `read` the script's context
 * then drains its job queue, which runs the handlers. Without it (the run already
 * failed, maybe on time) it runs no more of the script's jobs.
 *
 * No script code can run while a promise whose constructor was pinned is marked
 * (docs/runner-limits.md), so those are marked first with no time limit: no watchdog
 * thread, and a busy machine can neither time out a run that finished nor leave one of
 * them to reach the process. When every promise was pinned, draining has no limit either.
 *
 * Otherwise marking the rest may run a getter the script hid, so that and draining get what
 * is left of the budget and at least their floor. If that getter never returns, this throws
 * the timeout error and the unpinned promises not yet marked can still reach the process. Node reports a
 * time-out whenever its watchdog fired, also when the process was paused after the work
 * was done, so marking that went through every promise is not timed out. The floors are
 * not the script's time: a run that ends past the budget then times out.
 */
function settle(fn: unknown, promises: Promise<unknown>[], context: vm.Context, clock: Budget, read: boolean): { reasons: unknown[]; unhandled: number } {
  const reasons: unknown[] = [];
  const failed: unknown[] = [];
  const done = [false];
  if (typeof fn !== "function" || promises.length === 0) return { reasons, unhandled: 0 };
  const timeout = (floor: number) => Math.min(Math.max(floor, Math.floor(clock.limitMs - clock.elapsed())), VM_TIMEOUT_MAX_MS);
  const pinned: Promise<unknown>[] = [];
  const loose: Promise<unknown>[] = [];
  try {
    caller.call = [fn, promises, pinned, loose, done, true];
    CALL.runInContext(caller);
    caller.call = [fn, pinned, reasons, failed, done, false];
    if (pinned.length > 0) CALL.runInContext(caller);
    if (loose.length === 0) {
      if (read) DRAIN.runInContext(context);
    } else {
      done[0] = false;
      caller.call = [fn, loose, reasons, failed, done, false];
      try {
        const ms = timeout(MARK_FLOOR_MS);
        limited(ms, () => CALL.runInContext(caller, { timeout: ms }));
      } catch (e) {
        if (!isTimeout(e) || !done[0]) throw e;
      }
      if (read) {
        const ms = timeout(DRAIN_FLOOR_MS);
        limited(ms, () => DRAIN.runInContext(context, { timeout: ms }));
      }
      if (read && clock.elapsed() > clock.limitMs) throw clock.timedOut();
    }
  } catch (e) {
    throw isTimeout(e) ? clock.timedOut() : e;
  } finally {
    delete caller.call;
  }
  return { reasons, unhandled: failed.length };
}

/**
 * The run's error when a promise could not be handled: the script made it non-extensible or gave it
 * an own constructor that is not configurable, and looking up its constructor or species failed. Whether it was rejected cannot be read without that lookup.
 */
function notHandled(name: string, count: number): Error {
  const what = count === 1 ? "a promise" : `${count} promises`;
  return new Error(`script "${name}" left ${what} the runner could not handle, because looking up its constructor threw; if it was rejected, that reaches the process`);
}

/** The run's error when the script left promises rejected, named after the script. */
function leftRejected(name: string, reasons: unknown[], context: vm.Context, clock: Budget): Error {
  const first = toError(reasons[0], context, clock);
  const what =
    reasons.length === 1
      ? `script "${name}" left a promise rejected that nothing handled: ${first.message}`
      : `script "${name}" left ${reasons.length} promises rejected that nothing handled; the first: ${first.message}`;
  return Object.assign(new Error(what, { cause: first }), { name: "UnhandledPromiseRejection" });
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
  private started = performance.now();
  constructor(readonly limitMs: number) {}

  /** Starts the budget over, when the script's own code is about to run. */
  start(): void {
    this.started = performance.now();
  }

  elapsed(): number {
    return performance.now() - this.started;
  }

  /**
   * Whole milliseconds left for the next call into the script, at most Node's limit for a
   * vm time-out; throws the timeout error when none are left.
   */
  left(): number {
    const left = Math.min(Math.floor(this.limitMs - this.elapsed()), VM_TIMEOUT_MAX_MS);
    if (left < 1) throw this.timedOut();
    return left;
  }

  /** Node's timeout error names the slice a call was given; this names the script's whole budget. */
  timedOut(): Error {
    return Object.assign(new Error(`Script execution timed out after ${this.limitMs}ms`), { code: TIMEOUT });
  }
}

const TIMEOUT = "ERR_SCRIPT_EXECUTION_TIMEOUT";

/**
 * Whether a thrown value is an error of this realm: ours (the time limit, a value that
 * cannot be stored). Anything else came from the script's context and is read only
 * there, under its budget: on this side a Proxy trap or a getter would run with no time
 * limit. For an object that is not a Proxy, `instanceof` only walks prototypes.
 */
function ours(e: unknown): e is Error {
  return typeof e === "object" && e !== null && !types.isProxy(e) && e instanceof Error;
}

/**
 * Whether a thrown value is a time-out: ours, or Node's, which Node makes in the script's
 * context. Reads only an own data property, so no getter of the script runs.
 */
function isTimeout(e: unknown): boolean {
  if (typeof e !== "object" || e === null || types.isProxy(e)) return false;
  const code = Object.getOwnPropertyDescriptor(e, "code");
  return code !== undefined && "value" in code && code.value === TIMEOUT;
}

/**
 * Runs an expression in the script's context with what is left of the budget. What it
 * throws is caught in the context and handed back as a value: when a throw leaves
 * runInContext, Node reads the thrown value's `stack` after the time limit is over, so
 * a `stack` getter or Proxy trap that never returns would hang the runner. Only a
 * time-out still leaves runInContext as an exception. `code` is always the runner's own:
 * script text pasted in here could close the wrapper and hand back any value as `out`.
 */
function inContext(code: string, context: vm.Context, clock: Budget): unknown {
  let out: unknown[];
  try {
    const ms = clock.left();
    out = limited(ms, () => vm.runInContext(`(function () { try { return [false, ${code}]; } catch (e) { return [true, e]; } })()`, context, { timeout: ms }) as unknown[]);
  } catch (e) {
    if (isTimeout(e)) throw clock.timedOut();
    throw e;
  }
  // Index reads of an array literal of the context: own data properties, no script code runs.
  if (out[0] === true) throw out[1];
  return out[1];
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
  // Names the script cannot guess, so it cannot have set a trap on them. Both values
  // are the context's own: a toJSON can list the global and find them while it runs.
  const slot = `__tps_${randomUUID().replaceAll("-", "")}`;
  let json: unknown;
  try {
    context[`${slot}f`] = stringify;
    context[`${slot}v`] = value;
    json = inContext(`${slot}f(${slot}v)`, context, clock);
  } finally {
    forget(context, `${slot}f`);
    forget(context, `${slot}v`);
  }
  if (typeof json !== "string") throw new TypeError("its toJSON returned nothing that JSON can hold");
  return JSON.parse(json);
}

/**
 * Adobe's limits page, "Script profile values":
 * https://github.com/AdobeDocs/target.en/blob/main/help/main/r-troubleshooting-target/target-limits.md
 * A return value over 2,048 characters is a hard limit (Target disables the script);
 * no more than 256 is recommended "for performance reasons".
 */
const MAX_RETURN_CHARS = 2048;
const RECOMMENDED_RETURN_CHARS = 256;

/**
 * The size Target measures a stored value by: a string by its length, an array by its
 * values joined (a value that is not a string counts as its JSON). Adobe gives no limit
 * for an object, so it has none.
 */
function returnSize(value: unknown): { size: number; what: string } | undefined {
  if (typeof value === "string") return { size: value.length, what: "this one is" };
  if (Array.isArray(value)) {
    const size = value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("").length;
    return { size, what: "the array's values together are" };
  }
  return undefined;
}

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** Throws for a stored value over Target's hard limit. */
function overLimit(value: unknown): void {
  const r = returnSize(value);
  if (r && r.size > MAX_RETURN_CHARS) {
    throw new RangeError(`Target disables a script whose return value is over 2,048 characters; ${r.what} ${thousands(r.size)}`);
  }
}

/** A note for a stored value over Adobe's recommended size, which Target still keeps. */
function overRecommended(value: unknown): string | undefined {
  const r = returnSize(value);
  if (r && r.size > RECOMMENDED_RETURN_CHARS) {
    return `Adobe recommends a return value of no more than 256 characters, for performance; ${r.what} ${thousands(r.size)}`;
  }
  return undefined;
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
})`;

/**
 * Takes one of the runner's slots off the script's global. The script can list the
 * global, find the slot and make it permanent; then it stays, and the script keeps
 * its own result or time-out instead of the runner's TypeError.
 */
function forget(context: vm.Context, slot: string): void {
  try {
    delete context[slot];
  } catch {
    // Pinned by the script: nothing of ours is lost by leaving it.
  }
}

/**
 * Errors thrown by a script come from the sandbox's realm, so `instanceof Error`
 * is false for them; copy name, message and stack instead of stringifying in
 * this realm. Errors from this realm (the time limit) pass through.
 */
function toError(e: unknown, context: vm.Context, clock: Budget): Error {
  if (ours(e)) return e;
  // A primitive reads the same in this realm and runs none of the script's code, so it needs
  // no budget: the script's String may be replaced, and the budget may be spent.
  if (e === null || (typeof e !== "object" && typeof e !== "function")) return new Error(String(e));
  // A name the script cannot guess or have made read-only, as in storable.
  const slot = `__tps_${randomUUID().replaceAll("-", "")}`;
  let described: unknown[] = [];
  try {
    context[slot] = e;
    described = inContext(`${DESCRIBE_THROWN}(${slot})`, context, clock) as unknown[];
  } catch {
    // The budget ran out before or while describing it; fall through to the generic message.
  } finally {
    forget(context, slot);
  }
  // Index reads only: the array is the script context's, and destructuring would run its
  // Array.prototype[Symbol.iterator], which the script can replace.
  const text = (i: number) => (typeof described[i] === "string" ? (described[i] as string) : undefined);
  const [message, name, stack] = [text(0), text(1), text(2)];
  const error = new Error(message ?? "Script threw a value that cannot be read as text");
  if (name !== undefined) error.name = name;
  if (stack !== undefined) error.stack = stack;
  return error;
}

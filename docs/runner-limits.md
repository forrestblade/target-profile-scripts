# Runner limits

What `runScript` guards against, and what it does not. Measured on Forrest's MacBook Pro (M3 Pro, 18 GB) on Node 22.16, 24.24 and 26.15 unless a line says otherwise, on 2026-12-13, with other work running on the machine, so treat the timings as rough.

## What a script can reach

Every object a script can reach is made inside its own context: the global starts empty with no prototype, `page`, `landing`, `referrer`, `mbox`, `profile`, `user`, `crs` and `console` are copies built there, and their methods take strings in and hand back primitives or JSON copies. So `mbox.constructor.constructor('return process')()` and the same trick through any method, array, stored attribute, error the runner threw, or the global get the context's own `Function`, which has no `process`. `test/run.test.ts` tries each of those paths. `target-ps lint` flags `x.constructor.constructor` as a `forbidden-global` error.

This closes the known way out, not every one. Node's `vm` is not a security boundary, and a script can still spend its whole time budget or, with a long budget, all of the heap (below). Run untrusted scripts only in a process you are willing to lose.

Values a script keeps with `user.setLocal` go back to it as they are, except objects made outside any script, which come back as JSON copies. Two consequences: a library caller's own objects in `state.locals` come back as copies, and so does a script's object with no prototype.

## Time

Each run has one budget, `timeoutMs` (100 ms by default), for the script's own code: the body with its promise jobs, reading the return value as JSON, and describing a thrown or rejected value each get what is left of it. When it runs out the result is `Script execution timed out after <timeoutMs>ms`. The budget starts when the script's code starts: putting the sandbox objects in a fresh context is the runner's work and can be slow on a busy machine, so it does not count against the script.

Small overruns remain:

- V8 stops a script between steps, not inside one built-in call. `new Array(1e7).fill(1.5)` in a loop ran 174 ms on a 100 ms budget.
- Handling promises the script left rejected still runs after the budget is spent, so they are marked handled even after a time-out. When every promise took the runner's own `constructor` (below), attaching the handlers and reading the reasons run with no time limit at all, because no script code can run in them, so a busy machine can neither time out a run that finished there nor leave a rejection to reach the process.
- Otherwise each of those two steps gets what is left of the budget and at least 250 ms. It takes microseconds; the 250 ms is room for a busy machine that pauses the process. Under load, 20 ms let 55 of 4,500 timed-out runs leak their rejection, and timed out 31 of 22,500 runs that had finished while it read their reasons; with 250 ms that was 0 of 4,500 and 0 of 18,000. Node also reports a time-out when the process was paused just after attaching the handlers; the runner does not count that against the script.
- The 250 ms is not the script's. Script code runs in it only through a promise the script made non-extensible, or gave a `constructor` that cannot be replaced, when `then` reads its `constructor` or that constructor's species, or calls the species, and that runs the script's code: a getter, a species constructor, or a job either of them queued (below). No getter is needed; a plain species constructor that spins is enough. When that happens and the run ends past its budget, it fails with `Script execution timed out after <timeoutMs>ms` and nothing is stored, even though that code finished. Code there that never returns is cut off when the rest of the budget runs out, or after 250 ms when less than that is left.

Under heavy load (36 runners and 12 busy loops on 11 cores, load 20 to 40), about 23,000 runs saw no time-out while promises were handled, and none of about 6,900 timed-out runs leaked its rejection (2026-12-16).

A heavily loaded machine can still time out a script that would finish: the budget is wall-clock time, and the process can be paused for longer than any margin (once 1,508 ms here). With 36 runners and 12 busy loops on 11 cores, a one-line script at the default 100 ms timed out in 24 of 4,536 runs on macOS at load 18 to 30, and in 55 of 6,048 runs on Linux (Debian 12 in a virtual machine on the same Mac), all while its body ran (2026-12-16). Running it again clears it; `--timeout` gives a busy machine more room.

Node's own time limit is lost when it fires while V8 reports a rejected promise that has no handler yet ([nodejs/node#67770](https://github.com/nodejs/node/issues/67770), open). Node's reject callback runs JavaScript inside a `TryCatch` that swallows the stop, and the watchdog fires only once, so the script runs on until it ends by itself, which an endless loop never does; if it does end, Node still throws "Script execution timed out". V8 commit 17a1e55 (November 2026) makes promise rejection pass the stop on; Node 26.15 ships V8 14.6 without it. Load only changes the odds that the stop lands there. A bare `vm.runInContext` call that rejected 200,000 promises and then looped forever, with a 100 ms limit, ran on for good in 4 of 8 processes on Node 22.24, 4 of 8 on 24.24 and 6 of 8 on 26.15 (macOS, load 17 to 30), with and without `microtaskMode: "afterEvaluate"` and with and without promise hooks. The same call with fulfilled promises, or with rejected ones whose handler was attached first, always stopped (64 processes). A promise hook cannot attach that handler in time: `Promise.reject` reports the rejection before the hook sees the promise. `target-ps run` hung the same way on a script that rejected 200,000 promises and then looped, in 5 of 8 runs at `--timeout 100`. Nothing inside the thread can stop that, so run scripts you do not trust in a process you can kill.

## Thrown values

A script can throw anything, including a Proxy whose traps never return or an object whose `stack`, `message` or `code` getter never returns. A primitive (a number, string, boolean, bigint, symbol, `null` or `undefined`) is turned into text in the runner, which runs no script code and needs no budget. Anything else the runner reads only inside the script's context, under what is left of the budget:

- The script's body is compiled on its own with `vm.compileFunction` and called by a random name, never pasted into the runner's code. A script that tries to close the runner's wrapper early, to hand the runner a value of its choosing, is a `SyntaxError`.
- Every call into the context catches what the script threw there and hands it back as a value. When an exception leaves `vm.runInContext`, Node reads its `stack` after the time limit is over, so a `stack` getter that never returns hung the runner on Node 22.24, 24.24 and 26.15 alike.
- On the runner's side a thrown value is checked only with `util.types.isProxy`, `instanceof` on a value that is not a Proxy, and an own data property `code` for a time-out. None of those runs script code.
- The description is read by index, not by destructuring, so a replaced `Array.prototype[Symbol.iterator]` is never called, and the value sits on the global under a random name.

A value that cannot be read in time becomes `Script threw a value that cannot be read as text`. `test/run.test.ts` throws each of these.

## Rejected promises

`node:v8` promise hooks record the promises a run creates and which ones something waits on (`.then`, `.catch`, `await`, `Promise.all`). After the run each of the rest gets a rejection handler, made in the script's context before the body ran, which marks it handled at once. The handlers are attached from a separate context, so nothing of the runner's sits on the script's global while script code could run; the script's context then drains its job queue to record the reasons. The reasons are read when there is budget left and no other error, and the first is reported as `script "<name>" left a promise rejected that nothing handled: <reason>` (`left N promises rejected ...; the first: <reason>` for more).

### Why handling them needs no time limit when every constructor is pinned

A step with no time limit that ran script code could hang the runner, so the runner first tries to give every promise an own `constructor` of `undefined`, and only when all of them take it (the usual case) does it mark them and drain the queue with no time limit and no watchdog. Why no script code can run then:

- Pinning calls `Reflect.defineProperty`, taken before the script ran, with one frozen descriptor that has no prototype. A promise from the hooks is an ordinary object, never a Proxy, so this reads only the descriptor's own fields and the promise's own property, calls nothing, and returns `false` instead of throwing when the promise is non-extensible or its `constructor` is not configurable (no error object, so no `Error.prepareStackTrace`).
- Marking calls the original `then` through the original `Reflect.apply` with an array literal of two handlers. `then` reads `constructor`, finds the own `undefined` and uses the built-in Promise without looking up a species; nothing else it does reads a property the script can reach, and the rejection tracker it tells is Node's.
- Draining: every call into the context empties its job queue before it returns, and a run that failed is not drained, so when the runner drains, the queue holds only the jobs marking queued: our two handlers, one of which ignores the value and the other writes the reason into an array of the runner's own realm. Each settles a promise the built-in Promise made, with nothing chained to it, with `undefined`, which is not a thenable, so they queue nothing more. A `then` the script later put on a fulfilment value is never read.
- FinalizationRegistry callbacks and `Atomics.waitAsync` run from tasks on the event loop, which cannot turn while `runScript` runs.

The work then grows with the number of promises the script made, which its budget bounds, and can take longer than making them did: 1,000,000 rejected promises took 2.8 s to make and 3.2 to 4.7 s to handle, most of it Node's own rejection tracking (1,000,000 fulfilled ones: 2.0 s), so such a run can last three to four times its budget: under load, a loop making fulfilled promises until a 2,000 ms time-out ended after 5.9 to 7.6 s. `test/run-details.test.ts` leaves up to 200,000 rejected promises after a time-out and checks that none reaches the process. Far more than that, and Node's own list of unhandled rejections overflows while the body runs, whatever the runner does. If any constructor cannot be pinned, both steps keep the time limit and the 250 ms floors above. `test/run-details.test.ts` sets fifteen traps that never return (descriptor field, constructor, species and `then` getters, a Proxy prototype, replaced built-ins, `Array.prototype` setters, a Promise subclass and more) and runs them in a child process with a time limit, so a hole fails the test instead of hanging it.

Not covered: a promise the script made non-extensible (`Object.preventExtensions`, `Object.seal` or `Object.freeze`), or gave an own `constructor` that is not configurable (`Object.defineProperty(p, 'constructor', { value: 5 })`), whose constructor lookup fails. On such a promise the runner cannot set its own `constructor`, so `then` reads the one on the promise or its prototype chain, then that constructor's `Symbol.species`. If either is a getter that never returns, the run fails on time without hanging; if either throws, or gives something that is not an object or a constructor (`Promise.prototype.constructor = 5`), the run fails with `script "<name>" left a promise the runner could not handle, because looking up its constructor threw; ...`. Either way, if that promise was rejected, it reaches the process as an unhandled rejection. One such promise also puts the time limit back on marking all the others, so when its getter never returns, or there are many promises and the floor runs out, the rejected ones not yet marked reach the process too: 300,000 rejected promises and one non-extensible one, with a 1,500 ms budget, left the last 131,071 to reach the process in one run at load about 8 (2026-12-16). `test/run-details.test.ts` runs each of these. The same happens to a promise the script's code rejects while the runner reads the first reason (a `message` getter or a `toString` that calls `Promise.reject`): the runner has stopped recording promises by then. The `target-ps` binary keeps a process listener that reports it in one line and exits 1. A library caller would see Node's default behaviour for it.

## Memory: no cap

A script that allocates without end grows the Node process's heap until Node aborts with "JavaScript heap out of memory". It cannot be caught.

What the sandbox can do:

- `vm` contexts share their isolate's heap. Node's `vm` has no memory option; `vm.measureMemory()` only measures, asynchronously.
- The only per-script cap in Node is a `Worker` with `resourceLimits` (`maxOldGenerationSizeMb` and friends). A worker that runs out ends with `ERR_WORKER_OUT_OF_MEMORY` and the main thread carries on; checked here on Node 26.15 with a 32 MB cap.

Why the runner does not use one:

- `runScript` is synchronous, and the objects a script sees (`user`, `profile`, `mbox` and the rest) are closures over the visitor state in the caller's thread. In a worker the state would be copied in and out on every run, and the caller would either wait on `Atomics.wait` (blocking) or get a promise (a breaking change to `runScript`, `simulate` and `Journey`).
- Cost: starting a worker took about 50 ms; a call to a reused worker through `Atomics.wait` and `receiveMessageOnPort` about 3 ms; a run today takes about 2 ms. `trafficBucket`'s tests run 800 scripts.
- Under Vitest the worker would have to load TypeScript, which Node 22.16 does not do without a flag.

What protects you instead is the time budget. Allocation in a tight loop ran at about 0.6 GB/s, and Node's default heap limit on this machine is about 4 GB (`v8.getHeapStatistics().heap_size_limit`, 4192 MB). At the default 100 ms the five allocation patterns tried (arrays, typed arrays, repeated strings, string doubling, split) grew the process by at most about 230 MB, and string doubling stops at once with `Invalid string length`. Raise `timeoutMs` to several seconds and a script can reach the heap limit.

If you run scripts you do not trust with a long budget, run `target-ps` in its own process with a smaller heap, for example `node --max-old-space-size=512 node_modules/.bin/target-ps run ...`, so an out-of-memory abort ends that process only.

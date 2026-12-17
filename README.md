# target-profile-scripts

[![ci](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml/badge.svg)](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml)

A local test harness and 16 reusable Adobe Target profile scripts. Run scripts against sample requests, replay visitor sessions, and lint before adding them to Target.

## Install

Requires Node 22.12+, 24 or 26.

    npm install --save-dev target-profile-scripts

The package ships the compiled library, the `target-ps` command and the `scripts/` folder, so `node_modules/target-profile-scripts/scripts/*.js` can be linted, replayed or copied into Target. The command is also installed under the package's name, `target-profile-scripts`. Inside the project, `npx target-ps` runs it. Outside a project, `npx target-profile-scripts` fetches the package and runs it, since npx runs the command named after the package.

From a clone:

    git clone https://github.com/forrestblade/target-profile-scripts.git
    cd target-profile-scripts
    npm ci
    npm run build

and use `node dist/cli.js` where this README says `target-ps`.

## Quick start

In a project with the package installed, lint a shipped script, then replay two sessions through it:

    npx target-ps lint node_modules/target-profile-scripts/scripts/visitCount.js
    echo '[{"mbox":{"name":"home"}},{"mbox":{"name":"home"},"user":{"isNewSession":true}}]' > visits.json
    npx target-ps run node_modules/target-profile-scripts/scripts/visitCount.js --requests visits.json --json

The first prints `ok   visitCount  413 chars, ~344 instructions, 0 errors, 0 warnings`, the second `{ "visitCount": 2 }`. `.github/scripts/pack-smoke.sh` runs these three lines against the packed tarball in CI.

## What's here

- `src/` models `page`, `landing`, `referrer`, `mbox`, `profile`, `user` and `crs` (customer attributes) from Adobe's [profile script reference](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/profile-parameters) and [variable glossary](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/variables-profiles-parameters-methods). Visitor attributes, profile parameters and per-script locals persist across requests.
- `src/lint.ts` checks each script against Adobe's documented limits and the reasons Target disables scripts (see [Lint rules](#lint-rules)), and `lintAll` adds the account-wide limits.
- `scripts/` reusable scripts. Each has a header saying what it returns and what the page has to send, stays under 1,300 characters and passes lint with no warnings.

| Script | Returns |
|---|---|
| **Visits** | |
| `visitCount` | sessions seen, counting this one |
| `daysSincePreviousVisit` | whole days between the previous session and this one, unset in the first session |
| `engagementSegment` | `new`, `active`, `returning` or `reactivated`, judged per session |
| **Orders** | |
| `purchaseCount` | orders, ignoring consecutive repeats of the same `orderId` |
| `daysSinceLastPurchase` | whole days since the last order, unset until the first |
| `lifetimeOrderValue` | total order value, ignoring consecutive repeats of the same order |
| **Interests** | |
| `favoriteCategory` | top category by Adobe's documented category affinity scoring, top five kept |
| `lastCategoryViewed` | latest category the page sent (`user.categoryId` or `category`) |
| `loyaltyTier` | an allowlisted tier sent from signed-in pages, remembered elsewhere |
| **Campaigns and activities** | |
| `firstTouchCampaign` | first `utm_campaign` ever, set once |
| `lastTouchCampaign` | most recent `utm_campaign` |
| `activitiesSeen` | every activity ID the visitor has been in, as `,id,id,` for contains rules |
| `trafficBucket` | a random 0-99 kept for the visitor, for mutually exclusive activities |
| **Device, place, QA** | |
| `deviceClass` | `phone`, `tablet` or `desktop` |
| `regionBucket` | US Census region from `profile.geolocation` (Target's lowercase names, `united states`, `texas`), `intl`, or `unknown` |
| `qaFlag` | the `adobeQA` token for the session the tester arrived in |

Every active script runs on every mbox call, and Adobe recommends fewer than 5,000 instructions across all of them. Lint estimates all 16 together at about 12,900 (a static estimate that counts every branch, so it is high), so pick the scripts you need rather than adding the whole folder.

Target drops a visitor's profile after 14 days without a visit unless Adobe extends the lifetime (up to 90 days). Scripts that look at long gaps (`engagementSegment`, `daysSincePreviousVisit`, `daysSinceLastPurchase`) only see gaps shorter than the lifetime; replay with `--lifetime 14` to see what a default account does.

## Command line

    target-ps lint <script.js>...                     check scripts against Target's limits
    target-ps run <script.js>... --requests <file>    replay requests through the scripts
    target-ps --help | --version

The examples below run from a clone (`examples/` is in the repo, not in the package). Each one is a transcript that `test/readme.test.ts` runs and compares, so the output shown is what the command prints.

### target-ps lint

Checks each script against Target's limits (see [Lint rules](#lint-rules)) and prints its size, instruction estimate and problems. With more than one script it adds a line for all of them together, since every active script runs on every mbox call.

```console
$ target-ps lint scripts/visitCount.js scripts/purchaseCount.js
ok   visitCount  413 chars, ~344 instructions, 0 errors, 0 warnings
ok   purchaseCount  603 chars, ~763 instructions, 0 errors, 0 warnings
all 2 scripts  ~1107 instructions per mbox call
```

`examples/flawed.js` has three mistakes. Errors make `lint` exit 1; warnings and info do not.

```console
$ target-ps lint examples/flawed.js
FAIL flawed  264 chars, ~1633 instructions, 2 errors, 1 warnings
  warning loop-iterations      for loop has 100 iterations; Adobe recommends at most 50.  (3:1)
  error   regex-dot-star       Regex /.*sale/ starts an alternative with .*; Adobe says this can interrupt the script on long input.  (6:5)
  error   undefined-variable   windw is never declared and is not a Target object or ES5 built-in; Target disables scripts that reference an undefined variable.  (7:17)
  info    no-try-catch         No try/catch. Adobe suggests wrapping the script so a bad input fails gracefully instead of disabling the script.
$ echo $?
1
```

`target-ps lint scripts/*.js` passes all 16 scripts but warns that together they estimate about 12,900 instructions per mbox call, over Adobe's 5,000 (a static estimate that counts every branch, so it is high). Pick the scripts you need rather than adding the whole folder.

### target-ps run

Replays a JSON array of requests (see [Request format](#request-format)) through the scripts as one visitor and prints what each script returned. A script's return value becomes `user.<name>`; returning nothing keeps the old value. An object or array is kept as the JSON it turns into (a `Date` becomes its ISO string). A return value that is not JSON data (a BigInt, a symbol, a function, a cycle) or that throws or runs past the time limit while being read (a `toJSON`, a getter, a Proxy) is reported as `ERROR returned value cannot be stored: <reason>` and the old value stays. So is a promise the script leaves rejected with nothing to handle it: `ERROR script "<name>" left a promise rejected that nothing handled: <reason>`. A string return value over 2,048 characters, or an array whose values together are (a value that is not a string counts as its JSON), is refused the same way: Adobe's [limits page](https://github.com/AdobeDocs/target.en/blob/main/help/main/r-troubleshooting-target/target-limits.md#script-profile-values) makes 2,048 a hard limit past which Target disables the script. It recommends no more than 256 for performance; a value over that is kept, with a line `info: Adobe recommends a return value of no more than 256 characters, for performance; this one is <n>` under its result (on stderr with `--json` or `--table`, as `#<request> <name>: info: ...`), and the exit code does not change. Each script gets one time budget of 100 ms for running, its promise jobs and the reading of what it returned or threw; `--timeout <ms>` changes it. Error messages are always one line. `examples/requests.json` holds a home page visit, two orders and a reload of the first confirmation page.

```console
$ target-ps run scripts/purchaseCount.js scripts/lifetimeOrderValue.js --requests examples/requests.json
#1 home  https://shop.example.com/?utm_campaign=spring
   purchaseCount -> 0
   lifetimeOrderValue -> 0
#2 orderConfirmPage
   purchaseCount -> 1
   lifetimeOrderValue -> 19.99
#3 orderConfirmPage
   purchaseCount -> 1
   lifetimeOrderValue -> 19.99
#4 orderConfirmPage
   purchaseCount -> 2
   lifetimeOrderValue -> 24.99
final user.*: {"purchaseCount":2,"lifetimeOrderValue":24.99}
```

`--json` prints only the final `user.*` attributes. JSON has no `NaN` or `Infinity`, so such a value shows as `null` there, with a line on stderr saying which (`user.<name> is NaN, which JSON shows as null`). If a script threw, each error goes to stderr as `#<request> <script>: <message>`, as with `--table`, and the exit code is 1:

```console
$ target-ps run scripts/purchaseCount.js --requests examples/requests.json --json
{
  "purchaseCount": 2
}
```

`--timeout <ms>` sets each script's time budget, for a slow or busy machine:

```console
$ target-ps run scripts/purchaseCount.js --requests examples/requests.json --json --timeout 2000
{
  "purchaseCount": 2
}
```

`--table` prints `user.*` after every request, one column per script. `examples/journey.json` is one visitor over three sessions and 45 days: a phone visit from a spring campaign with an order, a signed-in desktop visit with a second order and a reload, and a win-back visit 40 days later.

```console
$ target-ps run scripts/visitCount.js scripts/purchaseCount.js scripts/engagementSegment.js scripts/firstTouchCampaign.js --requests examples/journey.json --table
#  mbox              visitCount  purchaseCount  engagementSegment  firstTouchCampaign
-  ----------------  ----------  -------------  -----------------  ------------------
1  home              1           0              new                spring
2  category          1           0              new                spring
3  orderConfirmPage  1           1              new                spring
4  account           2           1              active             spring
5  category          2           1              active             spring
6  orderConfirmPage  2           2              active             spring
7  orderConfirmPage  2           2              active             spring
8  home              3           2              reactivated        spring
9  category          3           2              reactivated        spring
```

Without `--lifetime` the profile never expires. `--lifetime <days>` drops it after that many idle days, as Target does (14 by default, up to 90 on request to Adobe). With Target's default, the visitor who comes back after 40 days is a new visitor:

```console
$ target-ps run scripts/visitCount.js scripts/purchaseCount.js scripts/engagementSegment.js scripts/firstTouchCampaign.js --requests examples/journey.json --table --lifetime 14
#  mbox              visitCount  purchaseCount  engagementSegment  firstTouchCampaign
-  ----------------  ----------  -------------  -----------------  ------------------
1  home              1           0              new                spring
2  category          1           0              new                spring
3  orderConfirmPage  1           1              new                spring
4  account           2           1              active             spring
5  category          2           1              active             spring
6  orderConfirmPage  2           2              active             spring
7  orderConfirmPage  2           2              active             spring
8  home              1           0              new                winback
9  category          1           0              new                winback
```

Run every script through the journey with `target-ps run scripts/*.js --requests examples/journey.json --table`. `run` exits 1 if any script threw on any request.

### Help, version and bad input

```console
$ target-ps --help
target-ps: Adobe Target profile scripts, locally

  target-ps lint <script.js>...                 check scripts against Target's limits (exit 1 on errors)
  target-ps run <script.js>... --requests f.json  replay a JSON array of requests through the scripts
  target-ps --help | --version

Options for run:
  --requests <file>   JSON array of requests: { mbox: {name, params}, page, landing, referrer, profile, user, crs, now }
  --json              print the final user.* attributes as JSON only (errors go to stderr)
  --table             print user.* after every request as a table, one column per script
  --lifetime <days>   drop the visitor's profile after this many idle days (Target's default is 14)
  --timeout <ms>      time budget for each script on each request (default 100)
$ target-ps --version
0.1.0
```

A missing file, a requests file that is not a JSON array or holds a request of the wrong shape (`null`, `"mbox": "home"` where an object belongs, or a number as a param value), a bad `--lifetime` or `--timeout`, `--json` with `--table`, two scripts with the same file name, a script name over 50 characters, a missing script or `--requests`, an unknown option or command prints one line starting `target-ps:` (plus the usage for the last three) and exits 2:

```console
$ target-ps run scripts/visitCount.js --requests package.json
target-ps: package.json must hold a JSON array of requests
$ echo $?
2
```

### Request format

`--requests` takes a JSON array. Each element is one location (mbox) request:

| Field | Meaning |
|---|---|
| `mbox` | `{ "name": "...", "params": { ... } }`. Param values are strings, as Target sends them (`"orderTotal": "19.99"`, not `19.99`). Params starting with `profile.` persist as profile parameters. |
| `page`, `landing`, `referrer` | URLs. `landing` defaults to `page`. |
| `profile` | `{ "params", "geolocation", "mobile", "browserTime", ... }`; `params` values are strings too. |
| `user` | `{ "isNewSession", "isFirstSession", "daysSinceLastVisit", "browser", ... }` |
| `crs` | Customer attributes for `crs.get(...)`, keyed `"<Datasource Name>.<Attribute name>"`. |
| `now` | Fixed clock for `new Date()` in the script, milliseconds since the epoch. |

Where Adobe's docs are silent, the runtime picks a behaviour and says so here:

- A parameter the request does not have reads as `""`, from `mbox.param`, `page.param`, `landing.param` and `referrer.param`. Adobe's docs do not say what Target gives (an empty string, `null` or `undefined`), only that a script is disabled when it references an invalid value. Adobe's advice covers all three: copy the value to a local variable with a fallback to a blank string, `var ids = mbox.param('ids') || '';`, and check it is not blank before using it. `profile.get` and `user.get` give `null` for a missing name, as Adobe documents.
- A script that returns `NaN` or `Infinity` keeps the number, and `target-ps run` prints it as `NaN` or `Infinity`. Adobe's docs do not say how Target stores it; Target's exported profile shows script values as text (`"1"`, `"44.0"`). Adobe's own `monetaryValue` example returns `NaN` when `orderTotal` is missing.

## Lint rules

Each rule comes from Adobe's [profile script guidance](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/profile-parameters); `RULES` in `src/lint.ts` lists them with the reason. Errors fail `target-ps lint`; warnings and info do not.

| Rule | Severity | Adobe's guidance |
|---|---|---|
| `es5-syntax` | error | Target runs Rhino; only ES5 parses |
| `undefined-variable` | error | an undefined variable is the first reason Adobe gives for a disabled script |
| `forbidden-global` | error | scripts run server-side, with no browser, Node or dynamic code (also flags `x.constructor.constructor`, which is `Function`) |
| `regex-dot-star` | error | a leading `.*` can interrupt the script on a few hundred characters of input |
| `max-name-length` | error | script names have a hard limit of 50 characters ([limits page](https://github.com/AdobeDocs/target.en/blob/main/help/main/r-troubleshooting-target/target-limits.md)); the name is the file name without `.js` |
| `recs-prefix` | warning | a script for Recommendations' Most Viewed or Top Sellers by Profile Attribute must be named with the prefix `recsAttribute` ([Recommendations key page](https://github.com/AdobeDocs/target.en/blob/main/help/main/c-recommendations/c-algorithms/base-the-recommendation-on-a-recommendation-key.md)); flags a name like `recs_attribute_region` or `RecsAttributeRegion` that spells it another way |
| `max-length` | warning | do not exceed 1,300 characters |
| `loop-iterations` | warning | do not exceed 50 loop iterations per script; every pass of every loop counts, nested loops multiply |
| `open-ended-loop` | warning | use limited `for` loops, not open-ended `for` or `while` |
| `instruction-estimate` | warning | over 2,000 instructions disables the script; every call costs 100, loop bodies count once per iteration |
| `regex` | warning | avoid regular expressions |
| `recursion` | warning | avoid recursion |
| `dependent-script` | warning | execution order is not guaranteed, so do not read another script's result |
| `param-fallback` | warning | copy a value to a local variable with a fallback to a blank string and check it is not blank; flags a method call or property read straight off `mbox.param`, `page.param`, `landing.param`, `referrer.param`, `profile.get`, `profile.param`, `profile.parameter`, `user.get`, `user.getLocal` or `user.header`, each of which can give a missing value |
| `console` | warning | `console.log` prints nothing server-side |
| `no-return` | warning | the return value is what sets `user.<name>` |
| `no-try-catch` | info | wrap the script in try/catch |
| `total-instructions` | warning | fewer than 5,000 instructions across all scripts (`lintAll`, `target-ps lint` with several files) |
| `max-active-scripts` | warning | no more than 300 active scripts |
| `duplicate-name` | error | two scripts with one name (the file name without `.js`) would set the same `user.<name>`; `target-ps run` refuses them outright |

The instruction count is an estimate: Adobe says it cannot be worked out by reading the code, and input size changes it.

### What lint does not catch

Lint reads the source; it does not run it, and it does not know your data. A script with no lint errors can still be disabled or return the wrong thing in Target. `test/lint-limits.test.ts` holds one passing example of each of these, so the list stays true:

- Runtime errors, such as reading a property of `null`. Replay real requests with `target-ps run` to find them, and wrap scripts in try/catch (the `no-try-catch` rule). `target-ps run` does not find a read of a parameter the page did not send: the runtime gives `""` for it (see [Request format](#request-format)), so `mbox.param('ids').split(',')` runs.
- Type mistakes. Mbox and profile parameters arrive as strings, so `mbox.param('orderTotal') + 1` concatenates.
- Loop counts whose bound is not a literal. `for (var i = 0; i < a.length; i++)` gets an `open-ended-loop` warning, but its iterations are not counted towards the 50.
- Slow regexes other than a leading `.*`. `/(a+)+b/` gets only the general `regex` warning.
- Recursion through more than one function: `a` calling `b` calling `a`.
- Reading another script's result through `user.get` with a computed name, or when that script was not linted in the same run.
- Forbidden globals reached through computed property names or one `.constructor` of a function. `forbidden-global` flags the names it reads and `x.constructor.constructor`, but not `[][c][c]` with `var c = 'constructor'`, nor `(function () {}).constructor` or `Object.getPrototypeOf(f).constructor`, which are `Function` too.
- Rhino's behaviour. Lint checks ES5 syntax; `target-ps run` executes on V8 with a time limit, not on Rhino with Target's instruction counter, so how close a script is to Target's limits can only be judged in Target (mboxTrace, or a response token).

## Library

```js
import { Journey, loadScript, lint } from "target-profile-scripts"; // from a clone: "./dist/index.js"

// From a clone: "scripts/purchaseCount.js". The path is read from the current folder.
const purchaseCount = loadScript("node_modules/target-profile-scripts/scripts/purchaseCount.js");
const sim = new Journey()
  .hit("orderConfirmPage", { params: { orderId: "A1" } })
  .hit("orderConfirmPage", { params: { orderId: "A1" } })   // reload
  .days(10).session()
  .hit("orderConfirmPage", { params: { orderId: "A2" } })
  .run([purchaseCount]);

sim.state.attributes.purchaseCount; // 2
lint(purchaseCount.source).ok;      // true
```

`simulate(scripts, requests)` does the same from a plain array of requests, and `runScript` runs one script for one request. Neither throws for what a script does: a throw, a time-out, a return value that cannot be stored or a promise left rejected comes back as `error` on that script's result (`simulate` also lists them with their request in `errors`). A rejection reaches your process only from a promise the script made non-extensible (`Object.freeze`, `seal` or `preventExtensions`) or gave an own `constructor` that is not configurable, when looking up its constructor or species throws, never returns or gives no constructor, and that run fails ([docs/runner-limits.md](docs/runner-limits.md#rejected-promises)). `{ timeoutMs }` sets the budget, 100 ms by default; like `--timeout` it must be a whole number of milliseconds from 1 to 4294967295, and anything else throws a `RangeError`, a mistake of the caller, not the script. Types ship with the package.

## Development

    npm ci
    npm run typecheck
    npm test                 # Vitest
    npm run coverage         # Vitest with v8 coverage and thresholds
    npm run build
    node dist/cli.js lint scripts/*.js
    node .github/scripts/pack-check.mjs   # fail if npm pack would ship more than dist, scripts, README and licence
    .github/scripts/pack-smoke.sh         # pack, install into a temp project, run the quick start and the library example

CI runs all of these on Node 22, 24 and 26.

`test/*.property.test.ts` are property tests with [fast-check](https://fast-check.dev): random valid ES5 scripts (`test/arbitraries.ts`) must not crash the linter or the runner, every limit switches on exactly one past its value, a literal-bound loop is counted as many times as it really runs, and running a script twice on copies of one profile gives the same result. A failure prints the counterexample and a seed; `fc.assert(..., { seed, path })` replays it.

## Notes

Local execution uses V8 with a wall-clock timeout, not Rhino's instruction counter. Run trusted scripts only; Node's `vm` is not a security sandbox. There is no memory cap: a script that allocates without end can crash Node with "heap out of memory" if its time budget is long enough (several seconds at the default heap size). Why, and what would add one, is in [docs/runner-limits.md](docs/runner-limits.md).

MIT licence. Changes are listed in [CHANGELOG.md](CHANGELOG.md); the release steps are in [docs/release.md](docs/release.md).

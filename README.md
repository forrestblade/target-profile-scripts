# target-profile-scripts

[![ci](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml/badge.svg)](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml)

A local test harness and 16 reusable Adobe Target profile scripts. Run scripts against sample requests, replay visitor sessions, and lint before adding them to Target.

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

## Lint rules

Each rule comes from Adobe's [profile script guidance](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/profile-parameters); `RULES` in `src/lint.ts` lists them with the reason. Errors fail `tps lint`; warnings and info do not.

| Rule | Severity | Adobe's guidance |
|---|---|---|
| `es5-syntax` | error | Target runs Rhino; only ES5 parses |
| `undefined-variable` | error | an undefined variable is the first reason Adobe gives for a disabled script |
| `forbidden-global` | error | scripts run server-side, with no browser, Node or dynamic code |
| `regex-dot-star` | error | a leading `.*` can interrupt the script on a few hundred characters of input |
| `max-length` | warning | do not exceed 1,300 characters |
| `loop-iterations` | warning | do not exceed 50 loop iterations per script; every pass of every loop counts, nested loops multiply |
| `open-ended-loop` | warning | use limited `for` loops, not open-ended `for` or `while` |
| `instruction-estimate` | warning | over 2,000 instructions disables the script; every call costs 100, loop bodies count once per iteration |
| `regex` | warning | avoid regular expressions |
| `recursion` | warning | avoid recursion |
| `dependent-script` | warning | execution order is not guaranteed, so do not read another script's result |
| `console` | warning | `console.log` prints nothing server-side |
| `no-return` | warning | the return value is what sets `user.<name>` |
| `no-try-catch` | info | wrap the script in try/catch |
| `total-instructions` | warning | fewer than 5,000 instructions across all scripts (`lintAll`, `tps lint` with several files) |
| `max-active-scripts` | warning | no more than 300 active scripts |

The instruction count is an estimate: Adobe says it cannot be worked out by reading the code, and input size changes it.

## Install

Requires Node 22.12+, 24 or 26.

Not on npm yet. Until it is, clone and build:

    git clone https://github.com/forrestblade/target-profile-scripts.git
    cd target-profile-scripts
    npm ci
    npm run build

Once published, it will be:

    npm install --save-dev target-profile-scripts
    npx tps --help

The package ships the compiled library, the `tps` command and the `scripts/` folder, so `node_modules/target-profile-scripts/scripts/*.js` can be linted, replayed or copied into Target.

## Command line

    tps lint <script.js>...                     check scripts against Target's limits
    tps run <script.js>... --requests <file>    replay requests through the scripts
    tps --help | --version

`lint` exits 1 if any script has an error. `run` prints each request and what each script returned; `--json` prints only the final `user.*` attributes, and `--table` prints `user.*` after every request, one column per script. `--lifetime <days>` drops the visitor's profile after that many idle days, as Target does (14 by default, up to 90 on request to Adobe); without it, the profile never expires. Both commands exit 2 on bad input (missing file, requests that are not a JSON array).

From a clone, use `node dist/cli.js` in place of `tps`:

    node dist/cli.js lint scripts/*.js
    node dist/cli.js run scripts/purchaseCount.js --requests examples/requests.json --json

`examples/requests.json` holds two orders and a confirmation-page reload; it returns `{"purchaseCount": 2}`.

`examples/journey.json` is one visitor over three sessions and 45 days: a phone visit from a spring campaign with an order, a signed-in desktop visit with a second order and a reload, and a win-back visit 40 days later. Run every script through it:

    node dist/cli.js run scripts/*.js --requests examples/journey.json --table

The last row reads `visitCount` 3, `purchaseCount` 2, `lifetimeOrderValue` 100.5, `engagementSegment` reactivated, `firstTouchCampaign` spring, `lastTouchCampaign` winback. That assumes a profile lifetime of at least 40 days; with `--lifetime 14`, Target's default, the third session is a new visitor.

### Request format

`--requests` takes a JSON array. Each element is one location (mbox) request:

| Field | Meaning |
|---|---|
| `mbox` | `{ "name": "...", "params": { ... } }`. Params starting with `profile.` persist as profile parameters. |
| `page`, `landing`, `referrer` | URLs. `landing` defaults to `page`. |
| `profile` | `{ "params", "geolocation", "mobile", "browserTime", ... }` |
| `user` | `{ "isNewSession", "isFirstSession", "daysSinceLastVisit", "browser", ... }` |
| `crs` | Customer attributes for `crs.get(...)`, keyed `"<Datasource Name>.<Attribute name>"`. |
| `now` | Fixed clock for `new Date()` in the script, milliseconds since the epoch. |

## Library

```js
import { Journey, loadScript, lint } from "target-profile-scripts"; // from a clone: "./dist/index.js"

const purchaseCount = loadScript("scripts/purchaseCount.js");
const sim = new Journey()
  .hit("orderConfirmPage", { params: { orderId: "A1" } })
  .hit("orderConfirmPage", { params: { orderId: "A1" } })   // reload
  .days(10).session()
  .hit("orderConfirmPage", { params: { orderId: "A2" } })
  .run([purchaseCount]);

sim.state.attributes.purchaseCount; // 2
lint(purchaseCount.source).ok;      // true
```

`simulate(scripts, requests)` does the same from a plain array of requests, and `runScript` runs one script for one request. Types ship with the package.

## Development

    npm ci
    npm run typecheck
    npm test                 # Vitest
    npm run coverage         # Vitest with v8 coverage and thresholds
    npm run build
    node .github/scripts/pack-check.mjs   # fail if npm pack would ship more than dist, scripts, README and licence
    .github/scripts/pack-smoke.sh   # pack, install into a temp project, run tps and import it

CI runs all of these on Node 22, 24 and 26.

## Notes

Local execution uses V8 with a wall-clock timeout, not Rhino's instruction counter. Run trusted scripts only; Node's `vm` is not a security sandbox.

MIT licence. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

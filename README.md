# target-profile-scripts

[![ci](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml/badge.svg)](https://github.com/forrestblade/target-profile-scripts/actions/workflows/ci.yml)

A local test harness and 12 reusable Adobe Target profile scripts. Run scripts against sample requests, replay visitor sessions, and lint before adding them to Target.

## What's here

- `src/` models `page`, `landing`, `referrer`, `mbox`, `profile`, `user` and `crs` (customer attributes) from Adobe's [profile script reference](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/profile-parameters) and [variable glossary](https://experienceleague.adobe.com/en/docs/target/using/audiences/visitor-profiles/variables-profiles-parameters-methods). Visitor attributes, profile parameters and per-script locals persist across requests.
- `src/lint.ts` checks ES5 syntax, script length, loop counts, regexes, unsupported globals and cross-script dependencies. Instruction counts are estimates; length and loop warnings follow Adobe's recommendations.
- `scripts/` reusable scripts. Each has a header saying what it returns and what the page has to send.

| Script | Returns |
|---|---|
| `visitCount` | sessions seen, counting this one |
| `purchaseCount` | orders, ignoring consecutive repeats of the same `orderId` |
| `daysSinceLastPurchase` | whole days since the last order, unset until the first |
| `activitiesSeen` | every activity ID the visitor has been in, as `,id,id,` for contains rules |
| `daysSincePreviousVisit` | whole days between the previous session and this one, unset in the first session |
| `lifetimeOrderValue` | total order value, ignoring consecutive repeats of the same order |
| `favoriteCategory` | top category by Adobe's documented category affinity scoring, top five kept |
| `firstTouchCampaign` | first `utm_campaign` ever, set once |
| `lastTouchCampaign` | most recent `utm_campaign` |
| `lastCategoryViewed` | latest category the page sent |
| `regionBucket` | US Census region from `profile.geolocation` (Target's lowercase names, `united states`, `texas`), `intl`, or `unknown` |
| `deviceClass` | `phone`, `tablet` or `desktop` |
| `engagementSegment` | `new`, `active`, `returning` or `reactivated`, judged per session |
| `qaFlag` | the `adobeQA` token for the session the tester arrived in |
| `trafficBucket` | a random 0-99 kept for the visitor, for mutually exclusive activities |
| `loyaltyTier` | an allowlisted tier sent from signed-in pages, remembered elsewhere |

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
    .github/scripts/pack-smoke.sh   # pack, install into a temp project, run tps and import it

CI runs all of these on Node 22, 24 and 26.

## Notes

Local execution uses V8 with a wall-clock timeout, not Rhino's instruction counter. Run trusted scripts only; Node's `vm` is not a security sandbox.

MIT licence. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

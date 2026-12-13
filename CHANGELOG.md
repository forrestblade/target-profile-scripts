# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - not yet released

First release. Nothing was published before it, so everything is listed as added, including the fixes made before release.

### Added

- Runtime: runs a profile script the way Adobe Target does, with the documented objects `page`, `landing`, `referrer`, `mbox` (name and params), `profile` (including `profile.mobile.deviceVendor`), `user` (`get`, `getLocal`, `setLocal`, `header`, and fields such as `isNewSession`, `daysSinceLastVisit` and `categoryAffinity`) and `crs.get` for customer attributes.
- Runtime: visitor attributes, profile parameters and per-script locals persist across requests in prototype-free maps. A script's return value becomes `user.<name>`; returning nothing keeps the old value.
- Runtime: scripts run in a `vm` context with no Node or browser globals and a time limit. A script that throws keeps its old value and reports the error with its original name and message; a thrown value that cannot be read as text (no prototype, a throwing `toString`, a getter that never returns) becomes a plain error instead of crashing or hanging the runner.
- Runtime: every object a script can reach is made inside its own context, so no constructor chain (`mbox.constructor.constructor` and the like) leads to Node's `process`. Node's `vm` is still not a security boundary; run trusted scripts.
- Runtime: one time budget per script, `timeoutMs` (100 ms by default), for running the body and its promise jobs, reading the return value and describing what it threw or rejected with. The budget starts with the script's own code, so the runner's setup does not count. The timeout message names the whole budget.
- Runtime: a returned object or array is turned into JSON inside the script's context, with the `JSON.stringify` it started with and under its budget, and kept as plain data (a `Date` becomes its ISO string). A BigInt, symbol or function, a cycle, or a `toJSON`, getter or Proxy trap that throws or never returns is reported as `returned value cannot be stored: <reason>`, and the old `user.<name>` stays.
- Runtime: a promise a script leaves rejected with nothing to handle it is that script's error, `script "<name>" left a promise rejected that nothing handled: <reason>`, and the old `user.<name>` stays. One case still reaches the process: a promise the script froze behind a `constructor` getter that never returns (see `docs/runner-limits.md`).
- Runtime: error messages are one line, including V8's message for a circular structure and a script's own multi-line message.
- `simulate(scripts, requests)` and the `Journey` builder replay a visitor's requests, sessions and days. `isFirstSession` stays true for the whole first session. `profileLifetimeDays` drops the profile after an idle gap, as Target does after 14 days by default.
- Linter: checks each script against Target's limits. Errors: syntax beyond ES5, undefined variables, browser and Node globals, `x.constructor.constructor` (which is `Function`), and a leading `.*` in a regex. Warnings: over 1,300 characters, over 50 loop iterations (counted from literal bounds in either direction, negative and decimal bounds included, by stepping the counter as the engine does, including a counter declared before the loop; a loop whose body reassigns or redeclares its counter is open-ended; nested loops multiply and every loop in a script counts), open-ended loops, an instruction estimate over Adobe's 2,000, regexes, recursion, reading another script's result, `console` and no `return`. Info: no try/catch.
- Linter: `lintAll` adds the account-wide rules, 5,000 instructions across all scripts and 300 active scripts. `RULES` lists every rule with its severity and Adobe's reason; `LIMITS` holds the numbers.
- Command line: `tps lint <script.js>...` prints each script's size, instruction estimate and problems, plus an account line for several scripts, and exits 1 on errors.
- Command line: `tps run <script.js>... --requests <file>` replays a JSON array of requests and prints each script's result per request. `--json` prints only the final `user.*`, `--table` prints `user.*` after every request (both print script errors to stderr, one line each), `--lifetime <days>` sets the profile lifetime, `--timeout <ms>` the time budget. Exits 1 if a script threw.
- Command line: `tps --help` and `tps --version`. A missing script, a bad requests file or a request of the wrong shape, a bad `--lifetime` or `--timeout`, or an unknown option or command prints one line and exits 2.
- Sixteen profile scripts, each linted with no warnings and tested: `visitCount`, `daysSincePreviousVisit`, `engagementSegment`, `purchaseCount`, `daysSinceLastPurchase`, `lifetimeOrderValue` (rejects invalid and non-finite totals), `favoriteCategory` (Adobe's category affinity, checked against Adobe's worked example), `lastCategoryViewed` (reads `user.categoryId` first), `loyaltyTier`, `firstTouchCampaign`, `lastTouchCampaign`, `activitiesSeen`, `trafficBucket`, `deviceClass`, `regionBucket` (matches Target's lowercase country and state names) and `qaFlag`.
- Examples in the repository: `examples/requests.json` (two orders and a reload), `examples/journey.json` (one visitor over three sessions that exercises every script) and `examples/flawed.js` (a script that fails lint).
- README with install, quick start, a transcript for every command and option that the tests run and compare, the lint rules with Adobe's reasons, and a list of what lint does not catch, backed by tests.
- Package: ESM with typed `exports`, the `tps` binary and `./scripts/*` as an export path, for Node 22.12+, 24 or 26. It ships only `dist/`, `scripts/`, the README, the licence and `package.json`. `prepublishOnly` runs the typecheck, the tests and a clean build.
- CI on Node 22, 24 and 26: typecheck, tests with v8 coverage and thresholds (statements 97%, branches 94%, functions 92%, lines 99%), a coverage table on the job page, lint of the shipped scripts, a check of what `npm pack` would ship, and a smoke test that installs the packed tarball into an empty project and runs the quick start, `tps`, the ESM import and the types.

[Unreleased]: https://github.com/forrestblade/target-profile-scripts/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/forrestblade/target-profile-scripts/releases/tag/v0.1.0

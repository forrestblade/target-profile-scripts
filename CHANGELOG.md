# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

Nothing yet beyond 0.1.0.

## [0.1.0] - not yet released

First release. Nothing was published before it, so this lists what the package contains rather than changes.

### Runtime

- Runs a profile script the way Adobe Target does, with the documented objects: `page`, `landing`, `referrer`, `mbox` (name and params), `profile` (including `profile.mobile.deviceVendor`), `user` (`get`, `getLocal`, `setLocal`, `header`, and fields such as `isNewSession`, `daysSinceLastVisit` and `categoryAffinity`) and `crs.get` for customer attributes.
- Visitor attributes, profile parameters and per-script locals persist across requests; a script's return value becomes `user.<name>`, and returning nothing keeps the old value.
- Scripts run in a sandbox with no Node or browser globals and a time limit. A script that throws keeps its old value and reports the error with its original name and message.
- `simulate(scripts, requests)` and the `Journey` builder replay a visitor's requests, sessions and days. `profileLifetimeDays` drops the profile after an idle gap, as Target does after 14 days by default.

### Linter

- Checks each script against Target's limits. Errors: syntax beyond ES5, undefined variables, browser and Node globals, and a leading `.*` in a regex. Warnings: over 1,300 characters, over 50 loop iterations (nested loops multiply, every loop in a script counts), open-ended loops, an instruction estimate over Adobe's 2,000, regexes, recursion, reading another script's result, `console` and no `return`.
- `lintAll` adds the account-wide rules: 5,000 instructions across all scripts and 300 active scripts.
- `RULES` lists every rule with its severity and Adobe's reason.

### Command line

- `tps lint <script.js>...` prints each script's size, instruction estimate and problems, and an account line for several scripts. Exits 1 on errors.
- `tps run <script.js>... --requests <file>` replays a JSON array of requests and prints each script's result per request; `--json` prints only the final `user.*`, `--table` prints `user.*` after every request, `--lifetime <days>` sets the profile lifetime.
- `tps --help` and `tps --version`. A missing script, a bad requests file or an unknown option prints one line and exits 2.

### Scripts

Sixteen profile scripts, each linted and tested: `visitCount`, `daysSincePreviousVisit`, `purchaseCount`, `daysSinceLastPurchase`, `lifetimeOrderValue`, `loyaltyTier`, `firstTouchCampaign`, `lastTouchCampaign`, `lastCategoryViewed` (reads `user.categoryId` first), `favoriteCategory` (Adobe's category affinity, checked against Adobe's worked example), `activitiesSeen`, `trafficBucket`, `regionBucket` (matches Target's lowercase country and state names), `deviceClass`, `engagementSegment` and `qaFlag`. `examples/journey.json` is one visitor over three sessions that exercises all of them.

### Package

- ESM with typed `exports`, the `tps` binary and `./scripts/*` as an export path. Node 22.12+, 24 or 26.
- Ships only `dist/`, `scripts/`, the README, the licence and `package.json`. `prepublishOnly` runs the typecheck, the tests and a clean build.
- CI on Node 22, 24 and 26: typecheck, tests with v8 coverage and thresholds (statements 97%, branches 94%, functions 92%, lines 99%), a coverage table on the job page, lint of the shipped scripts, a check of what `npm pack` would ship, and a smoke test that installs the packed tarball into an empty project and runs `tps`, the ESM import and the types.

[Unreleased]: https://github.com/forrestblade/target-profile-scripts/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/forrestblade/target-profile-scripts/releases/tag/v0.1.0

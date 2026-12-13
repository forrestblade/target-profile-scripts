# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Scripts `daysSincePreviousVisit`, `favoriteCategory` (Adobe's category affinity scoring, tested against Adobe's worked example), `activitiesSeen` and `trafficBucket`.
- Lint rule `undefined-variable` (error), and `loop-iterations` now totals every loop in a script, multiplying nested ones.
- `lintAll` with the account-wide rules `total-instructions` (5,000) and `max-active-scripts` (300); `tps lint` prints the combined estimate.
- `RULES`, every lint rule with its severity and Adobe's reason, and a firing and a quiet test for each.
- `profileLifetimeDays` for `simulate` and `Journey`, and `tps run --lifetime <days>`, to drop the profile after an idle gap as Target does.
- `crs.get` for customer attributes and `profile.mobile.deviceVendor` in the runtime.
- `tps run --table` prints `user.*` after every request, one column per script.
- `tps --version`.
- `examples/journey.json`: one visitor over three sessions that exercises every shipped script.
- Package metadata for npm: typed `exports`, `types`, keywords, `prepublishOnly` running typecheck, tests and build, and `./scripts/*` as an export path.
- Coverage with `@vitest/coverage-v8` and thresholds (`npm run coverage`).
- CI on Node 22, 24 and 26, a coverage summary on the job page, and a smoke test that packs the package, installs the tarball into an empty project and runs `tps`, the ESM import and the types.

### Changed

- The instruction estimate counts a loop body once per iteration.
- `lastCategoryViewed` reads `user.categoryId` first and uses the first value of a comma list.

### Fixed

- `regionBucket` returned `intl` for every US visitor in real Target: Adobe's geo values are lowercase names (`united states`), not codes. It now matches country and state names, and territories count as other countries.
- The linter reads loop bounds when the counter is declared before the loop (`for (i = 0; ...)`).
- `tps --help` exits 0 instead of 2.
- A missing script, a missing or invalid requests file, or an unknown option prints one line and exits 2 instead of a stack trace.
- `npm run build` clears `dist/` first, so a renamed source file cannot leave a stale module in the package.

## [0.1.0]

First version, not published.

- Runtime mirroring Adobe Target's profile-script objects: `page`, `landing`, `referrer`, `mbox`, `profile`, `user`, with visitor attributes, profile parameters and per-script locals persisting across requests.
- Linter for Target's limits: ES5 syntax, script length, loop counts, regexes, unsupported globals and cross-script dependencies.
- `simulate`, `Journey` and the `tps lint` and `tps run` commands.
- Twelve profile scripts: `visitCount`, `purchaseCount`, `daysSinceLastPurchase`, `lifetimeOrderValue`, `firstTouchCampaign`, `lastTouchCampaign`, `lastCategoryViewed`, `regionBucket`, `deviceClass`, `engagementSegment`, `qaFlag`, `loyaltyTier`.

# Releasing

How to publish `target-profile-scripts` to npm and tag the release on GitHub. Written for 0.1.0, the first release; later releases follow the same steps from step 2 with their own version number.

## Decision first: the `tps` command name

The command is `tps`. An unrelated npm package is also called `tps` (version 1.0.0 from 2017, "Another front-end engineering tool", with its own `tps` bin; 59 downloads in the month to 2026-12-12). `target-profile-scripts` itself is free on the registry (404 on 2026-12-13). Two options:

**Option 1: keep `tps`.** Nothing to change; the package is ready as it is.

- Inside a project that has the package installed, `npx tps` runs this package's command. That is what the README's quick start uses, and CI checks it.
- Outside a project, `npx tps` downloads and runs the other package. Users have to type `npx --package target-profile-scripts tps`; the README says so.
- Anyone who installs both packages globally gets two packages fighting over one `tps` bin (how npm settles it was not tested).
- Cheap extra, if wanted: add a second bin entry named after the package, `"target-profile-scripts": "./dist/cli.js"`. npm runs the bin that matches the package name, so `npx target-profile-scripts lint ...` then works anywhere. Cost: one line in `package.json`, one sentence in the README, one line in `pack-smoke.sh`. The global clash on `tps` stays.

**Option 2: give the command a name nobody else has, before the first publish.** For example `target-ps` or `tpscripts` (both 404 on the npm registry on 2026-12-13, so no package claims them; a bin name is not reserved by the registry, so that can change).

- Cost now: change `bin` in `package.json`, the usage text in `src/command.ts`, every `$ tps` line in the README (`test/readme.test.ts` checks the binary name, so it also changes), `test/cli.test.ts` and `test/command.test.ts` where they match usage text, `.github/scripts/pack-smoke.sh` and the CHANGELOG. One commit, about an hour with the checks.
- Cost later: none. After 0.1.0 is out, a rename is a breaking change for anyone with `tps` in their scripts, so this is the cheapest moment.
- Loses the short three-letter name.

## Steps

Run from `~/code/target-profile-scripts`. Needs an npm account with two-factor auth, and `gh` signed in to GitHub (only for step 8).

### 1. Bring the work onto main

The agent branches are a straight line on top of `main`, each one starting where an earlier one ends, so `main` fast-forwards to the top one: the branch that contains all the others. Merge that one; merging any branch below it leaves out the commits above it. Find it rather than trusting a name written here, because new agent work moves it:

    top=$(git for-each-ref --format='%(refname:short)' refs/heads/agent/ | while read -r b; do
      git for-each-ref --format='%(refname:short)' refs/heads/agent/ | while read -r o; do
        git merge-base --is-ancestor "$o" "$b" || echo missing
      done | grep -q missing || echo "$b"
    done | head -n 1)
    echo "top: ${top:-none}"

It prints the branch that holds every agent branch (`agent/flaky-hunt` on 2026-12-13). `top: none` means one branch forked off the line; sort it out before going on. Works in zsh and bash. Then:

    git switch main
    git pull --ff-only
    git merge --ff-only "$top"

### 2. Date the release

In `CHANGELOG.md`, change `## [0.1.0] - not yet released` to today's date:

    sed -i '' "s/^## \[0.1.0\] - not yet released$/## [0.1.0] - $(date +%Y-%m-%d)/" CHANGELOG.md
    git commit -am "docs(changelog): date 0.1.0"

For a later release: move the lines under `## [Unreleased]` into a new `## [x.y.z] - date` section, add its compare link at the bottom, run `npm version x.y.z --no-git-tag-version`, and update the `tps --version` transcript in the README (its test fails until you do).

### 3. Run every check locally

    npm ci
    npm run typecheck
    npm run coverage
    npm run build
    node dist/cli.js lint scripts/*.js
    node .github/scripts/pack-check.mjs
    .github/scripts/pack-smoke.sh
    npm pack --dry-run

`pack-check.mjs` prints `target-profile-scripts@0.1.0: 41 files, 16 scripts, ...` and fails on anything outside `dist/`, `scripts/`, README, LICENSE and package.json. The last command lists those files; no `test/`, `examples/`, `src/`, `docs/`, `coverage/` or dotfiles should appear.

Scripts run with a 100 ms wall-clock limit by default, which a heavily loaded machine (load average around 20) can spend before a script finishes. Tests about what a script does give it 5 s instead (`roomy` in `test/helpers.ts`, and `--timeout` for the command line); only the tests about timing use short budgets. If a test fails only under load, rerun `npm test` before suspecting the code.

### 4. Push main and wait for CI

    git push origin main
    gh run watch --exit-status $(gh run list --branch main --limit 1 --json databaseId --jq '.[0].databaseId')

All three Node jobs (22, 24, 26) must be green. This is the first run of the updated workflow (actions v7, coverage, pack check and smoke test) on GitHub's runners.

### 5. Tag

`tag.gpgSign` is on, so this tag is signed with the SSH key:

    git tag -a v0.1.0 -m "v0.1.0"
    git push origin v0.1.0

The CHANGELOG's links point at this tag and start working now.

### 6. Publish to npm

    npm login                 # once, in the browser
    npm publish --dry-run     # last look at the file list and the name
    npm publish

`prepublishOnly` runs the typecheck, the tests and a clean build before upload. The package is unscoped, so it is public without `--access public`. Provenance (`--provenance`) only works from CI, so it is not used here.

### 7. Check what went out

    npm view target-profile-scripts version dist.fileCount
    cd "$(mktemp -d)" && npx --yes --package target-profile-scripts tps --version

Expect `0.1.0` and 41 files from the first command, `0.1.0` from the second.

### 8. GitHub release (optional)

    awk '/^## \[0.1.0\]/{f=1;next} /^## \[|^\[/{f=0} f' CHANGELOG.md > /tmp/notes.md
    gh release create v0.1.0 --title "v0.1.0" --notes-file /tmp/notes.md

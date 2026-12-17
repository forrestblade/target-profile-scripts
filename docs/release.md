# Releasing

How to publish `target-profile-scripts` to npm and tag the release on GitHub. Written for 0.1.0, the first release; later releases follow the same steps from step 2 with their own version number.

## The command name

The command is `target-ps`, with `target-profile-scripts` as a second name for the same file (`bin` in `package.json`). `tps` was the first choice, but an unrelated npm package of that name (version 1.0.0 from 2017, "Another front-end engineering tool") has its own `tps` bin, so a global install of both would clash and `npx tps` outside a project would run the other package. `target-ps` and `target-profile-scripts` were both free on the registry (404 on 2026-12-16); a bin name is not reserved by the registry, so that can change. npx runs the bin named after the package, so `npx target-profile-scripts ...` works outside a project. Renaming the command after 0.1.0 would break anyone who calls it, so do not.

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

For a later release: move the lines under `## [Unreleased]` into a new `## [x.y.z] - date` section, add its compare link at the bottom, run `npm version x.y.z --no-git-tag-version`, and update the `target-ps --version` transcript in the README (its test fails until you do).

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
    cd "$(mktemp -d)" && npx --yes target-profile-scripts --version

Expect `0.1.0` and 41 files from the first command, `0.1.0` from the second.

### 8. GitHub release (optional)

    awk '/^## \[0.1.0\]/{f=1;next} /^## \[|^\[/{f=0} f' CHANGELOG.md > /tmp/notes.md
    gh release create v0.1.0 --title "v0.1.0" --notes-file /tmp/notes.md

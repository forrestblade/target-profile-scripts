# Releasing

How `target-profile-scripts` gets from agent branches to `main`, npm and a GitHub tag. Written for 0.1.0, the first release; later releases follow the same steps with their own version number.

## The command name

The command is `target-ps`, with `target-profile-scripts` as a second name for the same file (`bin` in `package.json`). `tps` was the first choice, but an unrelated npm package of that name (version 1.0.0 from 2017, "Another front-end engineering tool") has its own `tps` bin, so a global install of both would clash and `npx tps` outside a project would run the other package. `target-ps` and `target-profile-scripts` were both free on the registry (404 on 2026-12-16); a bin name is not reserved by the registry, so that can change. npx runs the bin named after the package, so `npx target-profile-scripts ...` works outside a project. Renaming the command after 0.1.0 would break anyone who calls it, so do not.

## Steps

Steps 1 to 4 go through a pull request on GitHub; nothing is pushed to `main` directly. Steps 5 to 8 (tag, npm, GitHub release) are Forrest's alone: agents never tag, publish or make a release. Run them from `~/code/target-profile-scripts`. They need an npm account with two-factor auth and `gh` signed in to GitHub.

### 1. Open the pull request

Agent work lives on local `agent/<topic>` branches in a straight line, each one starting where an earlier one ends. The pull request goes out from the top one, the branch that contains all the others; a pull request from any branch below it leaves out the commits above it. Find it rather than trusting a name written here, because new agent work moves it:

    refs() { git for-each-ref --format='%(refname:short)' refs/heads/agent/ | grep -vx agent/tps-flakes; }
    top=$(refs | while read -r b; do
      refs | while read -r o; do
        git merge-base --is-ancestor "$o" "$b" || echo missing
      done | grep -q missing || echo "$b"
    done | head -n 1)
    echo "top: ${top:-none}"

`agent/tps-flakes` is left out on purpose: it is a side branch whose changes were ported onto the line under the same subjects (`git cherry` still lists three of them, because the port changed them), so counting it would always print `top: none`. `top: none` means another branch forked off the line; sort it out before going on. Works in zsh and bash. Push that branch under its own name and open a pull request into `main`, or move an open one there:

    git push origin "$top:refs/heads/$top"
    gh pr create --repo forrestblade/target-profile-scripts --base main --head "$top" --title "..." --body-file notes.md

Before the push, read the whole diff against `main`, and the commits it adds (`git log -p main..$top`, since their history goes public too), for secrets, tokens, private or customer data and paths under `/Users`.

### 2. Date the release

0.1.0 is the tree of pull request #1, merged as `70d3ae9`, where `CHANGELOG.md` still says `## [0.1.0] - not yet released`. Forrest tags that commit when he chooses (step 5); what came after it is listed under `## [Unreleased]`. The date goes in afterwards, by a pull request of its own that changes only that line to the day of the tag:

    sed -i '' "s/^## \[0.1.0\] - not yet released$/## [0.1.0] - <date of the tag>/" CHANGELOG.md
    git commit -am "docs(changelog): date 0.1.0"

The changelog is not in the npm package, so the undated line in the tagged tree changes nothing users install.

For a later release, the last commit on the release branch: move the lines under `## [Unreleased]` into a new `## [x.y.z] - date` section, add its compare link at the bottom, run `npm version x.y.z --no-git-tag-version`, and update the `target-ps --version` transcript in the README (its test fails until you do).

### 3. Checks

On the pull request, GitHub runs CI on Node 22, 24 and 26 (typecheck, lint of `scripts/`, coverage, build, pack check and pack smoke test); all three jobs must be green. Locally, the same checks:

    npm ci
    npm run typecheck
    npm run coverage
    npm run build
    node dist/cli.js lint scripts/*.js
    node .github/scripts/pack-check.mjs
    .github/scripts/pack-smoke.sh
    npm pack --dry-run

`pack-check.mjs` prints `target-profile-scripts@0.1.0: <n> files, 16 scripts, ...` (43 files on 2026-12-17: 41 before the child-process runner added `dist/hardstop.js` and its `.d.ts`) and fails on anything outside `dist/`, `scripts/`, README, LICENSE and package.json. The last command lists those files; no `test/`, `examples/`, `src/`, `docs/`, `coverage/` or dotfiles should appear.

Scripts run with a 100 ms wall-clock limit by default, which a heavily loaded machine (load average around 20) can spend before a script finishes. Tests about what a script does give it 5 s instead (`roomy` in `test/helpers.ts`, and `--timeout` for the command line); only the tests about timing use short budgets. If a test fails only under load, rerun `npm test` before suspecting the code.

### 4. Review, audit, merge

The pull request is merged only after two passes, each by someone who did not write the code: first a review, then a separate audit. Each one is a comment on the pull request that names its current head commit and says pass. A new commit on the branch voids both, so date the release (step 2) before asking for them. The audit merges, only when both verdicts name the head commit and the checks are green, and never with `--admin`:

    gh pr view <n> --repo forrestblade/target-profile-scripts --json headRefOid,statusCheckRollup
    gh pr merge <n> --repo forrestblade/target-profile-scripts --merge

`--merge` keeps the reviewed commits with their hashes and signatures; a rebase or squash merge would put commits nobody reviewed on `main`. The push to `main` starts CI once more; wait for it:

    gh run watch --exit-status $(gh run list --repo forrestblade/target-profile-scripts --branch main --limit 1 --json databaseId --jq '.[0].databaseId')

Then bring the local `main` up to date without switching branches, since other agents may be working in the same checkout: `git fetch origin main:main`. It refuses if `main` is checked out in some worktree or has commits `origin/main` does not; leave that to Forrest.

### 5. Tag (Forrest)

On the merge commit of the release's pull request on `main`, named, never `HEAD`: for 0.1.0 that is `70d3ae9`. `tag.gpgSign` is on, so this tag is signed with the SSH key:

    git tag -a v0.1.0 -m "v0.1.0" 70d3ae9
    git push origin v0.1.0

The CHANGELOG's links point at this tag and start working now.

### 6. Publish to npm (Forrest)

`npm publish` packs the working tree, so publish from a checkout of the tag, not from a branch that has moved on since:

    git worktree add --detach /tmp/tps-v0.1.0 v0.1.0 && cd /tmp/tps-v0.1.0 && npm ci
    npm login                 # once, in the browser
    npm publish --dry-run     # last look at the file list and the name
    npm publish

`prepublishOnly` runs the typecheck, the tests and a clean build before upload. The package is unscoped, so it is public without `--access public`. Provenance (`--provenance`) only works from CI, so it is not used here.

### 7. Check what went out (Forrest)

    npm view target-profile-scripts version dist.fileCount
    cd "$(mktemp -d)" && npx --yes target-profile-scripts --version

Expect `0.1.0` and the file count `pack-check.mjs` prints on the tagged tree from the first command (41 for 0.1.0 on `70d3ae9`), `0.1.0` from the second. Then `git -C ~/code/target-profile-scripts worktree remove /tmp/tps-v0.1.0`.

### 8. GitHub release (Forrest, optional)

    awk '/^## \[0.1.0\]/{f=1;next} /^## \[|^\[/{f=0} f' CHANGELOG.md > /tmp/notes.md
    gh release create v0.1.0 --title "v0.1.0" --notes-file /tmp/notes.md

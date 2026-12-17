#!/usr/bin/env bash
# Packs the package, installs the tarball into an empty project and checks that
# the target-ps binary, the ESM entry point, the types and the shipped scripts work.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
outside=$(mktemp -d)
trap 'rm -rf "$work" "$outside"' EXIT

cd "$root"
tarball=$(npm pack --silent --pack-destination "$work")

cd "$work"
npm init -y >/dev/null
npm install --no-audit --no-fund "./$tarball" >/dev/null

npx --no-install target-ps --version
npx --no-install target-ps lint node_modules/target-profile-scripts/scripts/*.js

# The README's quick start, line for line, with its documented output.
expect() { if [ "$1" != "$2" ]; then printf 'expected:\n%s\ngot:\n%s\n' "$2" "$1" >&2; exit 1; fi; }
out=$(npx target-ps lint node_modules/target-profile-scripts/scripts/visitCount.js)
expect "$out" "ok   visitCount  413 chars, ~344 instructions, 0 errors, 0 warnings"
echo '[{"mbox":{"name":"home"}},{"mbox":{"name":"home"},"user":{"isNewSession":true}}]' > visits.json
out=$(npx target-ps run node_modules/target-profile-scripts/scripts/visitCount.js --requests visits.json --json)
expect "$out" '{
  "visitCount": 2
}'
echo "quick start ok"

# Both bins run the same command.
version=$(node -p 'require("./node_modules/target-profile-scripts/package.json").version')
expect "$(npx --no-install target-profile-scripts --version)" "$version"

# Outside a project, npx runs the bin named after the package; the spec is the npm name,
# here the tarball, run from a folder with no node_modules. --package with a bin name too.
expect "$(cd "$outside" && npx --yes "file:$work/$tarball" --version)" "$version"
expect "$(cd "$outside" && npx --yes --package "$work/$tarball" target-ps --version)" "$version"
echo "npx outside a project ok"

node --input-type=module -e '
import { createRequire } from "node:module";
import { Journey, loadScript } from "target-profile-scripts";
const require = createRequire(import.meta.url);
const visitCount = loadScript(require.resolve("target-profile-scripts/scripts/visitCount.js"));
const sim = new Journey().hit("home").session().hit("home").run([visitCount]);
if (sim.state.attributes.visitCount !== 2) throw new Error("expected visitCount 2, got " + sim.state.attributes.visitCount);
console.log("import ok");
'

# The README's library example as written, run in this project, with its two results checked.
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const block = /```js\n([\s\S]*?)```/.exec(readFileSync(process.argv[1], "utf8"))[1];
writeFileSync("readme-example.mjs", block +
  "\nif (sim.state.attributes.purchaseCount !== 2 || lint(purchaseCount.source).ok !== true) throw new Error(\"README example: wrong result\");\n");
' "$root/README.md"
node readme-example.mjs
echo "readme example ok"

cat > check.ts <<'TS'
import { Journey, lint, type ProfileScript } from "target-profile-scripts";
const script: ProfileScript = { name: "x", source: "return 1;" };
const ok: boolean = lint(script.source).ok;
const value: unknown = new Journey().hit("home").run([script]).state.attributes.x;
console.log(ok, value);
TS
"$root/node_modules/.bin/tsc" --noEmit --strict --skipLibCheck --module nodenext --moduleResolution nodenext check.ts
echo "types ok"

#!/usr/bin/env bash
# Packs the package, installs the tarball into an empty project and checks that
# the tps binary, the ESM entry point, the types and the shipped scripts work.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$root"
tarball=$(npm pack --silent --pack-destination "$work")

cd "$work"
npm init -y >/dev/null
npm install --no-audit --no-fund "./$tarball" >/dev/null

npx --no-install tps --version
npx --no-install tps lint node_modules/target-profile-scripts/scripts/*.js

node --input-type=module -e '
import { createRequire } from "node:module";
import { Journey, loadScript } from "target-profile-scripts";
const require = createRequire(import.meta.url);
const visitCount = loadScript(require.resolve("target-profile-scripts/scripts/visitCount.js"));
const sim = new Journey().hit("home").session().hit("home").run([visitCount]);
if (sim.state.attributes.visitCount !== 2) throw new Error("expected visitCount 2, got " + sim.state.attributes.visitCount);
console.log("import ok");
'

cat > check.ts <<'TS'
import { Journey, lint, type ProfileScript } from "target-profile-scripts";
const script: ProfileScript = { name: "x", source: "return 1;" };
const ok: boolean = lint(script.source).ok;
const value: unknown = new Journey().hit("home").run([script]).state.attributes.x;
console.log(ok, value);
TS
"$root/node_modules/.bin/tsc" --noEmit --strict --skipLibCheck --module nodenext --moduleResolution nodenext check.ts
echo "types ok"

// Lists what `npm pack` would ship and fails if anything other than dist/,
// scripts/, the README, the licence and package.json is in it, or if the
// entry points are missing. Run after `npm run build`.
import { execFileSync } from "node:child_process";

const allowed = [/^package\.json$/, /^README\.md$/, /^LICENSE$/, /^dist\/[\w.-]+\.(js|d\.ts)$/, /^scripts\/[\w-]+\.js$/];
const required = ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "dist/cli.js"];

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const [pack] = JSON.parse(execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }));
const files = pack.files.map((f) => f.path).sort();

const unexpected = files.filter((f) => !allowed.some((re) => re.test(f)));
const missing = required.filter((f) => !files.includes(f));
const scripts = files.filter((f) => f.startsWith("scripts/")).length;

console.log(`${pack.name}@${pack.version}: ${files.length} files, ${scripts} scripts, ${pack.size} bytes packed, ${pack.unpackedSize} unpacked`);
for (const f of unexpected) console.error(`unexpected file in package: ${f}`);
for (const f of missing) console.error(`missing from package: ${f}`);
if (scripts === 0) console.error("no scripts/*.js in package");
if (unexpected.length || missing.length || scripts === 0) process.exit(1);

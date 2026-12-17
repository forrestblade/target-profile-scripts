// Runs each script given as JSON in argv[2] and prints what happened, for tests that must
// survive a runner that hangs: the test spawns this with a time limit. Before each run it
// writes the case's index to stderr, so a hang names the case.
import { runScript } from "../../src/run.js";
import { createVisitorState } from "../../src/user.js";

const cases = JSON.parse(process.argv[2]) as { source: string; timeoutMs: number }[];
let leaked = 0;
process.on("unhandledRejection", () => (leaked += 1));
const out: { error?: string; stored: unknown; ms: number; leaked: number }[] = [];
for (const [i, c] of cases.entries()) {
  process.stderr.write(`case ${i}\n`);
  const state = createVisitorState();
  const before = leaked;
  const started = performance.now();
  const r = runScript({ name: "s", source: c.source }, {}, state, { timeoutMs: c.timeoutMs });
  const ms = performance.now() - started;
  await new Promise((resolve) => setTimeout(resolve, 5));
  out.push({ error: r.error?.message, stored: state.attributes.s, ms, leaked: leaked - before });
}
process.stdout.write(JSON.stringify(out));

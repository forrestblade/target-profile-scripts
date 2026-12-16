#!/usr/bin/env node
import { main } from "./command.js";

// runScript reports a promise a script leaves rejected as that script's error. The
// one it cannot handle (a frozen promise behind a constructor getter that never
// returns or throws) would make Node print a stack and crash after the results. Report it
// once instead, without reading the rejected value, which is script code.
let rejected = false;
process.on("unhandledRejection", () => {
  if (!rejected) console.error("tps: a script left a rejected promise that nothing handled");
  rejected = true;
  process.exitCode = 1;
});

process.exitCode = main(process.argv.slice(2));

#!/usr/bin/env node
import { main } from "./command.js";

// A script can leave a promise rejected; Node would print it and crash after the
// results. Report it once instead, without reading the rejected value, which is
// script code (a getter on it could throw or never return).
let rejected = false;
process.on("unhandledRejection", () => {
  if (!rejected) console.error("tps: a script left a rejected promise that nothing handled");
  rejected = true;
  process.exitCode = 1;
});

process.exitCode = main(process.argv.slice(2));

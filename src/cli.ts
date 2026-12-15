#!/usr/bin/env node
import { exitCli } from "./cli/exit.js";
import { runMain } from "./cli/main.js";

const code = await runMain(process.argv.slice(2));
await exitCli(code);

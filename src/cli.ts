#!/usr/bin/env node
import { runMain } from "./cli/main.js";

const code = await runMain(process.argv.slice(2));
process.exitCode = code;

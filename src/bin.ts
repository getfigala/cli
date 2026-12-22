#!/usr/bin/env node
// The executable: runs the command and sets the exit code (stdout is flushed before the process ends).
import { main } from "./main.ts";

process.exitCode = await main(process.argv.slice(2));

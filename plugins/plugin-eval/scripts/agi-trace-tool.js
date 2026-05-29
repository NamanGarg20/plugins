#!/usr/bin/env node

import { runAgiTraceTool } from "../src/core/agi-trace-tool.js";

runAgiTraceTool(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { reconcilePostgresForgottenSources } from "../src/index.mjs";

let args;
try {
  args = parseArgs({ options: { config: { type: "string" }, "dry-run": { type: "boolean" } } }).values;
  if (!args.config) process.exitCode = 2;
} catch {
  process.exitCode = 2;
}

if (!process.exitCode) {
  try {
    const { source, fingerprintKeys, close } = await import(pathToFileURL(resolve(args.config)).href);
    let counts;
    try {
      counts = await reconcilePostgresForgottenSources(source, { dryRun: args["dry-run"], fingerprintKeys });
    } finally {
      await close?.();
    }
    console.log(JSON.stringify(counts));
  } catch {
    // Connection and configuration errors can contain sensitive values.
    process.exitCode = 1;
  }
}

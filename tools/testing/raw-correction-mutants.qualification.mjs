// Run one source mutant in a fresh process. The ordinary fixtures run unchanged.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const [, , adapter, mutation] = process.argv;
assert.ok(["postgres", "memory", "sqlite"].includes(adapter));
const pg = adapter === "postgres";
const src = "adapter-" + adapter + "/src/";
const versions = src + (pg ? "raw-purge.mjs" : "raw.mjs");
const steps = pg ? "row.steps" : "steps";
const guard = "core/src/raw-corrections/storage.mjs";
const write = src + "raw-corrections.mjs";
const changes = {
  original: [versions, "yield row;", "yield row; return;"],
  intermediate: [versions, "let k = 1; k <= " + steps + ".length", "let k = " + steps + ".length; k > 0 && k <= " + steps + ".length"],
  // Leave purge intact, so it can repair the missing denial after writeFact returns.
  delayed: pg
    ? [src + "suppression-store.mjs", "await denyWithheldRawText(", "if (false) await denyWithheldRawText("]
    : [src + "privacy.mjs", "await denyForgottenTextSources?.(", "if (false) await denyForgottenTextSources?.("],
  removed: pg
    ? [write, "if (await denyForgottenSources(", "if (false && await denyForgottenSources("]
    : [write, "await denyCorrectionSources(", "if (false) await denyCorrectionSources("],
  prefix: [guard, "if (verdict) await check(text);", "if (verdict && version === steps.length) await check(text);"],
  substring: [guard, "verdict?.({ ...address, occurredAtMs, content })",
    "verdict?.({ ...address, occurredAtMs, content: step.after })"],
  second: [guard, "if (hit) denied.push(address)", "if (hit && index !== 1) denied.push(address)"],
  scope: [guard, "denied.push(address)", 'denied.push({ ...address, sessionId: "other" })'],
  outside: pg
    ? [write, "await dropSourceQuantities(query, target, sources);",
      'await dropSourceQuantities(query, target, sources); await query("COMMIT");']
    : [src + "unit-of-work.mjs", "if (tx) issued.delete(tx);",
      "if (tx && issued.get(tx)?.state.rawCorrections.rows.size) current.committed = issued.get(tx).state; if (tx) issued.delete(tx);"],
  enabled: [src + "adapter.mjs", "capabilities: flags,",
    "capabilities: { ...flags, rawCorrections: true }, rawCorrections: { write() {} },"],
  silent: ["core/src/capabilities.mjs", "if (caps[name] !== true)", 'if (name !== "rawCorrections" && caps[name] !== true)'],
};
const [file, before, after] = changes[mutation];
const url = new URL("../../packages/" + file, import.meta.url);
let applied = false;
registerHooks({ load(specifier, context, next) {
  const result = next(specifier, context);
  if (specifier !== url.href) return result;
  const code = result.source.toString();
  assert.equal(code.split(before).length, 2, mutation + " needs one target");
  applied = true;
  return { ...result, source: code.replace(before, after) };
} });
await import("../../packages/adapter-" + adapter + "/test/raw-correction-denial" + (pg ? "-postgres" : "") + ".test.mjs");
assert.ok(applied);

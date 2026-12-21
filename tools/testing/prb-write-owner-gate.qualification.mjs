import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const capture = new URL("../../packages/core/src/service/capture.mjs", import.meta.url).href;
const documents = new URL("./capture-documents.mjs", capture).href;
const suite = new URL("../../packages/adapter-memory/test/capture-owner-model-gate.test.mjs", import.meta.url);
const variants = {
  baseline: [],
  M1: [
    [documents, "async function refreshDetection(tx) {\n        const state = await readPause(tx);",
      "async function refreshDetection(tx) {\n        const state = await storage.pause.get(tx, owner);"],
    [capture, 'if (!paused.has(dispatchTx)) throw new CoreError("internal_error");', ""],
  ],
  M2: [[capture, "if (state.ownerMarked === true) ownerMarked = true;", ""]],
  M3: [[capture, "if (ownerMarked && forDocuments.length)", "if (false)"]],
  M4: [[capture, "const denied = await capture.deniedModelPositions(",
    "const denied = !ownerMarked ? [] : await capture.deniedModelPositions("]],
  M5: [[capture, 'if (!paused.has(dispatchTx)) throw new CoreError("internal_error");', ""]],
  M6: [[documents, "||\n              await withholds([card.body, ...sentenceTexts(card), ...detectCardExcerpts(card)])", ""]],
};

const variant = process.argv[2];
if (variant) {
  const pending = new Map(variants[variant].map(([url, from, to]) => [url, { from, to }]));
  const edits = new Map(pending);
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    const edit = edits.get(url.replace(/\?missing-pause$/, ""));
    if (!edit) return loaded;
    const source = loaded.source.toString();
    assert.equal(source.split(edit.from).length, 2, variant + " requires exactly one matching anchor");
    pending.delete(url);
    return { ...loaded, source: source.replace(edit.from, edit.to) };
  } });
  await import(suite);
  after(() => hook.deregister());
  assert.equal(pending.size, 0);
  console.log("Loaded " + variant);
} else {
  // Give each hook a fresh module cache. All replacements happen inside the test process.
  for (const name of Object.keys(variants)) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name],
      { encoding: "utf8" });
    const report = stdout + stderr;
    console.log(name, "exit", status);
    assert.ok(report.includes("Loaded " + name), report);
    assert.equal(status, name === "baseline" ? 0 : 1, report);
    if (name === "M5") assert.match(report, /(?:not ok \d+ - |✖ )a dispatch transaction missing the pause read fails closed/, report);
    if (name === "M6") assert.match(report, /(?:not ok \d+ - |✖ )an exact forget after listing withdraws a still visible earlier card/, report);
    assert.match(report, name === "baseline" ? /(?:pass|passed) [1-9]/ : /(?:not ok \d+ - |✖ ).+/, report);
  }
}

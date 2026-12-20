// Checks the packaged local CLI argument boundary, MCP save and correction
// calls, hook input to wire identity, and the receipt rows produced by the
// setup cutover planner. Hosted engine modules must not add correction calls.
// This does not run an installer, a provider, or the cloud repository. Check
// the cloud's own callers manually before every engine repin. Low-level
// adapter ports intentionally accept arbitrary addresses for compatibility.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { parse } from "../../../tools/testing/vendor/acorn/acorn.mjs";
import { callTool } from "../../../packaging/core-local/wire-tools.mjs";
import { hookSelection } from "../../../packaging/core-local/capture-input.mjs";
import { loadIdentity } from "../../../packaging/core-local/capture-state.mjs";
import { planMigration } from "../src/migrate/plan.mjs";

const root = new URL("../../../", import.meta.url);
const sessionId = "mcp-save:manual", client = "codex";
const scope = { owner: "local", namespace: null };
const sha = value => createHash("sha256").update(value).digest("hex");
function check(address) {
  assert.notEqual(explicitSaveAlias(address), "mcp", "reserved address accepted for " + address.client);
}
for (const cmd of [[], ["import"], ["capture"], ["raw", "import"], ["raw", "capture"]]) {
  test("local CLI rejects a reserved session with " + (cmd.join(" ") || "stdio"), () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("packaging/core-local/cli.mjs", root)),
      ...cmd, "--session", sessionId, "--client", client], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
  });
}
for (const name of ["remember_memory", "correct_memory"]) {
  test(name + " assigns local provenance", async () => {
    let captured;
    const invoke = async (...args) => { captured = args.at(-1).receipt; return { status: "paused" }; };
    await callTool({ save: invoke, correct: invoke }, scope, {}, name,
      { client, sessionId, memoryId: "note", expectedRevision: 1, content: "A note." });
    assert.ok(captured);
    check(captured);
  });
}
for (const client of ["codex", "claude-code"]) {
  test(client + " hook writes a derived wire ID", async t => {
    const stateRoot = mkdtempSync(join(tmpdir(), "wire-"));
    t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
    const identityKeyPath = join(stateRoot, "fixture");
    writeFileSync(identityKeyPath, "a".repeat(64), { mode: 0o600 });
    const input = hookSelection({ hook_event_name: "Stop", session_id: sessionId,
      transcript_path: join(stateRoot, "synthetic") }, "Stop", client);
    const identity = await loadIdentity({ stateRoot, identityKeyPath, authority: { ...scope, client } }, input, { check() {} });
    check({ client, sessionId: identity.wireSessionId });
  });
}
test("cutover receipt writer excludes reserved non-MCP addresses", () => {
  const time = "2026-01-01T00:00:00.000Z";
  const content = "A garden note.";
  const plan = planMigration({
    memories: [{ owner_id: scope.owner, scope: "personal", project_id: "", id: "note", revision: 1n,
      created_at: time, updated_at: time, content, kind: "fact", origin: "explicit", confidence: 1,
      fingerprint: sha(content.toLowerCase()), deleted: 0n }],
    receipts: [{ id: "receipt", memory_id: "note", client, session_id: sessionId, event_id: "turn",
      role: "user", excerpt: content, created_at: time, receipt_key: sha(content) }],
    archive: { spans: new Map() }, placement: { topics: [], conflicts: [], completed: [] },
    denials: [], namespaceEpochs: [], history: [], episodeControls: [], consent: [], rawControls: [],
    hiddenReceiptIds: [], admissions: [], registered: [], rawPrivacy: null, forgottenReceiptAddresses: [],
  });
  for (const row of plan.receiptRows) check(JSON.parse(row.at(-1)));
});

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (/held|sealed|untouched|withheld|a89|credential|^\.env/i.test(entry.name)) continue;
    const url = new URL(entry.name, dir);
    if (entry.isDirectory()) scan(new URL(url.href + "/"));
    if (!entry.name.endsWith(".mjs")) continue;
    const ast = parse(readFileSync(url, "utf8"), { sourceType: "module", ecmaVersion: "latest" });
    const names = new Set(["correct"]);
    walk(ast, n => {
      if (n.type === "Property" && n.key.name === "correct" && n.value.type === "Identifier") names.add(n.value.name);
      if (n.type === "VariableDeclarator" && n.init?.property?.name === "correct") names.add(n.id.name);
    });
    walk(ast, n => {
      if (n.type !== "CallExpression") return;
      const method = n.callee.property?.name ?? n.callee.property?.value ?? n.callee.name;
      if (names.has(method)) assert.ok(n.arguments.length < 6 && !n.arguments.some(a => a.type === "SpreadElement"),
        "Review correction options in " + url.pathname);
    });
  }
}
test("hosted engine does not supply correction receipts", () => {
  for (const dir of ["packages/adapter-postgres/src/", "packages/core/src/"]) scan(new URL(dir, root));
});

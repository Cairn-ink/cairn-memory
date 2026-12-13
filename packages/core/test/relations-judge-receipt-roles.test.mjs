import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";

// The core package can run its tests with only its own dependencies installed.
const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const scope = { owner: "fixture-owner", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const sha256Hex = text => createHash("sha256").update(text).digest("hex");
const receipt = role => ({ client: "fixture-client", sessionId: "conversation", messageId: role, role, occurredAtMs: 2 });
const verdict = (relation, predecessorIndex = 0) => ({
  replacementIndex: 0, predecessorIndex, evidenceIndices: [0], statementKind: "lasting_single_value",
  changeStated: "stated", predecessorRemainder: "none", relation, valueChange: "changed", adoption: "explicit",
});

async function fixture({ origin = "inferred", receipts = [], missing = false, reply }) {
  const adapter = createMemoryAdapter({ capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true } });
  const { uow, memories, receiptRoles, conflicts, supersession } = adapter;
  const requests = [];
  const roleReadModes = [];
  const service = createMemoryService({
    storage: { ...adapter, receiptRoles: missing || !receiptRoles ? undefined : {
      roles(tx, selection, refs) {
        roleReadModes.push(tx.readOnly);
        return receiptRoles.roles(tx, selection, refs);
      },
      statements(tx, selection, refs) {
        roleReadModes.push(tx.readOnly);
        return receiptRoles.statements(tx, selection, refs);
      },
    } },
    clock: { nowMs: () => 3, monotonicMs: () => 0, sha256Hex, hmacHex: () => assert.fail("Unexpected HMAC") },
    gate: { async assertOpen() {} },
    model: {
      model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call(_stage, request) {
        requests.push(request.input);
        return { transitions: await reply() };
      },
    },
    embedder: { model: "fixture", dimensions: 2, embed: () => assert.fail("Unexpected embedding call") },
    tokens: { countTokens: () => 1 },
    config: {},
  });

  async function insert(text, vector, at, origin, receipts) {
    const { id, revision } = await uow.run(scope.owner, {}, tx => memories.insert(tx, scope, {
      text, textHash: `sha256:${sha256Hex(text)}`, kind: "fact", confidence: 1, source, origin,
      embedding: { model: "fixture", vector: Float32Array.from(vector) },
    }, receipts, at));
    return { id, revision };
  }
  const previous = await insert("The original route follows the river", [0.8, 0.6], 1, "explicit", []);
  const evidence = await insert("The revised route follows the ridge", [1, 0], 2, origin, receipts);
  const state = () => uow.run(scope.owner, { readOnly: true }, async tx => ({
    indexRevision: await memories.indexRevision(tx),
    previous: await memories.get(tx, scope, previous.id),
    evidence: await memories.get(tx, scope, evidence.id),
    supersession: await supersession.read(tx, scope, previous.id),
    conflicts: await conflicts.list(tx, scope, evidence.id),
  }));

  return { service, evidence, previous, requests, roleReadModes, state, insert,
    judge: () => service.judgeRelations(scope, evidence),
    forget: id => service.forget(scope, id, source),
  };
}

test("assistant-only evidence cannot supersede and leaves memory revisions and edges intact", async () => {
  const f = await fixture({ receipts: [receipt("assistant")], reply: () => [verdict("supersedes")] });
  const before = await f.state();
  await assert.rejects(f.judge(), { code: "invalid_model_output" });
  assert.equal(f.requests[0].messages[0].role, "assistant");
  assert.deepEqual(f.requests[0].candidates[0].receipts, []);
  assert.deepEqual(await f.state(), before);
});

test("assistant-only evidence can record a contradiction", async () => {
  const f = await fixture({ receipts: [receipt("assistant")], reply: () => [verdict("contradicts")] });
  const result = await f.judge();
  assert.equal(f.requests[0].messages[0].role, "assistant");
  assert.deepEqual(result.contradicts, [f.previous.id]);
  const state = await f.state();
  assert.equal(state.conflicts[0].relation, "contradicts");
  assert.equal(state.previous.historical, false);
});

for (const [label, origin, receipts] of [
  ["a user receipt", "inferred", [receipt("user")]],
  ["an explicit save", "explicit", []],
]) {
  test(`${label} supplies user evidence and retires the predecessor`, async () => {
    const f = await fixture({ origin, receipts, reply: () => [verdict("supersedes")] });
    const result = await f.judge();
    assert.equal(f.requests[0].messages[0].role, "user");
    assert.deepEqual(result.superseded, [f.previous.id]);
    assert.equal((await f.state()).previous.historical, true);
    assert.deepEqual(f.roleReadModes, [true, true, true, false]);
  });
}

test("the judge requires the receipt role port before calling a model", async () => {
  const f = await fixture({ missing: true, reply: () => [] });
  await assert.rejects(f.judge(), { code: "capability_unavailable" });
  assert.deepEqual(f.requests, []);
});

test("forgetting the only user receipt during the model call skips supersession but preserves contradiction", async () => {
  const user = receipt("user");
  let f, sharer;
  f = await fixture({ receipts: [user, receipt("assistant")], async reply() {
    assert.equal((await f.forget(sharer.id)).status, "forgotten");
    return [verdict("supersedes"), verdict("contradicts", 1)];
  } });
  const other = await f.insert("The western path passes a footbridge", [0.6, 0.8], 1, "explicit", []);
  sharer = await f.insert("The old trail ends at a gate", [0, 1], 1, "explicit", [user]);
  const result = await f.judge();
  assert.equal(f.requests[0].messages[0].role, "user");
  assert.deepEqual(result.superseded, []);
  assert.deepEqual(result.contradicts, [other.id]);
  assert.equal(result.skipped, 1);
  const state = await f.state();
  assert.equal(state.previous.historical, false);
  assert.equal(state.previous.revision, f.previous.revision);
  assert.equal(state.evidence.revision, f.evidence.revision);
});

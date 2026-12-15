import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createMemoryService } from "../src/service/index.mjs";

// Core tests only install core's dependencies.
const coreImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(coreImports.get(specifier) ?? specifier, context);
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
const earlier = "The trail turns east";
const later = "The trail now turns west";
const receipt = (role, occurredAtMs) => ({
  client: "fixture-client", sessionId: "fixture-conversation", messageId: `${role}-${occurredAtMs}`, role, occurredAtMs,
});
const supersedes = {
  replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0], statementKind: "lasting_single_value",
  changeStated: "stated", predecessorRemainder: "none", relation: "supersedes", valueChange: "changed", adoption: "explicit",
};

async function fixture({ before = {}, after = {}, missing = false, repeatVectorRows = false, reply = () => [supersedes] } = {}) {
  const adapter = createMemoryAdapter({ capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true } });
  const { uow, memories, supersession, receiptRoles } = adapter;
  const requests = [];
  const service = createMemoryService({
    storage: {
      ...adapter,
      receiptRoles: missing ? { roles: receiptRoles.roles } : receiptRoles,
      vector: repeatVectorRows ? {
        async vector(...args) {
          const result = await adapter.vector.vector(...args);
          return { ...result, rows: result.rows.flatMap(row => [row, row]) };
        },
      } : adapter.vector,
    },
    clock: { nowMs: () => 90, monotonicMs: () => 0, sha256Hex, hmacHex: () => assert.fail("Unexpected HMAC") },
    gate: { async assertOpen() {} },
    model: {
      model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call(stage, { input }) {
        assert.equal(stage, "reconcile");
        requests.push(input);
        return { transitions: await reply() };
      },
    },
    embedder: { model: "fixture", dimensions: 2, embed: () => assert.fail("Unexpected embedding call") },
    tokens: { countTokens: () => 1 },
    config: {},
  });

  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  function insert(text, { at, cosine, origin = "explicit", receipts = [] }) {
    return write(async tx => {
      const { id, revision } = await memories.insert(tx, scope, {
        text, textHash: `sha256:${sha256Hex(text)}`, kind: "fact", confidence: 1, source, origin,
        embedding: { model: "fixture", vector: Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2)) },
      }, receipts, at);
      return { id, revision };
    });
  }

  const previous = await insert(earlier, { at: 10, cosine: 0.8, ...before });
  const evidence = await insert(later, { at: 20, cosine: 1, ...after });
  return {
    previous, evidence, requests, insert,
    restate: restatement => write(tx => memories.touchDuplicate(tx, scope, previous.id, [restatement], { confidence: 1 }, 60)),
    forget: ({ id }) => service.forget(scope, id, source),
    judge: () => service.judgeRelations(scope, evidence),
    historical: () => read(async tx => (await memories.get(tx, scope, previous.id)).historical),
    replaced: () => read(async tx => (await supersession.read(tx, scope, previous.id)).supersededBy === evidence.id),
  };
}

async function assertRetirement(f, retired) {
  const result = await f.judge();
  assert.equal(result.status, "judged");
  assert.deepEqual(result.superseded, retired ? [f.previous.id] : []);
  assert.equal(result.skipped, retired ? 0 : 1);
  assert.equal(await f.historical(), retired);
  assert.equal(await f.replaced(), retired);
}

test("a user request cannot retire an assistant result stated at the same time", async () => {
  const f = await fixture({
    before: { origin: "inferred", receipts: [receipt("assistant", 10)] },
    after: { origin: "inferred", receipts: [receipt("user", 10)] },
  });
  await assertRetirement(f, false);
});

for (const [side, role] of [["before", "assistant"], ["after", "user"]]) {
  test(`unknown statement time on the ${side} side skips retirement`, async () => {
    const f = await fixture({ [side]: { origin: "inferred", receipts: [receipt(role, null)] } });
    await assertRetirement(f, false);
  });
}

test("known later evidence retires an earlier candidate", async () => {
  const f = await fixture({
    before: { origin: "inferred", receipts: [receipt("assistant", 15)] },
    after: { at: 5, origin: "explicit", receipts: [receipt("user", 20)] },
  });
  await assertRetirement(f, true);
});

test("a later visible restatement keeps a candidate current", async () => {
  const f = await fixture();
  await f.restate(receipt("user", 30));
  await assertRetirement(f, false);
});

test("both verdicts honor the statement time of a repeated vector ref", async () => {
  const f = await fixture({
    repeatVectorRows: true,
    before: { at: 10, origin: "explicit", receipts: [receipt("user", 30)] },
    after: { at: 20, origin: "explicit" },
    reply: () => f.requests[0].candidates.map(({ index }) => ({ ...supersedes, predecessorIndex: index })),
  });
  const result = await f.judge();
  const { candidates } = f.requests[0];
  assert.deepEqual(candidates.map(({ index }) => index), [0, 1]);
  assert.equal(result.status, "judged");
  assert.deepEqual(result.superseded, []);
  assert.equal(result.skipped, candidates.length);
  assert.equal(await f.historical(), false);
  assert.equal(await f.replaced(), false);
  assert.deepEqual(candidates.map(({ speakers, statedOrder }) => ({ speakers, statedOrder })), [
    { speakers: ["user"], statedOrder: 2 },
    { speakers: ["user"], statedOrder: 2 },
  ]);
});

test("forgetting a later restatement during the model call permits retirement", async () => {
  const restatement = receipt("user", 30);
  const f = await fixture({ async reply() {
    assert.equal((await f.forget(sharer)).status, "forgotten");
    return [supersedes];
  } });
  const sharer = await f.insert("The trail branches by the boulder", { at: 30, cosine: 0, receipts: [restatement] });
  await f.restate(restatement);
  await assertRetirement(f, true);
  assert.equal(f.requests[0].messages[0].statedOrder, 1);
  assert.equal(f.requests[0].candidates[0].statedOrder, 2);
});

test("a restatement attached during the model call also prevents retirement", async () => {
  const f = await fixture({ async reply() {
    await f.restate(receipt("user", 30));
    return [supersedes];
  } });
  await assertRetirement(f, false);
});

test("the model receives only visible speakers and relative statement order in addition to the existing fields", async () => {
  const f = await fixture({
    before: { origin: "inferred", receipts: [receipt("assistant", 10), receipt("user", 10)] },
    after: { origin: "inferred", receipts: [receipt("user", 20)] },
    reply: () => [],
  });
  const tied = "The trail crosses the footbridge";
  const unknown = "The trail passes a clearing";
  const explicit = "The trail starts by the gate";
  await f.insert(tied, { at: 21, cosine: 0.7, origin: "inferred", receipts: [receipt("assistant", 20)] });
  await f.insert(unknown, { at: 22, cosine: 0.6, origin: "inferred", receipts: [receipt("assistant", null)] });
  await f.insert(explicit, { at: 10, cosine: 0.5 });
  await f.judge();
  assert.deepEqual(f.requests, [{
    messages: [{ index: 0, role: "user", content: later, statedOrder: 2 }],
    items: [{ index: 0, content: later, kind: "fact", sourceIndices: [0] }],
    candidates: [
      { index: 0, content: earlier, kind: "fact", receipts: [], speakers: ["user", "assistant"], statedOrder: 1 },
      { index: 1, content: tied, kind: "fact", receipts: [], speakers: ["assistant"], statedOrder: 2 },
      { index: 2, content: unknown, kind: "fact", receipts: [], speakers: ["assistant"], statedOrder: null },
      { index: 3, content: explicit, kind: "fact", receipts: [], speakers: [], statedOrder: 1 },
    ],
  }]);
});

test("the judge requires statements before any model call", async () => {
  const f = await fixture({ missing: true });
  await assert.rejects(f.judge(), { code: "capability_unavailable" });
  assert.equal(f.requests.length, 0);
});

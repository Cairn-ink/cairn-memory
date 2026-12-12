import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

const scope = { owner: "fixture", namespace: null };
const contact = "The kiln contact is office@example.org.";
const first = "The workshop opens Monday.";
const second = "The workshop opens Tuesday.";
const third = "The workshop opens Wednesday.";
const evidence = "The workshop opens Thursday.";

async function judge(t, phase, drop) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); } finally { file.remove(); }
  });
  adapter = await openSqliteAdapter(file.path, {
    capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true },
  });
  const { uow, memories, conflicts, receiptRoles } = adapter;
  async function insert(text, cosine, at, receipts = []) {
    const vector = Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2));
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await uow.run(scope.owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: receipts.length ? "inferred" : "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
    }, receipts, at));
    return { id, revision };
  }

  // The nearest candidate falls between Tuesday and Wednesday in statement time.
  const removed = drop && phase ? await insert(contact, 0.88, 35) : undefined;
  const restatement = { client: "fixture", sessionId: "session", messageId: "later", role: "user",
    occurredAtMs: 40, excerpt: contact };
  const original = { ...restatement, messageId: "original", role: "assistant", occurredAtMs: 10, excerpt: first };
  const monday = await insert(first, 0.76, 1, [original, restatement]);
  const tuesday = await insert(second, 0.63, 30);
  const wednesday = await insert(third, 0.51, 50);
  const subject = await insert(evidence, 1, 1, [{ ...original, messageId: "current", occurredAtMs: 60, excerpt: evidence },
    restatement]);
  const fact = { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await coreDigest(prepareMemoryText(contact))], maskedSpans: 1 } };
  if (!phase) await seedFact(adapter, fact);
  let pending = phase;
  const reads = [];
  const requests = [];
  const service = createMemoryService({
    storage: { ...adapter, receiptRoles: { ...receiptRoles, async statements(tx, selection, refs) {
      const result = await receiptRoles.statements(tx, selection, refs);
      if (tx.readOnly) reads.push(refs.map(({ id }, i) => [id, result.get(i)?.latestAtMs]));
      return result;
    } } },
    config: {}, clock: assemblyClock(), tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 2, embed: () => assert.fail("Expected stored vectors") },
    gate: { async assertOpen(_owner, stage) {
      if (stage === pending) {
        pending = undefined;
        await seedFact(adapter, fact);
      }
    } },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, request) {
      requests.push(request);
      return { transitions: [{ replacementIndex: 0, predecessorIndex: 1, evidenceIndices: [0],
        statementKind: "lasting_single_value", changeStated: "stated", predecessorRemainder: "none",
        relation: "contradicts", valueChange: "changed", adoption: "explicit" }] };
    } },
  });
  const result = await service.judgeRelations(scope, subject);
  assert.equal(pending, undefined);
  assert.equal(requests.length, 1);
  // Index 1 used to mean Monday. Both Monday and Tuesday remain visible.
  assert.deepEqual(result.contradicts, [tuesday.id]);
  const degree = id => uow.run(scope.owner, { readOnly: true }, tx => conflicts.degree(tx, scope, id));
  assert.deepEqual(await Promise.all([subject, monday, tuesday, wednesday].map(row => degree(row.id))),
    [1, 0, 1, 0]);
  if (phase) assert.deepEqual(reads[0], [[subject.id, 60], ...(removed ? [[removed.id, null]] : []),
    [monday.id, 40], [tuesday.id, null], [wednesday.id, null]]);
  return requests[0];
}

for (const [phase, drop] of [["pre-send", true], ["dispatch", true], ["dispatch", false]]) {
  test(`SQLite rebuilds from visible statements at ${phase} with ${drop ? "a candidate and receipt" : "only a receipt"} masked`, async t => {
    const direct = await judge(t);
    const rebuilt = await judge(t, phase, drop);
    assert.deepEqual(direct.input.messages, [{ index: 0, role: "assistant", content: evidence, statedOrder: 4 }]);
    assert.deepEqual(direct.input.candidates.map(({ index, content, speakers, statedOrder }) =>
      [index, content, speakers, statedOrder]), [[0, first, ["assistant"], 1], [1, second, [], 2], [2, third, [], 3]]);
    assert.equal(JSON.stringify(rebuilt), JSON.stringify(direct));
  });
}

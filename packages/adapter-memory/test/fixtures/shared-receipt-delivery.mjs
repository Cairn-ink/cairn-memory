import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createMemoryService } from "../../../core/src/service/index.mjs";
import { forgetMethod } from "../../../core/src/service/forget.mjs";

const scope = { owner: "synthetic-owner", namespace: "synthetic-namespace" };
const source = { kind: "mcp", client: null, sessionId: null };
const receipt = { client: "manual", sessionId: "synthetic-source", messageId: "turn",
  role: "user", occurredAtMs: 42, excerpt: "Synthetic source excerpt" };
const digest = text => createHash("sha256").update(text).digest("hex");

export async function checkDelivery(t, storage) {
  const clock = { nowMs: () => 200, monotonicMs: () => 0, sha256Hex: async text => digest(text),
    hmacHex: () => assert.fail("This test uses keyless storage") };
  const api = createMemoryService({ profile: "keyless-local", storage, clock });
  const forget = forgetMethod({ storage, clock });
  const insert = (target, text, evidence) => storage.uow.run(target.owner, { pauseLock: true }, tx =>
    storage.memories.insert(tx, target, { text, textHash: "sha256:" + digest(text.toLowerCase()), source,
      confidence: 1, kind: "fact", origin: "explicit", embedding: null }, [evidence], 100));
  const forgotten = await insert(scope, "Synthetic first memory", receipt);
  const survivor = await insert(scope, "Synthetic second memory", receipt);
  const independent = { ...receipt, sessionId: "independent-source" };
  const control = await insert(scope, "Synthetic third memory", independent);
  const other = { ...scope, owner: "independent-owner" };
  const foreign = await insert(other, "Synthetic foreign memory", receipt);
  const ref = { type: "memory", id: survivor.id, namespace: scope.namespace };
  const hydrate = (intent, target = scope, id = survivor.id) => storage.uow.run(target.owner, { readOnly: true }, tx =>
    storage.hydrate.hydrate(tx, { owner: target.owner, namespaces: [target.namespace] }, [{ ...ref, id }], intent));
  const inspect = () => api.inspect(scope, { memoryId: survivor.id });
  const retainedIds = storage.capture.retainedReceiptIds && (() => storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.capture.retainedReceiptIds(tx, scope, survivor.id, [receipt])));

  assert.equal((await hydrate("read"))[0].receipts.length, 1);
  assert.equal((await inspect()).receipts[0].excerpt, receipt.excerpt);
  if (retainedIds) assert.equal(typeof (await retainedIds())[0], "string");
  assert.equal((await forget(scope, forgotten.id, source)).status, "forgotten");

  for (const intent of ["read", "recall", "export"]) await t.test(`hydrate ${intent}`, async () => {
    const [item] = await hydrate(intent);
    assert.equal(item.memory.id, survivor.id);
    assert.deepEqual(item.receipts, []);
    assert.deepEqual(item.sourceDates, { firstMs: null, lastMs: null });
    assert.equal(JSON.stringify(item, (_, value) => typeof value === "bigint" ? String(value) : value).includes(receipt.excerpt), false);
  });
  await t.test("inspect excerpt and count", async () => {
    const result = await inspect();
    assert.equal(result.memory.id, survivor.id);
    assert.equal(result.memory.receiptCount, 0);
    assert.deepEqual(result.receipts, []);
    assert.equal(JSON.stringify(result).includes(receipt.excerpt), false);
  });
  if (retainedIds) await t.test("retained receipt IDs", async () => {
    assert.deepEqual(await retainedIds(), [null]);
  });
  await t.test("unrelated addresses and owners remain deliverable", async () => {
    const [sameOwner] = await hydrate("read", scope, control.id);
    const [otherOwner] = await hydrate("read", other, foreign.id);
    assert.deepEqual(sameOwner.receipts.map(row => row.sessionId), [independent.sessionId]);
    assert.deepEqual(otherOwner.receipts.map(row => row.sessionId), [receipt.sessionId]);
  });
}

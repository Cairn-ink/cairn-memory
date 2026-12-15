import assert from "node:assert/strict";
import test from "node:test";
import { placePendingCardsBatch } from "@cairn-ink/core";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { createMemoryAdapter } from "../src/index.mjs";

function fixture() {
  const adapter = createMemoryAdapter({ documentCardSearch: true, capabilities: {
    rawArchive: true, documentCards: true, placement: true,
  } });
  const stored = async () => {
    const [{ documentCards, topics, rawRows }] = await adapter.harness.dump();
    return { documentCards, topics, rawRows };
  };
  return { adapter, stored };
}

const scope = { owner: "owner", namespace: null };
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };
const rawText = "The kiln contact is fixture@example.net.";
const body = "Kiln maintenance stays on schedule.";
const card = { id: "authored", scope, title: "Kiln guide", body, contentHash: "authored", origin: "manual", date: null,
  sourceMessage: null, sentences: [{ start: 0, end: body.length, source: address }], sourceMemories: [], stale: [] };
const guard = { cardId: card.id, contentHash: card.contentHash };

test("a masked-only Raw sentence binding withholds an authored card and leaves it pending", async t => {
  const { adapter, stored } = await fixture(t);
  const { uow, raw, documentCards, suppressions, placement } = adapter;
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const get = () => read(tx => documentCards.get(tx, scope, card.id));
  const pending = () => read(tx => placement.pendingCards(tx, scope, { limit: 1 }));
  assert.equal((await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, role: "user", content: rawText, occurredAtMs: 1 }]))).archived, 1);
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  assert.equal((await get()).id, card.id);
  assert.deepEqual(await pending(), [guard]);
  const service = createMemoryService({ storage: adapter, clock: assemblyClock(), config: {},
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, embedder: null,
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1,
      async call() { assert.fail("Find must stay local"); } } });
  const find = () => service.find(scope, "kiln", { kinds: ["card"] });
  assert.equal((await find()).cards.length, 1);
  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget",
    kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  const before = await stored();
  await t.test("placement leaves the stored card and placement rows unchanged", async () => {
    assert.deepEqual(await pending(), []);
    assert.deepEqual(await placePendingCardsBatch({ ...adapter, scope, async classify() {
      assert.fail("A masked binding reached classification");
    } }), { status: "idle" });
    await write(tx => placement.markCardsFailed(tx, scope, [card.id], "source_excluded", [guard]));
    assert.deepEqual(await stored(), before);
  });
  await t.test("delivery", async () => {
    assert.equal(await get(), null);
    assert.deepEqual(await read(tx => documentCards.list(tx, scope)), []);
    assert.deepEqual((await find()).cards, []);
  });
});

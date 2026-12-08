import assert from "node:assert/strict";
import test from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("a masked-only Raw source withholds an amendment with a clear sentence and quote", async () => {
  const adapter = createMemoryAdapter({ capabilities: { documentCards: true, rawArchive: true } });
  const { uow, raw, documentCards, suppressions } = adapter;
  const scope = { owner: "owner", namespace: null };
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const address = { client: "fixture", sessionId: "archive" };
  const hidden = { ...address, messageId: "contact" };
  const clear = { ...address, messageId: "trail" };
  const quote = "The trail now goes west.";
  const sentence = "Follow the western trail.";
  assert.equal((await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) }, [
    { id: hidden.messageId, content: "The kiln contact is fixture@example.net.", role: "user", occurredAtMs: 1 },
    { id: clear.messageId, content: quote, role: "user", occurredAtMs: 2 },
  ]))).archived, 2);
  const card = { id: "map", scope, origin: "manual", title: "Trail map", body: "The trail follows the river.",
    contentHash: "map", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const amendments = [
    { amendmentId: "first", date: "2025-06-01", sourceMessage: hidden, sentence, quote },
    { amendmentId: "second", date: "2025-06-02", sourceMessage: clear, sentence, quote },
  ];
  for (const amendment of amendments) await write(tx => documentCards.amend(tx, scope, card.id, amendment));
  const get = () => read(tx => documentCards.get(tx, scope, card.id));
  const list = () => read(tx => documentCards.list(tx, scope));
  const stored = async () => (await adapter.harness.dump())[0].documentCards;
  assert.deepEqual((await get()).amendments, amendments);
  const before = await stored();
  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  assert.deepEqual((await get()).amendments, amendments.slice(1));
  assert.deepEqual((await list())[0].amendments, amendments.slice(1));
  assert.deepEqual(await stored(), before);
});

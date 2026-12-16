import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("an extra body cannot divert a stored amendment's sentence mask", async t => {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true, rawCorrections: true,
    contextRead: true, contextRawRead: true, documentCards: true, inspect: true } });
  const { uow, raw, documentCards, suppressions } = storage;
  const scope = { owner: "owner", namespace: null };
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  const sourceMessage = { client: "fixture", sessionId: "archive", messageId: "turn" };
  const quote = "The trail now goes west.";
  await write(tx => raw.archive(tx, { ...sourceMessage, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
    [{ id: sourceMessage.messageId, content: quote, role: "user", occurredAtMs: 1 }]));
  const card = { id: "trail", scope, origin: "manual", title: "Trail map", body: "The trail follows the river.",
    contentHash: "trail", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const contact = { amendmentId: "sentence", date: "2025-06-01", sourceMessage, quote,
    sentence: "The kiln contact is fixture@example.net.", body: "A separate heading." };
  const clear = { amendmentId: "clear", date: "2025-06-03", sourceMessage, quote, sentence: quote };
  for (const amendment of [contact, clear]) {
    assert.equal((await write(tx => documentCards.amend(tx, scope, card.id, amendment))).status, "inserted");
  }

  const get = () => read(tx => documentCards.get(tx, scope, card.id));
  const list = () => read(tx => documentCards.list(tx, scope));
  const service = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
    config: { documentCards: { enabled: true, amendments: true } },
    contextReadFormat: formatAssembly, contextReadCounter: { count: fixtureCount } });
  const context = () => service.readContext({ owner: scope.owner, namespaces: [null], accessGenerations: [1] },
    { query: "river map", types: ["card"], intent: "current", semantic: false });
  assert.deepEqual((await get()).amendments, [contact, clear]);
  assert.deepEqual((await list())[0].amendments, [contact, clear]);
  assert.match((await context()).assembly.items[0].body, /fixture@example\.net/u);

  const digest = await hostedV1Digest("The kiln contact is [REDACTED].");
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget",
    kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  await t.test("get", async () => assert.deepEqual((await get()).amendments, [clear]));
  await t.test("list", async () => assert.deepEqual((await list())[0].amendments, [clear]));
  await t.test("Context Read", async () => {
    const { assembly } = await context();
    assert.doesNotMatch(assembly.items[0].body, /fixture@example\.net/u);
    assert.ok(assembly.items[0].body.includes(clear.sentence));
    assert.deepEqual(assembly.items[0].sources.map(({ excerpt }) => excerpt), [quote]);
  });
});

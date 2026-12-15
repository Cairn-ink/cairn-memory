import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

async function fixture(t) {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { contextRead: true, contextRawRead: true, documentCards: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const stored = () => testAccess({ adapter, port: storage.port }, scope, {}, db =>
    db.prepare("SELECT * FROM cairn_document_card_amendments ORDER BY ordinal").all());
  return { adapter, stored };
}

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const hidden = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const quote = "The trail now goes west.";
const address = { client: "fixture", sessionId: "archive", messageId: "turn" };

test("masked amendment text is withheld even with clear or missing Raw", async t => {
  const { adapter, stored } = await fixture(t);
  const { uow, raw, documentCards, suppressions } = adapter;
  const read = run => uow.run(scope.owner, { readOnly: true }, run);
  const write = run => uow.run(scope.owner, { pauseLock: true }, run);
  await write(tx => raw.archive(tx, { ...address, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
    [{ id: address.messageId, content: quote, role: "user", occurredAtMs: 1 }]));
  const card = { id: "trail", scope, origin: "manual", title: "Trail map", body: "The trail follows the river.",
    contentHash: "trail", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  const amendments = [
    { amendmentId: "sentence", date: "2025-06-01", sourceMessage: address, sentence: hidden, quote },
    { amendmentId: "quote", date: "2025-06-02", sourceMessage: { ...address, sessionId: "missing" },
      sentence: "The trail moved away.", quote: hidden },
    { amendmentId: "clear", date: "2025-06-03", sourceMessage: address, sentence: quote, quote },
  ];
  for (const amendment of amendments) await write(tx => documentCards.amend(tx, scope, card.id, amendment));
  const get = () => read(tx => documentCards.get(tx, scope, card.id));
  const list = () => read(tx => documentCards.list(tx, scope));
  const service = createMemoryService({ profile: "keyless-local", config: { documentCards: { enabled: true, amendments: true } }, storage: adapter, clock: assemblyClock(),
    contextReadFormat: formatAssembly, contextReadCounter: { count: fixtureCount } });
  const context = () => service.readContext(readSet, {
    query: "river map", types: ["card"], intent: "current", semantic: false,
  });
  assert.deepEqual((await get()).amendments, amendments);
  assert.match((await context()).assembly.items[0].body, /fixture@example\.net/u);
  const before = await stored();
  const digest = await hostedV1Digest(masked);
  await write(tx => suppressions.writeFact(tx, { ...scope, actionId: "masked", origin: "forget",
    kind: "text", mode: "exact", text: { digests: [digest], maskedSpans: 1 } }, "a".repeat(64)));
  await t.test("get", async () => assert.deepEqual((await get()).amendments, amendments.slice(2)));
  await t.test("list", async () => assert.deepEqual((await list())[0].amendments, amendments.slice(2)));
  await t.test("Context Read", async () => {
    const { assembly } = await context();
    assert.doesNotMatch(assembly.items[0].body, /fixture@example\.net/u);
    assert.deepEqual(assembly.items[0].sources.map(({ excerpt }) => excerpt), [quote]);
  });
  assert.deepEqual(await stored(), before);
});

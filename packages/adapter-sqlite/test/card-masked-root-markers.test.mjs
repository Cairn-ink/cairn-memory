import assert from "node:assert/strict";
import test from "node:test";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { cardSourceConflictKey } from "../src/document-card-visibility.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, seedFact, sha256, testAccess } from "./storage-fixtures.mjs";

const rootScope = { owner: "owner", namespace: "project\0root" };
const forkScope = { ...rootScope, namespace: "project\0fork" };
const turn = {
  id: "turn", role: "user", occurredAtMs: 1,
  content: "Kiln guide\nThe kiln contact is fixture@example.net.",
};
const root = { client: "fixture", sessionId: "root", messageId: turn.id };
const fork = { ...root, sessionId: "fork" };

async function setup(t) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); }
    finally { file.remove(); }
  });
  const backend = await openStorage(file.path);
  adapter = createSqliteAdapter(backend, {
    capabilities: { documentCards: true }, now: () => 100_000, monotonicMs: () => 0,
  });
  const write = work => adapter.uow.run(rootScope.owner, { pauseLock: true }, work);
  const event = (scope, address, eventId, content = turn.content) => ({
    ...address, scope, eventId, payloadDigest: sha256(content),
  });
  const rootEvent = event(rootScope, root, "first");
  await write(async tx => {
    assert.deepEqual(await adapter.raw.archive(tx, rootEvent, [turn]), { archived: 1 });
    await adapter.raw.recordLineage(tx, rootEvent, [turn]);
    assert.deepEqual(await adapter.raw.archive(tx, event(forkScope, fork, "fork"), [turn]), { archived: 1 });
  });

  const { card } = await buildDocumentCard(turn, {
    scope: forkScope, client: fork.client, canonicalSessionKey: adapter.hashSessionKey(forkScope, fork.client, fork.sessionId),
  });
  assert.ok(card);
  const record = {
    id: card.id, scope: forkScope, origin: "router", title: card.title, body: card.body, date: card.date,
    contentHash: sha256(card.body), sourceMessage: fork, sourceMemories: [], sentences: [], stale: [],
  };
  assert.match(record.body, /fixture@example\.net/);
  assert.equal((await write(tx => adapter.documentCards.put(tx, forkScope, record))).status, "inserted");

  const read = work => adapter.uow.run(forkScope.owner, { readOnly: true }, work);
  const get = () => read(tx => adapter.documentCards.get(tx, forkScope, card.id));
  const inputs = () => read(tx => adapter.documentCards.visibilityInputs(tx, forkScope,
    [{ type: "card", id: card.id, namespace: forkScope.namespace }]));
  const hasConflict = (scope, source) => testAccess({ adapter, port: backend.port }, scope, {}, db =>
    Boolean(db.prepare("SELECT 1 FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?")
      .get(...scopeKey(scope), cardSourceConflictKey(source))));
  const conflict = () => {
    const content = "A different kiln guide for the same turn.";
    return write(tx => adapter.raw.archive(tx, event(rootScope, root, "replay", content), [{ ...turn, content }]));
  };
  assert.equal((await get())?.body, record.body);
  assert.equal(await hasConflict(rootScope, root), false);
  return { adapter, get, inputs, hasConflict, conflict };
}

test("a card read with masking enabled withholds a conflict at its Raw lineage root", async t => {
  const f = await setup(t);
  assert.deepEqual(await f.conflict(), { archived: 0 });
  assert.equal(await f.hasConflict(rootScope, root), true);
  assert.equal(await f.hasConflict(forkScope, fork), false);
  assert.equal(await f.get(), null, "the root marker must withhold the card");
  const [input] = await f.inputs();
  assert.equal(input.sourceWithheld, true);
});

test("a card with an unmarked Raw lineage root still honors a masked text fact", async t => {
  const f = await setup(t);
  const masked = "Kiln guide\nThe kiln contact is [REDACTED].";
  await seedFact(f.adapter, {
    ...rootScope, actionId: "passage", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest(masked)], maskedSpans: 1 },
  });
  assert.equal(await f.hasConflict(rootScope, root), false);
  assert.equal(await f.get(), null, "the masked text match at the clean root must withhold the card");
  const [input] = await f.inputs();
  assert.equal(input.sourceWithheld, false);
  assert.equal(await input.sourceDisposition(), "masked-only");
});

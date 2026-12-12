import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { createPlacementVisibility } from "../src/placement-visibility.mjs";
import { createRawLineage } from "../src/raw-lineage.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey, sha256 } from "../src/storage-values.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

test("inspect.item withholds a topic title whose memory source is hidden only after masking", async t => {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { capabilities: { placement: true }, legacyInspectPlacements: true });
  const scope = { owner: "masked-inspect-fixture", namespace: null };
  const keys = scopeKey(scope);
  const source = { kind: "import", client: null, sessionId: null };
  const hashSession = adapter.hashSessionKey;
  const visibility = createPlacementVisibility(hashSession,
    createReceiptReadSafety(hashSession, createRawLineage(storage.sessionHashKey, hashSession)));
  const title = "Workshop schedule";
  const topic = "schedule";
  const excerpt = "Workshop contact: schedule@example.net.";
  const read = body => adapter.uow.run(scope.owner, { readOnly: true }, body);

  const { member, titleSource } = await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    async function insert(text, receipts) {
      return adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + (await coreDigest(text)).value,
        source, origin: "explicit", kind: "fact", confidence: 1, embedding: null,
      }, receipts, 1);
    }
    const member = await insert("The kiln starts at nine.", []);
    const titleSource = await insert("The schedule is on paper.", [{
      client: "fixture", sessionId: "workshop", messageId: "contact",
      role: "user", excerpt, occurredAtMs: 1,
    }]);
    await storage.port(tx, scope.owner, { write: true }, db => {
      db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, 'L1', ?, ?, 1, 1, '[]')")
        .run(...keys, topic, title, sha256(title));
      db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, ?)")
        .run(...keys, topic, titleSource.id, titleSource.revision);
      db.prepare(`INSERT INTO cairn_topic_title_card_provenance (owner_id, namespace_key, topic_id, card_sources)
        VALUES (?, ?, ?, '[]')`).run(...keys, topic);
      db.prepare("INSERT INTO cairn_topic_outcomes VALUES (?, ?, ?, ?)")
        .run(...keys, member.id, member.revision);
      db.prepare("INSERT INTO cairn_topic_memberships VALUES (?, ?, ?, ?, 1)")
        .run(...keys, member.id, topic);
    });
    return { member, titleSource };
  });

  const inspect = () => read(tx => adapter.inspect.item(tx, scope, member.id, { limit: 5, includeQualification: false }));
  assert.deepEqual((await inspect()).item.placements, [{ id: topic, mocRevision: 1, title }]);
  await seedFact(adapter, {
    ...scope, kind: "text", origin: "forget", actionId: "masked-workshop-contact", mode: "exact",
    text: { digests: [await hostedV1Digest("Workshop contact: [REDACTED].")], maskedSpans: 1 },
  });
  const original = await read(tx => storage.port(tx, scope.owner, {}, db =>
    visibility(db, scope, undefined, { maskedRead: false })(titleSource.id)));
  assert.equal(original?.revision, titleSource.revision);
  assert.deepEqual((await inspect()).item.placements, [{ id: topic, mocRevision: 1, title: null }]);
});

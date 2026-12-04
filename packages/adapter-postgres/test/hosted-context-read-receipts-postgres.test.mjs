import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { forgetMethod } from "../../core/src/service/forget.mjs";
import { openRanking, owner, readSet, scope, selection, sourceRef } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

test("hosted Context Read receipt coverage follows delivery after a shared receipt is forgotten", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const shared = { client: "archive", sessionId: "session", messageId: "shared", role: "user", occurredAtMs: 42 };
  const independent = { ...shared, messageId: "independent", occurredAtMs: 84 };
  const forgotten = await f.insert("The marten carries a map", { receipts: [shared] });
  const surviving = await f.insert("The heron carries a compass", { receipts: [shared, independent] });
  const { storage } = f;
  const hydrate = () => storage.uow.run(owner, { readOnly: true }, tx => storage.hydrate.hydrate(tx, readSet,
    [{ type: "memory", id: surviving.id, namespace: null }], "read"));
  const service = f.service();
  const { items: [{ ref }] } = await service.findCandidates(readSet, { ...selection, query: "heron", semantic: false });
  const evidence = async () => (await service.fetchEvidence(readSet, { refs: [ref], intent: "current" })).items[0];
  assert.deepEqual((await hydrate())[0].receipts, [independent, shared]);
  assert.equal((await evidence()).provenance.coverage.omitted, 2);

  const forget = forgetMethod({ storage, clock: { nowMs: Date.now,
    sha256Hex: async text => createHash("sha256").update(text).digest("hex") } });
  assert.equal((await forget(scope, forgotten.id, sourceRef)).status, "forgotten");

  const [delivered] = await hydrate();
  assert.deepEqual(delivered.receipts, [independent]);
  const { rows: [{ n }] } = await f.pool.query(`SELECT count(*)::int AS n FROM core_memory_receipts
    WHERE user_id = $1 AND memory_id = $2 AND forgotten_at IS NULL`, [owner, surviving.id]);
  assert.equal(n, 2);
  const item = await evidence();
  assert.deepEqual(item.provenance.sources, []);
  assert.deepEqual(item.provenance.receiptMetadata, []);
  assert.equal(item.provenance.coverage.omitted, delivered.receipts.length);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { freshTitle, hiddenIsland, hiddenText, hiddenTitle, instrument, page, rawText,
  runFixture, verifyRegroupMaskGuard, visibleIsland } from "./regroup-mask-guard-cases.mjs";

const hook = instrument();
const [{ createSqliteAdapter }, { openStorage }, { createSuppressionStore }, { scratch, sha256 },
  { topicRegroupFixture }, api, { REGROUP_MASK_ENTRIES: entries, REGROUP_MASK_OWNERS: owners }] = await Promise.all([
  import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("../src/suppressions.mjs"),
  import("./storage-fixtures.mjs"), import("@cairn-ink/conformance/topics-regroup"), import("@cairn-ink/core"),
  import("../src/masked-read.mjs"),
]).finally(() => hook.deregister());

const source = { kind: "mcp", client: null, sessionId: null };
const rowTables = ["cairn_topics", "cairn_topic_memberships", "cairn_topic_sources", "cairn_topic_outcomes",
  "cairn_topic_failures", "cairn_topic_title_card_provenance", "cairn_index_revisions"];

async function makeFixture(t) {
  const file = scratch();
  const driver = await openStorage(file.path);
  const adapter = createSqliteAdapter(driver, { capabilities: { placement: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  // Use the ledger port without the derived index advance for races that isolate a cache key change.
  const ledger = createSuppressionStore(driver.port, adapter.hashSessionKey);
  const { uow, placement, memories } = adapter;
  let sequence = 0;

  async function ownerFixture() {
    const scope = { owner: "owner-" + sequence++, namespace: null };
    const read = action => uow.run(scope.owner, { readOnly: true }, action);
    const write = action => uow.run(scope.owner, { pauseLock: true }, action);
    const store = topicRegroupFixture({ ...adapter, scope, regroup: api.regroupTopics });
    async function fileReceipt(title, name, content, islandTitle) {
      const address = { client: "fixture", sessionId: "workshop", messageId: title };
      const { id: memoryId, revision } = await write(async tx => {
        assert.equal((await adapter.raw.archive(tx, { ...address, scope, eventId: title, payloadDigest: sha256(content) },
          [{ id: title, role: "user", content, occurredAtMs: 1 }])).archived, 1);
        return memories.insert(tx, scope, {
          text: name, textHash: "sha256:" + sha256(name), source, origin: "explicit", kind: "fact", confidence: 1,
          embedding: null,
        }, [{ ...address, role: "user", occurredAtMs: 1 }], 2);
      });
      const { createdTopics } = await store.file({ memoryId, revision }, {
        parentIds: [], newL1: { title, parentL2Ids: [], ...(islandTitle && { newL2Title: islandTitle }) },
      });
      return { id: createdTopics.find(({ level }) => level === "L1").id, memoryId,
        island: createdTopics.find(({ level }) => level === "L2")?.id };
    }
    const hidden = await fileReceipt(hiddenTitle, hiddenText, rawText, hiddenIsland);
    const anchor = await fileReceipt("Shared tools", "The shared shelves carry supplies.", "The shelves carry spare trays.", visibleIsland);
    const fresh = await fileReceipt(freshTitle, "The studio team wrote a new plan.", "The team drafted a workshop plan.");
    async function mark(spelling, { preserveIndex = false } = {}) {
      const digest = await api.hostedV1Digest(spelling);
      const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
        text: { digests: [digest], maskedSpans: 1 } };
      const port = preserveIndex ? ledger : adapter.suppressions;
      const { created } = await write(tx => port.writeFact(tx, fact, sha256(api.factIncarnationBody(fact))));
      assert.equal(created, true);
    }

    async function rows({ ignoreIndex = false } = {}) {
      return read(tx => driver.port(tx, scope.owner, {}, db => Object.fromEntries(rowTables
        .filter(table => !ignoreIndex || table !== "cairn_index_revisions").map(table => [table,
          db.prepare(`SELECT * FROM ${table} WHERE owner_id = ? ORDER BY 1, 2`).all(scope.owner)]))));
    }
    const withoutIndex = ({ cairn_index_revisions: _revision, ...rows }) => rows;
    async function protectedRows() {
      const ids = new Set([hidden.id, hidden.memoryId, hidden.island]);
      return Object.fromEntries(Object.entries(withoutIndex(await rows())).map(([table, rows]) => [table,
        rows.filter(row => [row.id, row.topic_id, row.memory_id].some(id => ids.has(id)))]));
    }
    const readTopics = () => read(async tx => ({
      catalog: await placement.catalog(tx, scope, page),
      list: await placement.list(tx, scope, page),
      hidden: await placement.members(tx, scope, hidden.id, { ...page, projection: "hosted" }),
      island: await placement.members(tx, scope, hidden.island, { ...page, projection: "hosted" }),
    }));
    function fillCapacity(count) {
      return write(tx => driver.port(tx, scope.owner, { write: true }, db => {
        const seed = db.prepare("SELECT * FROM cairn_memories WHERE owner_id = ? AND id = ?").get(scope.owner, anchor.memoryId);
        const memory = db.prepare(`INSERT INTO cairn_memories
          (owner_id, namespace_key, id, revision, created_at_ms, updated_at_us, text_hash, body)
          VALUES (?, ?, ?, 1, ?, ?, ?, ?)`);
        const receipt = db.prepare(`INSERT INTO cairn_receipts
          SELECT owner_id, namespace_key, ?, ordinal, source_key, legacy_receipt_key, body
          FROM cairn_receipts WHERE owner_id = ? AND memory_id = ?`);
        const outcome = db.prepare("INSERT INTO cairn_topic_outcomes VALUES (?, ?, ?, 1)");
        const member = db.prepare("INSERT INTO cairn_topic_memberships VALUES (?, ?, ?, ?, 2000)");
        const namespace = seed.namespace_key;
        for (let i = 0; i < count; i++) {
          const id = "archive-copy-" + i;
          const text = "archive inventory record " + i;
          memory.run(scope.owner, namespace, id, seed.created_at_ms, seed.updated_at_us,
            "sha256:" + sha256(text), JSON.stringify({ ...JSON.parse(seed.body), text, digests: [] }));
          receipt.run(id, scope.owner, anchor.memoryId);
          outcome.run(scope.owner, namespace, id);
          member.run(scope.owner, namespace, id, anchor.id);
        }
      }));
    }
    function changeTopicFromAnotherConnection() {
      const other = new DatabaseSync(file.path);
      try {
        const title = "Revised studio plan";
        const result = other.prepare("UPDATE cairn_topics SET title = ?, title_hash = ? WHERE owner_id = ? AND id = ?")
          .run(title, sha256(title.toLowerCase()), scope.owner, fresh.id);
        assert.equal(result.changes, 1);
      } finally {
        other.close();
      }
    }
    return { scope, uow, placement, memories, regroup: api.regroupTopics, mark, rows, withoutIndex, changeTopicFromAnotherConnection,
      protectedRows, readTopics, snapshot: store.snapshot, hidden: hidden.id, hiddenParent: hidden.island,
      hiddenMemory: hidden.memoryId, fresh: fresh.id, otherOwner: ownerFixture, fillCapacity,
      receiptChecks: () => read(tx => driver.port(tx, scope.owner, {}, db =>
        db.prepare("SELECT count(*) AS n FROM cairn_receipts WHERE owner_id = ?").get(scope.owner).n)),
    };
  }
  return ownerFixture();
}

test("SQLite regroup writer verdict guard", { timeout: 900_000 }, async t =>
  verifyRegroupMaskGuard(t, makeFixture, { entries, owners }));

test("an independent SQLite writer invalidates the prepared projection", async t => {
  const f = await makeFixture(t);
  await f.mark("The unrelated cabinet code is [REDACTED].", { preserveIndex: true });
  let changedRows;
  const outcome = await runFixture(f, { async beforeLock(step, attempt) {
    if (step !== "apply" || attempt !== 1) return;
    f.changeTopicFromAnotherConnection();
    changedRows = await f.rows();
  } });
  assert.deepEqual(outcome.result, { status: "failed", mode: "join",
    error: { code: "topic_index_moved", retryable: true } });
  assert.deepEqual(outcome.attempts, { send: 1, apply: 1 });
  assert.deepEqual(outcome.preparedProjections, { send: 1, apply: 0, read: 0 });
  assert.deepEqual(await f.rows(), changedRows);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { regroupTopics } from "../../core/src/topics/regroup.mjs";
import { createPostgresDocumentCardStore, createPostgresTopicStore, createPostgresUnitOfWork } from "../src/index.mjs";

// Use real transaction handles while answering only transaction-control statements.
function transactionFixture() {
  return createPostgresUnitOfWork({ async connect() {
    return {
      async query(sql) {
        assert.match(sql, /^(?:BEGIN|COMMIT$|ROLLBACK$|SET LOCAL|SELECT pg_advisory_xact_lock\()/u);
        return { command: sql.split(" ", 1)[0], rows: [] };
      },
      release() {},
    };
  } });
}

const scope = { owner: "workshop", namespace: null };
const emptySnapshot = { indexRevision: 0, topics: [], islands: [] };

for (const cards of [false, true]) {
  test(`Postgres preparation checks the transaction scope ${cards ? "with" : "without"} card placement`, async () => {
    const store = createPostgresTopicStore(cards ? { documentCards: createPostgresDocumentCardStore() } : {});
    const uow = transactionFixture();
    for (const namespace of ["project\0notes", ""]) {
      await assert.rejects(uow.run(scope.owner, { readOnly: true },
        tx => store.prepareRegroupMasks(tx, { ...scope, namespace }, emptySnapshot)), { code: "capability_unavailable" });
    }
    await assert.rejects(uow.run(scope.owner, { readOnly: true },
      tx => store.prepareRegroupMasks(tx, { ...scope, owner: "other" }, emptySnapshot)), { code: "internal_error" });
    await assert.rejects(store.prepareRegroupMasks({ owner: scope.owner, readOnly: true }, scope, emptySnapshot),
      { code: "internal_error" });
    const preparation = await uow.run(scope.owner, { readOnly: true },
      tx => store.prepareRegroupMasks(tx, scope, emptySnapshot));
    try {
      await assert.rejects(uow.run("other", { readOnly: true },
        tx => preparation.run(tx, () => assert.fail("Unexpected cross-owner preparation"))), { code: "internal_error" });
    } finally {
      preparation.close();
    }
  });

  test(`core reaches the copied Postgres preparation hook ${cards ? "with" : "without"} card placement`, async () => {
    const store = createPostgresTopicStore(cards ? { documentCards: createPostgresDocumentCardStore() } : {});
    assert.equal(Object.keys(store).includes("prepareRegroupMasks"), true);
    assert.equal(Object.hasOwn(store, "prepareRegroupMasks"), true);
    const assigned = Object.assign({}, store);
    const copied = { ...assigned };
    assert.equal(assigned.prepareRegroupMasks, store.prepareRegroupMasks);
    assert.equal(copied.prepareRegroupMasks, store.prepareRegroupMasks);
    assert.equal(Object.hasOwn(copied.catalog, "prepareRegroupMasks"), false);
    const snapshot = {
      indexRevision: 1,
      topics: [{ id: "fresh", title: "New schedule", members: 1, parentIds: [], titleSources: [] },
        { id: "existing", title: "Cabinet stock", members: 1, parentIds: ["studio"], titleSources: [] }],
      islands: [{ id: "studio", title: "Studio", topicIds: ["existing"], titleSources: [] }],
    };
    const counts = { topicsChanged: 1, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
    let preparations = 0;
    let closed = 0;
    let openTransactions = 0;
    const preparedTransactions = { read: 0, write: 0 };
    const uow = transactionFixture();
    const placement = {
      ...copied,
      catalog: () => assert.fail("Unexpected catalog read"),
      async prepareRegroupMasks(tx, target, batchSnapshot) {
        assert.equal(this, placement);
        assert.equal(openTransactions, 1);
        assert.equal(tx.readOnly, true);
        assert.deepEqual(target, scope);
        assert.deepEqual(batchSnapshot, snapshot);
        preparations++;
        const prep = await copied.prepareRegroupMasks(tx, target, batchSnapshot);
        return { ...prep, run(tx, work) {
          preparedTransactions[tx.readOnly ? "read" : "write"]++;
          return prep.run(tx, work);
        }, close() {
          assert.equal(openTransactions, 0);
          closed++;
          prep.close();
        } };
      },
      async regroupSnapshot() { return structuredClone(snapshot); },
      async applyRegroup() { return counts; },
    };
    const outcome = await regroupTopics({
      scope, placement, memories: {}, newTopicIds: ["fresh"],
      uow: { async run(owner, options, work) {
        assert.equal(openTransactions++, 0);
        try { return await uow.run(owner, options, work); }
        finally { openTransactions--; }
      } },
      gate: { async assertOpen() {} },
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }, { startSend }) {
        return startSend(async () => ({
          assignments: [{ t: input.topics[0].id, p: [input.islands[0].id] }], newIsland: null,
        }));
      } },
    });
    assert.deepEqual(outcome, { status: "applied", mode: "join", ...counts });
    assert.equal(preparations, 2);
    assert.equal(closed, 2);
    assert.deepEqual(preparedTransactions, { read: 3, write: 2 });
  });
}

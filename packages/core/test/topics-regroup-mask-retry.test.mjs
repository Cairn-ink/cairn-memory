import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "../src/errors.mjs";
import { regroupTopics } from "../src/topics/regroup.mjs";

const moved = { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } };
const applied = { status: "applied", mode: "join", topicsChanged: 1, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
const prepareMasksWithMiss = miss => async (tx, scope) => {
  assert.equal(tx.readOnly, true);
  assert.equal(tx.owner, scope.owner);
  return { async run(_tx, work) { return work(); }, isMiss: error => error === miss, clear() {}, close() {} };
};

for (const stalledStep of ["send", "apply"]) {
  test(`regroup refreshes outside the writer and retries a masked verdict miss in ${stalledStep}`, async () => {
    const miss = new CoreError("topic_index_moved");
    const scope = { owner: "owner", namespace: null };
    const fresh = { id: "fresh", title: "Fresh evidence", members: 1, parentIds: [], titleSources: [] };
    const existing = { id: "existing", title: "Existing evidence", members: 1, parentIds: ["room"], titleSources: [] };
    const island = { id: "room", title: "Workshop", topicIds: [existing.id], titleSources: [] };
    const snapshot = { indexRevision: 1, topics: [existing, fresh], islands: [island] };
    const trace = [];
    const diagnostics = [];
    const requests = [];
    let interfering = true;
    let writes = 0;
    let sent = 0;
    const placement = {
      catalog: () => assert.fail("Unexpected catalog read"),
      prepareRegroupMasks: prepareMasksWithMiss(miss),
      async regroupSnapshot(tx) {
        trace.push(tx.step + ":snapshot");
        if (interfering && stalledStep === "send" && tx.step === "send") throw miss;
        return structuredClone(snapshot);
      },
      async applyRegroup(tx) {
        assert.equal(tx.step, "apply");
        trace.push("apply:adapter");
        if (interfering && stalledStep === "apply") throw miss;
        writes++;
        fresh.parentIds = [island.id];
        island.topicIds.push(fresh.id);
        snapshot.indexRevision++;
        return { topicsChanged: 1, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
      },
    };
    const uow = {
      async run(_owner, { readOnly = false, pauseLock = false }, work) {
        const step = readOnly ? "read" : pauseLock ? "send" : "apply";
        trace.push(step + ":begin");
        try { return await work({ step, owner: scope.owner, readOnly }); }
        finally { trace.push(step + ":end"); }
      },
    };
    const run = newTopicIds => regroupTopics({ uow, scope, placement, newTopicIds, memories: {},
      gate: { async assertOpen() {} }, onDiagnostic: event => diagnostics.push(event),
      model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, request, { startSend }) {
        requests.push(request.input);
        return startSend(async () => {
          sent++;
          return { assignments: [{ t: request.input.topics[0].id, p: [request.input.islands[0].id] }], newIsland: null };
        });
      } },
    });

    const before = structuredClone(snapshot);
    assert.deepEqual(await run([fresh.id]), moved);
    assert.deepEqual(snapshot, before);
    assert.equal(writes, 0);
    assert.equal(sent, stalledStep === "apply" ? 1 : 0);
    const attempts = trace.flatMap((value, index) => value === stalledStep + ":begin" ? [index] : []);
    assert.equal(attempts.length, 3);
    for (const attempt of attempts) assert.equal(trace[attempt - 1], "read:end");
    assert.deepEqual(diagnostics, []);

    interfering = false;
    assert.deepEqual(await run(), applied);
    assert.equal(writes, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.deepEqual(fresh.parentIds, [island.id]);
    assert.deepEqual(diagnostics, []);
  });
}

test("a deferred full regroup can offer the same map on the next run", async () => {
  const miss = new CoreError("topic_index_moved");
  const scope = { owner: "full-owner", namespace: null };
  const topics = ["Kiln work", "Glaze work"].map(title => ({ id: title, title, members: 1, parentIds: [], titleSources: [] }));
  const snapshot = { indexRevision: 1, topics, islands: [] };
  const offered = [];
  const diagnostics = [];
  let invalidated = true;
  let attempts = 0;
  const options = {
    scope, memories: {},
    uow: { async run(owner, { readOnly = false }, work) { return work({ owner, readOnly }); } },
    placement: {
      catalog: () => assert.fail("Unexpected catalog read"),
      prepareRegroupMasks: prepareMasksWithMiss(miss),
      async regroupSnapshot() { return structuredClone(snapshot); },
      async applyRegroup() {
        attempts++;
        if (invalidated) throw miss;
        snapshot.indexRevision++;
        for (const topic of topics) topic.parentIds = ["studio"];
        snapshot.islands.push({ id: "studio", title: "Studio", topicIds: topics.map(({ id }) => id), titleSources: [] });
        return { topicsChanged: 2, islandsCreated: 1, islandsRenamed: 0, islandsDeleted: 0 };
      },
    },
    gate: { async assertOpen() {} },
    onDiagnostic: event => diagnostics.push(event),
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
      offered.push(input.topics);
      const ids = input.topics.map(({ id }) => id);
      return { islands: [{ i: null, n: "Studio", t: ids, h: ids.slice(0, 1) }] };
    } },
  };
  const before = structuredClone(snapshot);
  assert.deepEqual(await regroupTopics(options), { ...moved, mode: "full" });
  assert.equal(attempts, 3);
  assert.deepEqual(snapshot, before);
  assert.deepEqual(diagnostics, []);
  invalidated = false;
  assert.deepEqual(await regroupTopics(options), { ...applied, mode: "full", topicsChanged: 2, islandsCreated: 1 });
  assert.equal(offered.length, 2);
  assert.deepEqual(offered[0], offered[1]);
  assert.equal(attempts, 4);
});

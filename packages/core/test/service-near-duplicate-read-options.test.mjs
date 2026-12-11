import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, memory, serviceFake } from "./helpers/service-fake.mjs";

const source = { kind: "mcp", client: null, sessionId: null };
const embedding = { model: "fixture", vector: Float32Array.of(1, 0) };
const target = { ...memory("target", { text: "The delivery arrives on Wednesday." }), embedding };
const neighbor = { ...memory("neighbor", { text: "The parcel arrives on Friday." }),
  textHash: "sha256:" + "b".repeat(64), embedding };
const incoming = "The parcel arrives on Thursday.";

function setup() {
  const fake = serviceFake({ rows: [target, neighbor], writes: true, near: true,
    forgetting: { capabilities: { vectorSuppression: true } } });
  const { deps, storage, hooks } = fake;
  const policyReads = [];
  const readPolicy = storage.memories.readWritePolicy;
  hooks.nearDistance = row => row.id === neighbor.id ? 0.03 : undefined;
  storage.memories.readWritePolicy = async (...args) => {
    const result = await readPolicy(...args);
    policyReads.push({ arity: args.length, editId: args[5], options: args[6], result });
    return result;
  };
  return { ...fake, service: createMemoryService(deps), policyReads };
}

for (const relation of ["replaces", "contradicts"]) {
  test(`save with ${relation} reaches exact policy and rejects a selected near duplicate`, async () => {
    const { service, storage, policyReads, committed, mutations } = setup();
    storage.supersession = {};
    const { id, revision } = target;
    const ref = { id, expectedRevision: revision };
    const relations = relation === "replaces" ? { replaces: ref } : { contradicts: [ref] };
    let writeError;
    const run = storage.uow.run;
    storage.uow.run = (owner, options, body) => run(owner, options, async tx => {
      try {
        return await body(tx);
      } catch (error) {
        writeError = error;
        throw error;
      }
    });

    const before = committed(scope.owner);
    await assert.rejects(service.save(scope, incoming, source, "fact", { relations }), { code: "invalid_input" });
    assert.equal(writeError.constructor.name, "InvalidRelation");
    assert.equal(policyReads.length, 1);
    assert.equal(policyReads[0].arity, 5);
    assert.deepEqual(policyReads[0].result.matches[0].map(({ id, match }) => ({ id, match })),
      [{ id: neighbor.id, match: "near" }]);
    assert.deepEqual(mutations, []);
    assert.deepEqual(committed(scope.owner), before);
  });
}

test("normal save requests the approximate near read", async () => {
  const { service, policyReads } = setup();
  assert.equal((await service.save(scope, incoming, source)).status, "duplicate");
  assert.deepEqual(policyReads.map(read => read.options), [{ approximateNear: true }]);
});

test("forget opts into approximation for the similar count", async () => {
  const { service, storage, committed } = setup();
  const options = [];
  const findDuplicates = storage.memories.findDuplicates;
  storage.memories.findDuplicates = (...args) => {
    assert.deepEqual(args[2][0].embedding, embedding.vector);
    options.push(args[4]);
    return findDuplicates(...args);
  };
  assert.deepEqual(await service.forget(scope, target.id, source), { status: "forgotten", removedSimilar: 1 });
  assert.deepEqual(options, [{ approximateNear: true }]);
  assert.deepEqual(committed(scope.owner).rows.map(({ id }) => id), [neighbor.id]);
});

test("capture with items requests approximate near matching at finish", async () => {
  const { deps, storage, hooks } = serviceFake({ writes: true, capture: true });
  const selection = { client: "client", sessionId: "session", eventId: "event" };
  const messages = [{ id: "message", role: "user", content: incoming, occurredAtMs: 1 }];
  hooks.model = () => ({ items: [{ content: incoming, kind: "fact", confidence: 0.8, sourceIndices: [0] }] });
  const finish = storage.capture.finish;
  const options = [];
  storage.capture.finish = (...args) => {
    options.push(args[3]);
    return finish(...args);
  };

  const service = createMemoryService(deps);
  assert.deepEqual(await service.enqueueCapture(scope, { ...selection, messages }), { status: "accepted" });
  const result = await service.runCapture(scope, selection);
  assert.equal(result.status, "done");
  assert.equal(result.result.memories.length, 1);
  assert.deepEqual(options, [{ approximateNear: true }]);
});

test("correct and import keep their exact write-policy call shapes", async () => {
  const { service, policyReads } = setup();
  assert.equal((await service.correct(scope, target.id, target.revision, incoming, source)).status, "saved");
  assert.equal((await service.importMemories(scope, [{ text: "Order another roll of tape.", kind: "fact" }], source)).imported, 1);
  assert.deepEqual(policyReads.map(({ arity, editId, options }) => ({ arity, editId, options })), [
    { arity: 6, editId: target.id, options: undefined },
    { arity: 7, editId: undefined, options: { nearDuplicate: false } },
  ]);
});

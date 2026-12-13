import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { prepareMaskedWrite } from "../../core/src/service/writes.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

function openAdapter() {
  return createMemoryAdapter({ capabilities: { supersession: true, nearDuplicate: true } });
}

const scope = { owner: "mask-replaces-policy", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const input = "The supplier pickup is coordinated by supplier@example.com.";
const vector = new Float32Array([1, 0, 0]);

async function fixture(t, refusal) {
  const adapter = await openAdapter(t);
  const clock = assemblyClock();
  const maskedText = prepareMemoryText(input);
  const { before, query } = await prepareMaskedWrite(input, maskedText, null, clock.sha256Hex);
  assert.notEqual(maskedText, prepareCoreText(input));
  assert.ok(before, "expected a separate original-spelling query");
  assert.notEqual(before.textHash, query.textHash);

  let target;
  const observed = [];
  const storage = {
    ...adapter,
    memories: {
      ...adapter.memories,
      async readWritePolicy(tx, ownerScope, batch, ref, mode, editId, options) {
        const policy = await adapter.memories.readWritePolicy(tx, ownerScope, batch, ref, mode, editId, options);
        const hash = batch[0].textHash;
        if (!target || (hash !== before.textHash && hash !== query.textHash)) return policy;
        assert.deepEqual(policy.blockedPositions, []);
        assert.equal(policy.blockedSession, false);
        const lane = hash === before.textHash ? "original" : "masked";
        observed.push(lane);
        if (lane === "original") {
          assert.equal(batch[0].embedding, undefined);
          return policy;
        }
        assert.deepEqual(batch[0].embedding, vector);
        assert.ok(policy.matches[0].some(match =>
          match.kind === "stored" && match.match === "near" &&
          match.id === target.id && match.revision === target.revision));
        // Exercise the write-policy port after the real passage check has passed.
        if (refusal === "blockedPositions") return { ...policy, blockedPositions: [0] };
        if (refusal === "blockedSession") return { ...policy, blockedSession: true };
        return policy;
      },
    },
  };
  let now = 1_700_000_000_000;
  const service = createMemoryService({
    storage, config: {}, clock: { ...clock, nowMs: () => ++now },
    embedder: { model: "fixture", dimensions: vector.length,
      async embed(texts) { return texts.map(() => new Float32Array(vector)); } },
    gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 },
  });
  const forgotten = await service.save(scope, "The kiln contact is first@example.net.", source);
  assert.equal(forgotten.status, "saved");
  assert.equal((await service.forget(scope, forgotten.item.id, source,
    { expectedRevision: forgotten.item.revision })).status, "forgotten");

  const saved = await service.save(scope, "The workshop team handles supplier pickups.", source);
  assert.equal(saved.status, "saved");
  target = saved.item;
  const read = body => adapter.uow.run(scope.owner, { readOnly: true }, body);
  return {
    target,
    async save(replaces) {
      const relations = replaces ? { replaces: { id: target.id, expectedRevision: target.revision } } : undefined;
      const result = await service.save(scope, input, source, "fact", relations && { relations });
      assert.deepEqual(observed, ["original", "masked"], "both policy lanes must run");
      t.diagnostic("original and masked policy lanes ran");
      return result;
    },
    readTarget: () => read(tx => adapter.memories.get(tx, scope, target.id)),
    readRevision: () => read(tx => adapter.memories.indexRevision(tx)),
    readSupersession: () => read(tx => adapter.supersession.read(tx, scope, target.id)),
  };
}

for (const refusal of ["blockedPositions", "blockedSession"]) {
  test(`save with replaces preserves the masked policy's ${refusal} refusal`, async t => {
    const fixtureState = await fixture(t, refusal);
    const revision = await fixtureState.readRevision();
    const result = await fixtureState.save(true);
    assert.equal(result.status, "suppressed");
    assert.equal(await fixtureState.readRevision(), revision);
    assert.deepEqual(await fixtureState.readTarget(), fixtureState.target);
    assert.deepEqual(await fixtureState.readSupersession(), { supersededBy: null, supersedes: [] });
  });
}

test("save with replaces and maskable, non-forgotten text supersedes the near target", async t => {
  const fixtureState = await fixture(t);
  const result = await fixtureState.save(true);
  assert.equal(result.status, "saved");
  assert.notEqual(result.item.id, fixtureState.target.id);
  assert.equal(result.item.text, prepareMemoryText(input));
  assert.deepEqual(result.relations, { replaced: fixtureState.target.id, contradicts: [] });
  assert.equal((await fixtureState.readTarget()).historical, true);
  assert.equal((await fixtureState.readSupersession()).supersededBy, result.item.id);
});

test("save without replaces and maskable, non-forgotten text deduplicates to the near target", async t => {
  const fixtureState = await fixture(t);
  const result = await fixtureState.save(false);
  assert.equal(result.status, "duplicate");
  assert.equal(result.item.id, fixtureState.target.id);
  assert.equal((await fixtureState.readTarget()).historical, false);
  assert.deepEqual(await fixtureState.readSupersession(), { supersededBy: null, supersedes: [] });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "../../conformance/src/context-assembly-cases.mjs";
import { coreDigest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "fixture", namespace: null };
const candidate = prepareCoreText("Email: first@example.net");
const unrelated = "The kiln is inspected weekly.";
const office = "The office moved upstairs.";
const noCandidates = { status: "skipped", reason: "no_candidates" };

function vectorAt(distance) {
  const cosine = 1 - distance;
  return Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2));
}

async function fixture({ distance = 0.40, stage, original = false, includeUnrelated = true,
  target = "candidate", origin = "forget", unmarked = false, watchKeys = false, contradicts = false } = {}) {
  const adapter = createMemoryAdapter({ capabilities: {
    supersession: true, conflictEdges: true, semanticRetrieval: true, fingerprintKey: false,
  } });
  const clock = assemblyClock();
  const { subject, other } = await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    async function insert(text, vector, now) {
      return adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + (await coreDigest(text)).value, kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
      }, [], now);
    }
    await insert(target === "subject" ? office : candidate, vectorAt(distance), 1000);
    const other = includeUnrelated ? await insert(unrelated, vectorAt(0.52), 1001) : undefined;
    const subject = await insert(target === "subject" ? candidate : office, Float32Array.of(1, 0), 2000);
    return { subject, other };
  });
  let wroteFact = false;
  async function forget() {
    assert.equal(wroteFact, false);
    wroteFact = true;
    const text = original ? candidate : unmarked ? "An unrelated note." : prepareMemoryText("Email: second@example.org");
    let fact, incarnation;
    if (origin === "edit") {
      const old = { id: "edited", revision: 0, createdAtMs: 0, text, textHash: "sha256:" + (await coreDigest(text)).value };
      ({ fact, incarnation } = await predecessorFact(scope, old, null, clock, "edit"));
      assert.equal(fact.text.maskedSpans, 1);
    } else {
      fact = { ...scope, actionId: "forget", origin, kind: "text", mode: "exact",
        text: { digests: [await coreDigest(text)], ...(!original && !unmarked && { maskedSpans: 1 }) } };
      incarnation = await sha256Hex(factIncarnationBody(fact));
    }
    await adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.suppressions.writeFact(tx, fact, incarnation));
  }
  const requests = [];
  let serviceRunOpen = false;
  let writeRuns = 0;
  let conflictWrites = 0;
  let snapshots = 0;
  const keyCalls = [];
  const storage = { ...adapter,
    uow: { ...adapter.uow, async run(owner, options, work) {
      assert.equal(owner, scope.owner);
      assert.equal(serviceRunOpen, false);
      serviceRunOpen = true;
      if (!options.readOnly) writeRuns++;
      try { return await adapter.uow.run(owner, options, work); }
      finally { serviceRunOpen = false; }
    } },
    suppressions: { ...adapter.suppressions, async snapshot(tx, scope, options) {
      snapshots++;
      return adapter.suppressions.snapshot(tx, scope, options);
    } },
    conflicts: { ...adapter.conflicts, insert(...args) {
      conflictWrites++;
      return adapter.conflicts.insert(...args);
    } },
    keys: watchKeys ? {
      async userKey(owner) { keyCalls.push(["current", owner, serviceRunOpen]); return null; },
      async retainedDigesters(owner) { keyCalls.push(["retained", owner, serviceRunOpen]); return []; },
    } : adapter.keys,
  };
  let authorizations = 0;
  const service = createMemoryService({
    storage, config: {}, clock, tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 2, async embed() { assert.fail("Uses stored vectors"); } },
    gate: { async assertOpen(_owner, checkpoint) {
      if (checkpoint === "dispatch") authorizations++;
      if (checkpoint === stage && !wroteFact) await forget();
    } },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, request) {
      requests.push(request.input.candidates.map(({ index, content }) => ({ index, content })));
      if (stage === "provider") await forget();
      return { transitions: contradicts ? request.input.candidates.map(({ index }) => ({
        replacementIndex: 0, predecessorIndex: index, evidenceIndices: [0], statementKind: "lasting_single_value",
        changeStated: "stated", predecessorRemainder: "none", relation: "contradicts", valueChange: "changed",
        adoption: "explicit",
      })) : [] };
    } },
  });
  if (!stage) await forget();
  const result = await service.judgeRelations(scope, { id: subject.id, revision: subject.revision });
  assert.equal(wroteFact, true);
  const edges = await adapter.uow.run(scope.owner, { readOnly: true }, tx => adapter.conflicts.list(tx, scope, subject.id));
  return { result, requests, authorizations, writeRuns, conflictWrites, snapshots, keyCalls, edges, other };
}

for (const [distance, stage] of [[0.40, undefined], [0.50, undefined], [0.40, "pre-send"], [0.50, "dispatch"]]) {
  test(`masked-only candidate at distance ${distance} is removed ${stage ?? "at discovery"}`, async () => {
    const { result, requests, authorizations } = await fixture({ distance, stage });
    assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
    assert.equal(authorizations, stage === "dispatch" ? 2 : 1);
    assert.equal(result.status, "judged");
    assert.deepEqual(result.superseded, []);
    assert.deepEqual(result.contradicts, []);
    assert.equal(result.skipped, 0);
  });
}

test("original-text candidate is skipped", async () => {
  const { result, requests } = await fixture({ distance: 0.40, original: true, includeUnrelated: false });
  assert.deepEqual(requests, []);
  assert.deepEqual(result, noCandidates);
});

test("keys: discovery, both refreshes and commit resolve fingerprint keys outside their run", async () => {
  const { keyCalls, result } = await fixture({ watchKeys: true, contradicts: true });
  assert.deepEqual(keyCalls, Array.from({ length: 4 }, () => [
    ["current", scope.owner, false], ["retained", scope.owner, false],
  ]).flat());
  assert.equal(result.contradicts.length, 1);
});

test("snapshot: unmarked facts need no full snapshot", async () => {
  const { result, requests, snapshots } = await fixture({ unmarked: true });
  assert.equal(result.status, "judged");
  assert.deepEqual(requests, [[{ index: 0, content: candidate }, { index: 1, content: unrelated }]]);
  assert.equal(snapshots, 0);
});

test("snapshot control: marked facts still filter", async () => {
  const { requests, snapshots } = await fixture({ contradicts: true });
  assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
  assert.equal(snapshots, 4);
});

test("origins: a marked edit fact removes a masked-only candidate", async () => {
  const { requests, result } = await fixture({ origin: "edit" });
  assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
  assert.equal(result.skipped, 0);
});

test("regular: the last candidate is removed at the dispatch refresh", async () => {
  const { result, requests, authorizations, writeRuns } = await fixture({ stage: "dispatch", includeUnrelated: false });
  assert.deepEqual(result, noCandidates);
  assert.deepEqual(requests, []);
  assert.equal(authorizations, 1);
  assert.equal(writeRuns, 0);
});

test("regular: a fact during the provider call silently drops only the masked predecessor's verdict", async () => {
  const { result, requests, edges, other } = await fixture({ stage: "provider", contradicts: true });
  assert.deepEqual(requests, [[{ index: 0, content: candidate }, { index: 1, content: unrelated }]]);
  assert.equal(result.status, "judged");
  assert.deepEqual(result.contradicts, [other.id]);
  assert.deepEqual(result.superseded, []);
  assert.equal(result.skipped, 0);
  assert.deepEqual(edges.map(({ memoryId }) => memoryId), [other.id]);
});

for (const [description, stage, origin] of [
  ["during discovery", undefined, "edit"],
  ["at the pre-authorization refresh", "pre-send", "forget"],
  ["at the post-authorization refresh", "dispatch", "forget"],
]) {
  test(`subject: a masked-only subject is withheld ${description}`, async () => {
    const { result, requests, writeRuns, authorizations } = await fixture({ target: "subject", stage, origin });
    assert.deepEqual(result, noCandidates);
    assert.deepEqual(requests, []);
    assert.equal(writeRuns, 0);
    assert.equal(authorizations, stage === "dispatch" ? 1 : 0);
  });
}

test("subject: an original-text match still skips as stale", async () => {
  const { result, requests, writeRuns } = await fixture({ target: "subject", original: true });
  assert.deepEqual(result, { status: "skipped", reason: "stale" });
  assert.deepEqual(requests, []);
  assert.equal(writeRuns, 0);
});

for (const [description, original] of [["masked-only", false], ["original-text", true]]) {
  test(`subject: a ${description} forget during the provider call is stale without writes`, async () => {
    const { result, requests, writeRuns, conflictWrites, edges } = await fixture({
      target: "subject", stage: "provider", original, contradicts: true,
    });
    assert.deepEqual(requests, [[{ index: 0, content: office }, { index: 1, content: unrelated }]]);
    assert.deepEqual(result, { status: "skipped", reason: "stale" });
    assert.deepEqual(edges, []);
    assert.equal(conflictWrites, 0);
    assert.equal(writeRuns, 1, "the commit check opens a write-capable run");
  });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "../../conformance/src/context-assembly-cases.mjs";
import { coreDigest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "fixture", namespace: null };
const candidate = prepareCoreText("Email: first@example.net");
const unrelated = "The kiln is inspected weekly.";

function vectorAt(distance) {
  const cosine = 1 - distance;
  return Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2));
}

async function fixture({ distance, stage, original = false, includeUnrelated = true }) {
  const storage = createMemoryAdapter({ capabilities: {
    supersession: true, conflictEdges: true, semanticRetrieval: true, fingerprintKey: false,
  } });
  const { id, revision } = await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    async function insert(text, vector, now) {
      return storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + (await coreDigest(text)).value, kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
      }, [], now);
    }
    await insert(candidate, vectorAt(distance), 1000);
    if (includeUnrelated) await insert(unrelated, vectorAt(0.52), 1001);
    return insert("The office moved upstairs.", Float32Array.of(1, 0), 2000);
  });
  let wroteFact = false;
  async function forget() {
    assert.equal(wroteFact, false);
    wroteFact = true;
    const digest = await coreDigest(original ? candidate : prepareMemoryText("Email: second@example.org"));
    const fact = { ...scope, actionId: "forget", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [digest], ...(original ? {} : { maskedSpans: 1 }) } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.suppressions.writeFact(tx, fact, incarnation));
  }
  const requests = [];
  let authorizations = 0;
  const service = createMemoryService({
    storage, config: {}, clock: assemblyClock(), tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 2, async embed() { assert.fail("Uses stored vectors"); } },
    gate: { async assertOpen(_owner, checkpoint) {
      if (checkpoint === "dispatch") authorizations++;
      if (checkpoint === stage && !wroteFact) await forget();
    } },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, request) {
      requests.push(request.input.candidates.map(({ index, content }) => ({ index, content })));
      return { transitions: [] };
    } },
  });
  if (!stage) await forget();
  const result = await service.judgeRelations(scope, { id, revision });
  assert.equal(wroteFact, true);
  return { result, requests, authorizations };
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
  assert.deepEqual(result, { status: "skipped", reason: "no_candidates" });
});

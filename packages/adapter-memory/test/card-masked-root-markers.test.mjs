import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const rootScope = { owner: "owner", namespace: "project\0root" };
const forkScope = { ...rootScope, namespace: "project\0fork" };
const turn = {
  id: "turn", role: "user", occurredAtMs: 1,
  content: "Kiln guide\nThe kiln contact is fixture@example.net.",
};
const root = { client: "fixture", sessionId: "root", messageId: turn.id };
const fork = { ...root, sessionId: "fork" };
const readSet = { owner: forkScope.owner, namespaces: [forkScope.namespace], accessGenerations: [1] };

async function setup(cardSource) {
  const storage = createMemoryAdapter({
    capabilities: { documentCards: true, rawArchive: true, contextRead: true, rationaleEdges: false,
      fingerprintKey: false, embeddingRequiredOnInsert: false },
    now: () => 100_000,
  });
  const api = createMemoryService({ storage, clock: assemblyClock(), config: {},
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly,
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 } });
  const write = work => storage.uow.run(rootScope.owner, { pauseLock: true }, work);
  const read = work => storage.uow.run(forkScope.owner, { readOnly: true }, work);
  const event = async (scope, address, eventId, content) => ({
    ...address, scope, eventId, payloadDigest: await sha256Hex(content),
  });
  const rootEvent = await event(rootScope, root, "root", turn.content);
  const forkEvent = await event(forkScope, fork, "fork", turn.content);
  await write(async tx => {
    assert.deepEqual(await storage.raw.archive(tx, rootEvent, [turn]), { archived: 1 });
    await storage.raw.recordLineage(tx, rootEvent, [turn]);
    assert.deepEqual(await storage.raw.archive(tx, forkEvent, [turn]), { archived: 1 });
  });

  const body = "The kiln is inspected every Monday.";
  const source = cardSource(body);
  const { card } = await buildDocumentCard(turn, { scope: forkScope, client: fork.client,
    canonicalSessionKey: fork.sessionId });
  assert.ok(card);
  const id = source.origin === "router" ? card.id : "kiln-card";
  const record = {
    id, scope: forkScope, title: "Kiln inspections", body, contentHash: await sha256Hex(body),
    sourceMemories: [], stale: [], ...source,
  };
  assert.equal((await write(tx => storage.documentCards.put(tx, forkScope, record))).status, "inserted");
  const ref = { id, type: "card", namespace: forkScope.namespace };
  return {
    body,
    get: () => api.readCard(forkScope, id),
    evidence: () => api.fetchEvidence(readSet, { intent: "current",
      refs: [{ id, type: "card", scope: forkScope, revision: 1, bodyRevision: 1 }] }),
    inputs: () => read(tx => storage.documentCards.visibilityInputs(tx, forkScope, [ref])),
    hasMaskFacts: () => read(tx => storage.documentCards.hasMaskedCardFacts(tx, forkScope, [ref])),
    seedMask: async (scope, maskedText) => storage.harness.seedFact(scope.owner, {
      ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await hostedV1Digest(maskedText)], maskedSpans: 1 },
    }),
    conflict: async () => {
      const replay = { ...turn, content: "Different wording for the same turn." };
      const key = await event(rootScope, root, "replay", replay.content);
      return write(tx => storage.raw.archive(tx, key, [replay]));
    },
  };
}

test("a masked read withholds a card bound to a sentence whose exact Raw root has a replay marker", async () => {
  const f = await setup(body => ({
    origin: "manual", date: null, sourceMessage: null,
    sentences: [{ start: 0, end: body.length, source: fork }],
  }));
  await f.seedMask(forkScope, "An unrelated contact is [REDACTED].");
  assert.equal(await f.hasMaskFacts(), true);
  assert.equal((await f.get()).card?.body, f.body);
  assert.equal((await f.evidence()).items[0]?.body, f.body);

  assert.deepEqual(await f.conflict(), { archived: 0 });
  assert.equal((await f.get()).status, "not_found", "the exact root marker must withhold the sentence-backed card");
  await assert.rejects(f.evidence(), { code: "evidence_unavailable" });
});

test("an unmarked Raw root still withholds a card when its source matches a masked fact", async () => {
  const f = await setup(() => ({ origin: "router", date: 1, sourceMessage: fork, sentences: [] }));
  assert.equal((await f.get()).card?.body, f.body);
  assert.equal((await f.evidence()).items[0]?.body, f.body);
  await f.seedMask(rootScope, "Kiln guide\nThe kiln contact is [REDACTED].");
  assert.equal(await f.hasMaskFacts(), true);

  const [input] = await f.inputs();
  assert.equal(input?.sourceWithheld, false);
  assert.equal(await input?.sourceDisposition?.(), "masked-only", "the clean root's Raw text must reach the masked check");
  assert.equal((await f.get()).status, "not_found");
  await assert.rejects(f.evidence(), { code: "evidence_unavailable" });
});

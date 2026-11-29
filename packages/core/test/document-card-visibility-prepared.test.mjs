import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, legacyExactMac, passageShingles, userFingerprintKey } from "../src/index.mjs";
import { coreFingerprintLabels } from "../src/privacy/fingerprint.mjs";
import {
  buildDocumentCard, createDocumentCardFingerprintCache, documentCardVisible, prepareDocumentCardVisibility,
} from "../src/routing/index.mjs";

const scope = { owner: "sample-owner", namespace: null };
const labels = Object.freeze({
  keyIdDomain: "hosted-key", legacyExactPrefix: "hosted-exact:", shingleKeyPrefix: "hosted-shingles:",
});
const secret = "synthetic fingerprint material";
const fingerprintKey = await userFingerprintKey(secret, scope.owner, coreFingerprintLabels);
const rotatedKey = await userFingerprintKey("rotated synthetic material", scope.owner, coreFingerprintLabels);
const legacyKey = await userFingerprintKey(secret, scope.owner, labels);
const legacyFingerprint = { key: legacyKey, labels };
const visible = { visible: true, reason: null };
const withheld = { visible: false, reason: "text_withheld" };
const uncertain = { visible: false, reason: "uncertain" };
const reference = "abcdefgh";
const body = "abcdefgh for an example";
const card = { id: "sample-card", scope, origin: "manual", sourceMessage: null, sourceMemories: [], title: null, body };
const request = { requestedScope: scope, textFacts: [], fingerprintKey };
const inputWith = (changes = {}) => ({ ...request, memoryStates: new Map(), card, ...changes });
const fact = (text, mode = "exact") => ({ ...scope, actionId: "forget", kind: "text", origin: "forget", mode, text });
const exact = async (text, key = fingerprintKey) => fact({ digests: [await coreDigest(text, key)] });
const legacyDigest = async (text, key = legacyKey, domains = labels) => ({
  alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id, value: await legacyExactMac(text, key, domains),
});

test("prepared visibility matches ordinary visibility across card, fact and citation states", async () => {
  const sourceMessage = { client: "sample-client", sessionId: "sample-session", messageId: "sample-message" };
  const canonicalSessionKey = "sample-lineage";
  const routed = await buildDocumentCard({ id: sourceMessage.messageId, role: "user", content: body },
    { scope, client: sourceMessage.client, canonicalSessionKey });

  const coreExact = await exact(body);
  const legacyExact = fact({ digests: [await legacyDigest(body)] });
  const coreShingles = await passageShingles(reference, fingerprintKey, coreFingerprintLabels);
  const coreContainment = fact({
    digests: [await coreDigest(reference, fingerprintKey)], keyId: fingerprintKey.id, shingles: coreShingles,
  }, "full");
  const legacyShingles = await passageShingles(reference, legacyKey, labels);
  const legacyContainment = fact({
    digests: [await legacyDigest(reference)], keyId: legacyKey.id, shingles: legacyShingles,
  }, "full");
  const duplicateShingles = fact({
    ...coreContainment.text, shingles: [...coreShingles, coreShingles[0]],
  }, "full");
  const scenarios = [
    ["empty", {}],
    ["core exact", { textFacts: [coreExact] }],
    ["core containment", { textFacts: [coreContainment] }],
    ["duplicate reference shingle", { textFacts: [duplicateShingles] }],
    ["legacy exact", { textFacts: [legacyExact], legacyFingerprint }],
    ["legacy absent", { textFacts: [legacyExact] }],
    ["legacy rotated", { textFacts: [legacyExact], legacyFingerprint: {
      key: await userFingerprintKey("rotated synthetic material", scope.owner, labels), labels,
    } }],
    ["legacy malformed", { textFacts: [legacyExact], legacyFingerprint: { key: legacyKey, labels: { ...labels } } }],
    ...[0.59, 0.6, 0.61, 0].map(containmentThreshold =>
      ["legacy containment " + containmentThreshold, { textFacts: [legacyContainment], legacyFingerprint, containmentThreshold }]),
    ["mixed domain", { textFacts: [fact({ digests: [...coreExact.text.digests, ...legacyExact.text.digests] })],
      legacyFingerprint }],
    ["mixed domain without legacy", { textFacts: [fact({ digests: [...coreExact.text.digests, ...legacyExact.text.digests] })] }],
    ["mixed keyed and unkeyed aliases", { textFacts: [fact({ digests: [await coreDigest(body), ...legacyExact.text.digests] })] }],
    ["malformed", { textFacts: [{ ...coreExact, text: { digests: [] } }] }],
    ["invalid match snapshot", { textFacts: [{ ...coreExact, text: Object.create(coreExact.text) }] }],
    ["sparse", { textFacts: Array(1) }],
    ["missing", { textFacts: undefined }],
    ["key mismatch", { textFacts: [coreExact], fingerprintKey: rotatedKey }],
    ["other owner", { textFacts: [{ ...coreExact, owner: "another-owner" }] }],
    ["other namespace", { textFacts: [{ ...coreExact, namespace: "another-namespace" }] }],
  ];
  const citation = { id: "sample-memory", revision: 1 };
  const states = [
    ["unlinked", [], []],
    ["visible", [citation], [[citation.id, { status: "visible", revision: 1, correctedRevisions: [] }]]],
    ["missing", [citation], []],
    ["forgotten", [citation], [[citation.id, { status: "forgotten" }]]],
    ["suppressed", [citation], [[citation.id, { status: "suppressed" }]]],
    ["unknown", [citation], [[citation.id, { status: "unknown" }]]],
    ["corrected", [citation], [[citation.id, { status: "visible", revision: 2, correctedRevisions: [1] }]]],
    ["historical", [citation], [[citation.id, { status: "historical", revision: 2, correctedRevisions: [] }]]],
  ];
  const fingerprints = createDocumentCardFingerprintCache();
  for (const [scenario, fields] of scenarios) {
    const shared = { ...request, ...fields };
    const prepared = prepareDocumentCardVisibility(shared);
    assert(Object.isFrozen(prepared));
    for (const origin of ["import", "manual", "router"]) {
      for (const title of [null, body]) {
        for (const text of ["abcde unrelated", "abcdef unrelated", "abcdefg unrelated", body]) {
          for (const [status, sourceMemories, entries] of states) {
            const example = { ...card, origin, title, body: text, sourceMemories };
            if (origin === "router") Object.assign(example, { id: routed.card.id, sourceMessage, canonicalSessionKey });
            const cardInput = { card: example, sourceWithheld: false, memoryStates: new Map(entries) };
            for (const definiteOnly of [false, true]) {
              assert.deepEqual(await prepared.visible(cardInput, { definiteOnly, fingerprints }),
                await documentCardVisible({ ...shared, ...cardInput }, { definiteOnly }),
                JSON.stringify([scenario, origin, title, text, status, definiteOnly]));
            }
          }
        }
      }
    }
  }
  for (const [text, expected] of [["abcde unrelated", visible], ["abcdef unrelated", withheld], ["abcdefg unrelated", withheld]]) {
    assert.deepEqual(await documentCardVisible(inputWith({ textFacts: [coreContainment], card: { ...card, body: text } })), expected);
  }
});

test("prepared facts are bound to the request that supplied them", async () => {
  const textFacts = [await exact(body)];
  const input = inputWith({ textFacts });
  const prepared = prepareDocumentCardVisibility(request);
  for (const definiteOnly of [false, true]) {
    assert.deepEqual(await documentCardVisible(input, { definiteOnly }), withheld);
    assert.deepEqual(await prepared.visible({ card: input.card, memoryStates: input.memoryStates }, { definiteOnly }), visible);
  }
});

test("preparation preserves the verdict when only one mode can read the evidence", async () => {
  const digests = [await coreDigest("unrelated", fingerprintKey)];
  Object.defineProperty(digests, "filter", { value() { throw new TypeError("Unusable filter"); } });
  const input = inputWith({ textFacts: [fact({ digests })] });
  const prepared = prepareDocumentCardVisibility(input);
  const { card, memoryStates } = input;
  assert.deepEqual(await documentCardVisible(input), visible);
  assert.deepEqual(await prepared.visible({ card, memoryStates }, { definiteOnly: true }), visible);

  const unreadableThreshold = { ...inputWith(), get containmentThreshold() { throw new TypeError("Unusable threshold"); } };
  assert.deepEqual(await prepareDocumentCardVisibility(unreadableThreshold).visible({ card, memoryStates }), visible);
});

test("fingerprint memo isolates key IDs and signing keys in both fingerprint kinds", async () => {
  const otherOwner = "another-owner";
  for (const kind of ["core", "legacy"]) {
    const domains = kind === "core" ? coreFingerprintLabels : labels;
    const first = kind === "core" ? fingerprintKey : legacyKey;
    const sameId = await userFingerprintKey(secret, otherOwner, domains);
    assert.equal(sameId.id, first.id);
    for (const second of [sameId, { ...first, id: rotatedKey.id }]) {
      const fingerprints = createDocumentCardFingerprintCache();
      const seed = kind === "core" ? {
        fingerprintKey: first, textFacts: [await exact("unrelated", first)],
      } : {
        legacyFingerprint: { key: first, labels }, textFacts: [fact({ digests: [await legacyDigest("unrelated", first)] })],
      };
      const target = kind === "core" ? {
        fingerprintKey: second, textFacts: [await exact(body, second)],
      } : {
        legacyFingerprint: { key: second, labels }, textFacts: [fact({ digests: [await legacyDigest(body, second)] })],
      };
      assert.deepEqual(await documentCardVisible(inputWith(seed), { fingerprints }), visible);
      assert.deepEqual(await documentCardVisible(inputWith(target), { fingerprints, definiteOnly: true }), withheld,
        kind + (second.id === first.id ? " signing key" : " key ID"));
    }
  }
});

test("one memo handles title and body in both definiteOnly modes across a forget", async () => {
  const fingerprints = createDocumentCardFingerprintCache();
  const check = (input, definiteOnly) => prepareDocumentCardVisibility(input).visible({
    card: input.card, memoryStates: input.memoryStates,
  }, { definiteOnly, fingerprints });
  const input = inputWith({ textFacts: [await exact("unrelated")] });
  assert.deepEqual(await check(input, false), visible);
  const ambiguous = { ...input, textFacts: [await exact(body, rotatedKey)] };
  assert.deepEqual(await check(ambiguous, false), withheld);
  assert.deepEqual(await check(ambiguous, true), uncertain);
  const missingLegacyKey = { ...input, textFacts: [fact({ digests: [await legacyDigest(body)] })] };
  assert.deepEqual(await check(missingLegacyKey, false), withheld);
  assert.deepEqual(await check(missingLegacyKey, true), uncertain);
  const newFacts = [...input.textFacts, await exact(body)];
  const nextListing = { ...input, textFacts: newFacts };
  const titleMatch = { ...card, id: "title-card", title: card.body, body: "other card body" };
  const bodyMiss = { ...titleMatch, title: null };
  for (const definiteOnly of [false, true]) {
    assert.deepEqual(await check(nextListing, definiteOnly), withheld);
    assert.deepEqual(await check({ ...nextListing, card: titleMatch }, definiteOnly), withheld);
    assert.deepEqual(await check({ ...nextListing, card: bodyMiss }, definiteOnly), visible);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { factBody, factHidesRow, factIncarnationBody, validateSuppressionFact } from "../src/index.mjs";
import { textDigestTuple } from "../src/suppression-fact.mjs";

const scope = { owner: "owner", namespace: null };
const digests = [
  { alg: "sha256", value: "b".repeat(64), pipeline: "core", redactionVersion: 2, keyId: null },
  { alg: "sha256", value: "a".repeat(64), pipeline: "hosted-v1", redactionVersion: 1, keyId: null },
];
const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "action", text: { digests } };
const aliases = Object.fromEntries(digests.map((d, i) => [textDigestTuple(d), i + 1]));
const annotate = preimageByteLengths => ({ ...fact, text: { ...fact.text, preimageByteLengths } });
const readSuppressionFact = stored => validateSuppressionFact(stored, { preimageByteLengths: "read" });

test("per-alias byte lengths round-trip outside the incarnation and digest order", () => {
  const metadata = { version: 1, aliases, attested: true };
  const annotated = validateSuppressionFact(annotate(metadata));
  const decoded = readSuppressionFact({ ...JSON.parse(factBody(annotated)), ...scope, actionId: fact.actionId });
  assert.deepEqual(decoded.text.preimageByteLengths, metadata);
  assert.deepEqual(decoded.text.digests, [...digests].reverse());
  assert.equal(factIncarnationBody(annotated), factIncarnationBody(fact));
  assert.equal(factIncarnationBody(fact), factBody(fact));
  assert.equal(readSuppressionFact(fact), fact);
});

test("invalid length metadata is rejected at validation and ignored when reading stored facts", () => {
  const [first, second] = Object.keys(aliases);
  for (const invalid of [undefined, null, { version: 2, aliases }, { version: 1, aliases, other: 1 },
    { version: 1, aliases, attested: false }, { version: 1, aliases: { [first]: 1 } },
    { version: 1, aliases: { ...aliases, extra: 1 } }, { version: 1, aliases: { [first]: 1, extra: 2 } },
    ...[0, -1, 1.5, "1", Infinity, Number.MAX_SAFE_INTEGER + 1].map(value =>
      ({ version: 1, aliases: { ...aliases, [first]: value } })),
    { version: 1, aliases: { [first]: 1, get [second]() { assert.fail("accessor invoked"); } } },
  ]) {
    assert.throws(() => validateSuppressionFact(annotate(invalid)), { code: "invalid_input" });
    assert.deepEqual(readSuppressionFact(annotate(invalid)), fact);
    assert.throws(() => readSuppressionFact({ ...annotate(invalid), mode: "unknown" }), { code: "invalid_input" });
  }
});

test("row matching projects the same evidence with or without length metadata", () => {
  const verdict = fact => factHidesRow({ fact }, { type: "raw", scope, digests: [digests[0]] });
  assert.equal(verdict(fact), true);
  assert.equal(verdict(annotate({ version: 1, aliases })), true);
  assert.equal(verdict(annotate({ version: 1, aliases: {} })), true);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { coreDigest, coreFingerprintLabels, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { forgetPassageMatcher, readTimeMaskedPassageWithholding } from "../../core/src/privacy/legacy-passages.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";

export async function markerCacheFixture(scope, actionId = "forget", label = "The office contact is") {
  const raw = `${label} new@example.org.`;
  const text = { digests: [await coreDigest(`${label} [REDACTED].`)] };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId, text };
  const marked = { ...fact, text: { ...text, maskedSpans: 1, bracketGrams: 4, exactAnchors: 0 } };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  assert.equal(factIncarnationBody(fact), factIncarnationBody(marked));
  assert.equal(forgetPassageMatcher(scope, [marked])(raw), false);
  return { fact, marked, incarnation, raw };
}

export async function checkMarkerEnrichmentCache({ uow, suppressions }, scope, readVersion = async () => null) {
  const { fact, marked, incarnation, raw } = await markerCacheFixture(scope);
  const fingerprintKey = await userFingerprintKey("cache fixture signing key", scope.owner, coreFingerprintLabels);
  const write = input => uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, input, incarnation));
  const read = async () => uow.run(scope.owner, { readOnly: true }, async tx => ({
    epoch: await suppressions.epoch(tx, scope.owner),
    version: await readVersion(tx),
    stored: (await suppressions.snapshot(tx, scope, {})).passages[0],
  }));
  const key = epoch => JSON.stringify([String(epoch), fingerprintKey.id]);
  const verdict = ({ fact }) => readTimeMaskedPassageWithholding(scope, [fact], { fingerprintKey })(raw)
    ? "withheld" : "visible";

  const first = await write(fact);
  assert.equal(first.created, true);
  const before = await read();
  assert.equal(before.epoch, first.epoch);
  assert.equal(before.stored.fact.text.maskedSpans, undefined);
  const cache = new Map([[key(before.epoch), verdict(before.stored)]]);
  assert.equal(cache.get(key(before.epoch)), "visible");

  assert.deepEqual(await write(marked), { ...first, created: false });
  const after = await read();
  assert.ok(after.epoch > before.epoch);
  assert.equal(cache.has(key(after.epoch)), false);
  assert.equal(verdict(after.stored), "withheld");
  for (const field of ["epoch", "factId", "incarnation", "createdAtMs"]) {
    assert.equal(after.stored[field], before.stored[field]);
  }
  for (const field of ["maskedSpans", "bracketGrams", "exactAnchors"]) {
    assert.equal(after.stored.fact.text[field], marked.text[field]);
  }

  assert.deepEqual(await write(marked), { ...first, created: false });
  assert.deepEqual(await read(), after);
  return { before: before.version, after: after.version };
}

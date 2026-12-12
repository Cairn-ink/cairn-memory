import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { coreDigest, factIncarnationBody } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";

test("memory enriches a same-incarnation text fact and preserves the fields in snapshots and seed writes", async t => {
  const { raw, uow, suppressions, harness } = createMemoryAdapter({ capabilities: { rawArchive: true } });
  const scope = { owner: "fixture", namespace: null };
  const text = { digests: [await coreDigest("Contact [REDACTED].")] };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget", text };
  const metadata = { maskedSpans: 1, bracketGrams: 4, exactAnchors: 5 };
  const marked = { ...fact, text: { ...text, ...metadata } };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  const write = input => uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, input, incarnation));
  const snapshot = async candidates =>
    (await uow.run(scope.owner, { readOnly: true }, tx => suppressions.snapshot(tx, scope, candidates))).passages;
  const first = await write(fact);
  assert.equal(first.created, true);
  assert.deepEqual((await snapshot({}))[0].fact.text, text);
  assert.deepEqual(await write(marked), { ...first, created: false });
  assert.deepEqual(await write(fact), { ...first, created: false });
  const withPassages = { passages: [{ ...text, keyId: null, shingles: null }] };
  for (const result of [await snapshot({}), await snapshot(withPassages), (await harness.dump())[0].facts]) {
    assert.equal(result.length, 1);
    assert.deepEqual(result[0].fact.text, marked.text);
  }
  await harness.seedFact(scope.owner, marked);
  const stored = (await snapshot({}))[0];
  assert.deepEqual(stored.fact.text, marked.text);

  const clone = globalThis.structuredClone;
  const copies = [];
  t.mock.method(globalThis, "structuredClone", (input, ...options) => {
    const result = clone(input, ...options);
    if (input?.kind === "text" && input.actionId === fact.actionId) copies.push(result.text);
    return result;
  });
  assert.deepEqual(await uow.run(scope.owner, {}, tx => raw.purgeWithheld(tx, scope, [stored])),
    { rawDeleted: 0, ledgerBlanked: 0 });
  assert.ok(copies.some(copy => Object.keys(metadata).every(field => copy[field] === metadata[field])));
  const fresh = { ...marked, actionId: "fresh", text: { ...marked.text, digests: [await coreDigest("Fresh [REDACTED].")] } };
  const freshIncarnation = createHash("sha256").update(factIncarnationBody(fresh)).digest("hex");
  assert.equal((await uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, fresh, freshIncarnation))).created, true);
  assert.deepEqual((await snapshot({})).find(({ fact }) => fact.actionId === "fresh").fact.text, fresh.text);
});

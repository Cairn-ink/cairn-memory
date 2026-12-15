import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest, factIncarnationBody } from "@cairn-ink/core";
import { planSafety } from "../src/migrate/safety.mjs";
import { factSlot, readFacts } from "../src/suppressions.mjs";
import { fixture, sha256, testAccess } from "./storage-fixtures.mjs";

test("SQLite keeps mask comparison fields on insert, enrichment, and projection", async t => {
  const opened = await fixture();
  const { adapter, close } = opened;
  t.after(close);
  const scope = { owner: "fixture", namespace: null };
  const text = { digests: [await coreDigest("Contact [REDACTED].")] };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget", text };
  const marked = { ...fact, text: { ...text, maskedSpans: 1, bracketGrams: 4, exactAnchors: 0 } };
  const incarnation = sha256(factIncarnationBody(fact));
  const write = input => adapter.uow.run(scope.owner, {}, tx => adapter.suppressions.writeFact(tx, input, incarnation));
  const snapshot = async candidates =>
    (await adapter.uow.run(scope.owner, { readOnly: true }, tx => adapter.suppressions.snapshot(tx, scope, candidates))).passages;
  assert.equal(factSlot(fact), factSlot(marked));
  const first = await write(fact);
  assert.equal(first.created, true);
  assert.equal((await snapshot({}))[0].fact.text.maskedSpans, undefined);
  assert.deepEqual(await write(marked), { ...first, created: false });
  assert.deepEqual(await write(fact), { ...first, created: false });
  assert.deepEqual((await snapshot({}))[0].fact.text, marked.text);
  assert.deepEqual((await testAccess(opened, scope, {}, db => readFacts(db, scope)))[0].fact.text, marked.text);
  assert.deepEqual((await snapshot({ passages: [{ ...text, shingles: null, keyId: null }] }))[0].fact.text, marked.text);
  const fresh = { ...marked, actionId: "fresh", text: { ...marked.text, digests: [await coreDigest("Fresh [REDACTED].")] } };
  const freshIncarnation = sha256(factIncarnationBody(fresh));
  assert.equal((await adapter.uow.run(scope.owner, {}, tx => adapter.suppressions.writeFact(tx, fresh, freshIncarnation))).created, true);
  assert.deepEqual((await snapshot({})).find(({ fact }) => fact.actionId === "fresh").fact.text, fresh.text);
});

test("migrated legacy identity facts carry no text comparison fields", () => {
  const scope = { owner: "fixture", namespace: null };
  const row = { kind: "memory", scope: "personal", owner_id: scope.owner, project_id: null,
    stable_key: "memory", match_mode: "incarnation", evidence_origin: "canonical-tombstone",
    epoch_hi: 0n, epoch_lo: 1n, fact_id: "fact", action_id: "action", reason: "user_forget",
    recorded_at: "2026-01-01T00:00:00Z" };
  const plan = planSafety({ safety: { facts: [row] } }, () => scope,
    input => JSON.stringify(input, (_, value) => typeof value === "bigint" ? value.toString() : value));
  assert.deepEqual(JSON.parse(plan.facts[0].at(-1)), {
    kind: "identity", memoryId: "memory", namespace: null, origin: "backfill",
  });
});

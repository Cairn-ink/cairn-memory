import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { buildFactStorage, factSlot } from "../src/facts.mjs";
import { createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const digest = { alg: "hmac", value: "a".repeat(64), pipeline: "core", redactionVersion: 3, keyId: "domain" };
const base = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "action", text: { digests: [digest] } };
const marked = { ...base, text: { ...base.text, maskedSpans: 1, bracketGrams: 4, exactAnchors: 0 } };

test("Postgres labels known digests without changing their mask bounds", async () => {
  const stored = await buildFactStorage(marked);
  assert.equal(stored.slot, factSlot(base));
  assert.deepEqual(JSON.parse(stored.body).text, { ...marked.text, digests: [{ ...digest, label: "core" }] });
  assert.equal(factIncarnationBody(marked), factIncarnationBody(base));
});

test("Postgres enriches the JSON body on a same-incarnation retry", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const store = createPostgresSuppressionStore();
  const { run } = createPostgresUnitOfWork(source);
  const incarnation = createHash("sha256").update(factIncarnationBody(base)).digest("hex");
  const write = fact => run(scope.owner, {}, tx => store.writeFact(tx, fact, incarnation));
  const snapshot = () => run(scope.owner, { readOnly: true }, tx => store.snapshot(tx, scope, {}));
  const first = await write(base);
  assert.equal(first.created, true);
  assert.equal((await snapshot()).passages[0].fact.text.maskedSpans, undefined);
  assert.deepEqual(await write(marked), { ...first, created: false });
  assert.deepEqual(await write(base), { ...first, created: false });
  assert.deepEqual((await snapshot()).passages[0].fact.text, { ...marked.text, digests: [{ ...digest, label: "core" }] });
  const freshDigest = { ...digest, value: "b".repeat(64) };
  const fresh = { ...marked, actionId: "fresh", text: { ...marked.text, digests: [freshDigest] } };
  const freshIncarnation = createHash("sha256").update(factIncarnationBody(fresh)).digest("hex");
  assert.equal((await run(scope.owner, {}, tx => store.writeFact(tx, fresh, freshIncarnation))).created, true);
  assert.deepEqual((await snapshot()).passages.find(({ fact }) => fact.actionId === "fresh").fact.text,
    { ...fresh.text, digests: [{ ...freshDigest, label: "core" }] });
});

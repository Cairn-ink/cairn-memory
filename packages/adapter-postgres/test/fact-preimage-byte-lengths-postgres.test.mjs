import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { factIncarnationBody, textDigestTuple } from "../../core/src/suppression-fact.mjs";
import { factSlot } from "../src/facts.mjs";
import { createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres round-trips byte lengths and still checks every other fact field", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "owner", namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const { run } = createPostgresUnitOfWork(source);
  const store = createPostgresSuppressionStore();
  const digest = { alg: "hmac", value: "a".repeat(64), pipeline: "core", redactionVersion: 2, keyId: "domain" };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "action", text: { digests: [digest] } };
  const metadata = { version: 1, aliases: { [textDigestTuple(digest)]: 17 } };
  const annotated = { ...fact, text: { ...fact.text, preimageByteLengths: { ...metadata, attested: true } } };
  const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  const write = input => run(scope.owner, {}, tx => store.writeFact(tx, input, incarnation));
  const snapshot = () => run(scope.owner, { readOnly: true }, tx => store.snapshot(tx, scope, {}));
  assert.equal(factSlot(fact), factSlot(annotated));
  const written = await write(annotated);
  assert.deepEqual(await write(fact), { ...written, created: false });
  assert.equal(factIncarnationBody(annotated), factIncarnationBody(fact));
  const storedMetadata = { ...metadata, aliases: { [textDigestTuple({ ...digest, label: digest.pipeline })]: 17 } };
  assert.deepEqual((await snapshot()).passages[0].fact.text.preimageByteLengths, storedMetadata);

  const replaceMetadata = value => pool.query(`UPDATE core_suppression_facts
    SET body = jsonb_set(body, '{text,preimageByteLengths}', $1::jsonb) WHERE fact_id = $2`,
  [JSON.stringify(value), written.factId]);
  await replaceMetadata({ ...storedMetadata, attested: true });
  assert.deepEqual((await snapshot()).passages[0].fact.text.preimageByteLengths, { ...storedMetadata, attested: true });
  await replaceMetadata({ version: 1, aliases: {} });
  assert.equal((await snapshot()).passages[0].fact.text.preimageByteLengths, undefined);
  await pool.query(`UPDATE core_suppression_facts SET body = jsonb_set(body, '{text,unrelated}', 'true') WHERE fact_id = $1`,
    [written.factId]);
  await assert.rejects(snapshot());
  await assert.rejects(write({ ...fact, text: { ...fact.text, preimageByteLengths: null } }), { code: "invalid_input" });
});

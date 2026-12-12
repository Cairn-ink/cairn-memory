import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const maskedSpelling = "The kiln phone is [REDACTED].";
const phoneSpelling = "The kiln phone is 202-555-0143.";
const vector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0));

test("a retained signer that throws on the masked candidate hides the card", { ...migrationDbTest, timeout: 180_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const owner = "a2-owner";
  const scope = { owner, namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const active = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const retained = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [active, retained] };
  const uow = pg.createPostgresUnitOfWork(source);
  const suppressions = pg.createPostgresSuppressionStore(options);
  const documentCards = pg.createPostgresDocumentCardStore(options);
  const write = fn => uow.run(owner, { pauseLock: true }, fn);
  const read = fn => uow.run(owner, { readOnly: true }, fn);
  async function writeFact(digests) {
    const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: randomUUID(), text: { digests, maskedSpans: 1 } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(tx => suppressions.writeFact(tx, fact, incarnation));
  }
  // The retained-key HMAC is the only alias that can match the masked spelling. The SHA alias is for another spelling.
  await writeFact([await coreDigest("An unrelated kiln spelling."), await coreDigest(maskedSpelling, retained)]);
  // A separate marked fact keeps the active key in the required set.
  await writeFact([await coreDigest("The glaze room code is [REDACTED].", active)]);
  const card = { id: "a2-card", scope, origin: "manual", title: "Kiln", body: phoneSpelling,
    contentHash: "sha256:" + await sha256Hex(phoneSpelling), date: null, sourceMessage: null, sourceMemories: [],
    sentences: [], stale: [] };
  assert.equal((await write(tx => documentCards.put(tx, scope, card, { model: "fixture", vector }))).status, "inserted");
  const clearBody = "The glaze rack is next to the kiln.";
  const clearCard = { ...card, id: "clear-card", body: clearBody, contentHash: "sha256:" + await sha256Hex(clearBody) };
  assert.equal((await write(tx => documentCards.put(tx, scope, clearCard, { model: "fixture", vector }))).status, "inserted");
  const judgment = pg.createMaskedTextJudgment(options);
  const judge = async text => (await judgment.prepare(pool.query.bind(pool), [owner], { surface: "card" })).judge([text]);

  await t.test("control: a working retained signer hides the masked-only card", async () => {
    assert.equal(await read(tx => documentCards.get(tx, scope, card.id)), null);
    assert.equal(await judge(phoneSpelling), "masked");
  });

  await t.test("a retained signer failure on the masked candidate still hides the card", async t => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    let failures = 0;
    t.mock.method(crypto.subtle, "sign", (algorithm, key, data) => {
      if (key === retained.signingKey && new TextDecoder().decode(data) === maskedSpelling.toLowerCase()) {
        failures++;
        return Promise.reject(new Error("retained signer failure"));
      }
      return sign(algorithm, key, data);
    });
    const delivered = await read(tx => documentCards.get(tx, scope, card.id));
    assert.ok(failures > 0, "the retained signer was asked to sign the masked candidate");
    assert.equal(delivered, null, "the card must be hidden (unavailable), not delivered");
    assert.equal(await judge(phoneSpelling), "unavailable");
    assert.equal(await judge(clearBody), "clear");
    assert.equal((await read(tx => documentCards.get(tx, scope, clearCard.id)))?.id, clearCard.id);
  });
});

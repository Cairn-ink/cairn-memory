import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest, fingerprintLegacyCapture, prepareRowMatchFact, userFingerprintKey } from "../../core/src/index.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import { createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { LEDGER_SCRUB_PAGE, prepareRawTextMatcher, rawTextDefinitelyWithheld, RAW_PURGE_PAGE } from "../src/raw-purge.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

async function evidence(scope) {
  const exact = "Cedar writing desk";
  const full = "Copper lantern beside the garden gate";
  const unrelated = "An ordinary linen curtain";
  const current = await userFingerprintKey("fixture-current-key", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const retired = await userFingerprintKey("fixture-retired-key", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const { shingles } = await fingerprintLegacyCapture(full, current, HOSTED_FINGERPRINT_LABELS);
  const legacy = await fingerprintLegacyCapture("Earlier wording", retired, HOSTED_FINGERPRINT_LABELS);
  const legacyMiss = await fingerprintLegacyCapture("Different wording", retired, HOSTED_FINGERPRINT_LABELS);
  const store = (mode, text) => ({ fact: { ...scope, kind: "text", mode, origin: "forget", actionId: randomUUID(), text } });
  const facts = [
    store("exact", { digests: [await coreDigest(exact)] }),
    store("full", { digests: [await coreDigest("Garden lighting")], shingles, keyId: current.id, embedding: [1, 0] }),
    store("exact", { digests: [{ alg: "hmac", pipeline: "hosted-v1", value: legacy.text_hmac,
      keyId: legacy.key_id, redactionVersion: 1 }] }),
  ];
  const keys = [{ key: current, pipeline: "hosted-v1" }];
  return { facts, keys, cases: [
    { content: exact.toUpperCase(), rawMatch: true, ledgerMatch: true },
    { content: full, rawMatch: true, ledgerMatch: true },
    { content: unrelated, legacy, rawMatch: false, ledgerMatch: true },
    { content: unrelated, legacy: legacyMiss, rawMatch: false, ledgerMatch: false },
    { content: unrelated, rawMatch: false, ledgerMatch: false },
  ] };
}

test("prepared adapter matching agrees with direct matching for Raw and ledger evidence", async () => {
  const scope = { owner: "fixture-owner", namespace: null };
  const { facts, keys, cases } = await evidence(scope);
  const malformed = { fact: { ...facts[0].fact, text: { digests: [] } } };
  for (const fact of [...facts, malformed]) {
    const match = prepareRawTextMatcher(scope, keys, [prepareRowMatchFact(fact)]);
    for (const { content, legacy } of cases) {
      for (const fingerprint of [undefined, legacy]) {
        assert.equal(await match(content, fingerprint), await rawTextDefinitelyWithheld(content, fingerprint, keys, [fact], scope));
      }
    }
  }
});

test("Postgres forget purges the same Raw rows and ledger messages across pages",
  { ...migrationDbTest, timeout: 60_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  const { facts, keys, cases } = await evidence(scope);
  const count = Math.max(RAW_PURGE_PAGE, LEDGER_SCRUB_PAGE) + cases.length;
  const fixtures = Array.from({ length: count }, (_, i) => ({
    ...cases[i % cases.length], id: String(i).padStart(4, "0"),
  }));
  const requests = fixtures.map(({ id, content, legacy }) => ({ id, messages: [
    { id, role: "user", content, ...(legacy && { legacy_fingerprint: legacy }) },
    { id: `${id}-neighbor`, role: "user", content: "A quiet afternoon" },
  ] }));
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, id, 'fixture', 'thread', id, 'user', content
    FROM unnest($2::text[], $3::text[]) AS seed(id, content)`,
  [scope.owner, fixtures.map(({ id }) => id), fixtures.map(({ content }) => content)]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, 'fixture', 'thread', request->>'id', now(), request - 'id'
    FROM jsonb_array_elements($2::jsonb) AS seed(request)`, [scope.owner, JSON.stringify(requests)]);

  const { raw } = createPostgresRawPorts({ lineageSecret: "fixture", fingerprintKeys: () => keys });
  const purge = selected => createPostgresUnitOfWork(source).run(scope.owner, { pauseLock: true },
    tx => raw.purgeWithheld(tx, scope, selected));
  assert.deepEqual(await purge(facts), {
    rawDeleted: fixtures.filter(({ rawMatch }) => rawMatch).length,
    ledgerBlanked: fixtures.filter(({ ledgerMatch }) => ledgerMatch).length,
  });
  const { rows: survivors } = await pool.query("SELECT id, content FROM raw_messages WHERE user_id = $1 ORDER BY id", [scope.owner]);
  assert.deepEqual(survivors, fixtures.filter(({ rawMatch }) => !rawMatch).map(({ id, content }) => ({ id, content })));
  const { rows: ledger } = await pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1 ORDER BY event_id", [scope.owner]);
  assert.deepEqual(ledger.map(({ raw_request }) => raw_request), requests.map(({ id, messages }, i) => ({
    messages: fixtures[i].ledgerMatch ? [{ id, role: "user", content: "" }, messages[1]] : messages,
  })));

  // The same content can match different facts on a later purge.
  const digest = await coreDigest(cases[2].content);
  const newlyWithheld = { fact: { ...facts[0].fact, actionId: randomUUID(), text: { digests: [digest] } } };
  assert.deepEqual(await purge([newlyWithheld]), {
    rawDeleted: survivors.length,
    ledgerBlanked: fixtures.filter(({ ledgerMatch }) => !ledgerMatch).length,
  });
});

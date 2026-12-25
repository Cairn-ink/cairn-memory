import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreFingerprintLabels, fingerprintLegacyCapture, userFingerprintKey } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import { createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const text = "The spare key hangs behind the blue lamp in the garage.";
const client = "fixture";

/** Messages of a few conversations: most of them about something else, some with the forgotten text in one of its spellings. */
async function messages(key) {
  const plain = i => `Tuesday ${i} we plan the harbour office move.\nNobody has to bring a laptop, and lunch is at noon.`;
  const said = [text, `Sure. ${text} Anything else?`, text.toUpperCase(), text.replaceAll(" ", "\n"), text.slice(0, 40),
    text.replace(/[!-~]/gu, letter => String.fromCharCode(letter.charCodeAt(0) + 0xfee0)), "The spare key is lost.", "OK.",
    `${text} password=hunter2abcdef`, "The login is password=hunter2abcdef for now", "x ".repeat(10_001)];
  const legacy = await fingerprintLegacyCapture(text, key, HOSTED_FINGERPRINT_LABELS);
  return [
    ...Array.from({ length: 120 }, (_, i) => ({ session: `session-${i % 4}`, id: `plain-${i}`, content: plain(i) })),
    ...said.map((content, i) => ({ session: `session-${i % 5}`, id: `said-${i}`, content })),
    // An earlier version kept the fingerprint of the words, and other words.
    { session: "session-0", id: "evidence", content: plain("again"), legacy_fingerprint: legacy, ledger: true },
  ];
}

/** Forgets the text in a new account. `known` tells the scans what the text was, as a forget does. */
async function forget(t, { pool, source }, known) {
  const scope = { owner: randomUUID(), namespace: null };
  const key = await userFingerprintKey("fixture-signing-seed", scope.owner, coreFingerprintLabels);
  const all = await messages(key);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, $1 || id, $2, session, id, 'user', content FROM jsonb_to_recordset($3::jsonb) AS seed(session text, id text, content text)`,
  [scope.owner, client, JSON.stringify(all.filter(({ ledger }) => !ledger))]);
  for (const session of new Set(all.map(({ session }) => session))) {
    await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
      VALUES ($1, $2, $3, $3, now(), $4::jsonb)`, [scope.owner, client, session, JSON.stringify({
      messages: all.filter(message => message.session === session).map(({ id, content, legacy_fingerprint }) =>
        ({ id, content, role: "user", ...(legacy_fingerprint && { legacy_fingerprint }) })) })]);
  }
  const { fact, incarnation } = await predecessorFact(scope, { id: "memory", createdAtMs: 1, text, embedding: null }, key,
    { sha256Hex }, "forget");
  const options = { fingerprintKeys: () => [key], lineageSecret: "fixture" };
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] });
  const work = ["sign", "digest"].map(name => t.mock.method(crypto.subtle, name));
  const purged = await createPostgresUnitOfWork(source).run(scope.owner, { pauseLock: true }, async tx => {
    const stored = await suppressions.writeFact(tx, fact, incarnation, known ? { forgetText: text } : undefined);
    return raw.purgeWithheld(tx, scope, [{ fact, incarnation, ...stored }], known ? { forgetTexts: new Map([[stored.factId, text]]) } : {});
  });
  const fingerprints = work.reduce((sum, { mock }) => sum + mock.callCount(), 0);
  for (const { mock } of work) mock.restore();
  const rows = async (sql, ...values) => (await pool.query(sql, [scope.owner, ...values])).rows;
  return { fingerprints, left: {
    purged,
    messages: await rows("SELECT session_id, message_id, content FROM raw_messages WHERE user_id = $1 ORDER BY message_id"),
    captures: await rows("SELECT session_id, raw_request FROM capture_events WHERE user_id = $1 ORDER BY session_id"),
    denied: await rows("SELECT client, session_id, message_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY session_id, message_id"),
  } };
}

test("a forget leaves the same messages when it skips those that cannot say the text", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const database = await migrationDatabase(t);
  const before = await forget(t, database, false);
  const after = await forget(t, database, true);
  // The keys of the two accounts differ, so the stored evidence does too. It is only in messages that the forget empties.
  assert.deepEqual(after.left, before.left);
  assert.ok(after.left.purged.rawDeleted >= 6 && after.left.purged.ledgerBlanked > after.left.purged.rawDeleted, JSON.stringify(after.left.purged));
  assert.ok(after.left.denied.length > after.left.purged.rawDeleted);
  const ids = new Set(after.left.messages.map(({ message_id }) => message_id));
  assert.equal([...ids].filter(id => id.startsWith("plain-")).length, 120);
  for (const id of ["said-0", "said-1", "said-2", "said-3", "said-5", "said-8"]) assert.ok(!ids.has(id), id);
  const evidence = after.left.captures[0].raw_request.messages.find(({ id }) => id === "evidence");
  assert.deepEqual(evidence, { id: "evidence", content: "", role: "user" });
  assert.ok(after.fingerprints * 5 < before.fingerprints, `${after.fingerprints} instead of ${before.fingerprints}`);
});

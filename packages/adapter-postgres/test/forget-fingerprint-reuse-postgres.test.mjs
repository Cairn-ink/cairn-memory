import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  coreDigest, factHidesRow, fingerprintLegacyCapture, prepareRowMatchFact, userFingerprintKey,
} from "../../core/src/index.mjs";
import { prepareTrustedRowMatcher } from "../../core/src/privacy/fact-match.mjs";
import { HOSTED_FINGERPRINT_LABELS } from "../src/fingerprint-labels.mjs";
import {
  createPostgresRawPorts, createPostgresRawReads, createPostgresSuppressionStore, createPostgresUnitOfWork, query,
} from "../src/index.mjs";
import { prepareRawTextMatcher, rawTextDefinitelyWithheld } from "../src/raw-purge.mjs";
import { createRawFingerprintMemo, verifyForgetGrams } from "../src/raw-text-fingerprints.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const reference = "abcdefghijkl";
const atThreshold = "ＡＢＣＤＥＦＧＨ violet";
const belowThreshold = "ＡＢＣＤＥＦＧ violet";
const other = "quiet dusk";
const session = { client: "fixture", sessionId: "capture" };

async function fixture(scope) {
  const key = await userFingerprintKey("fixture-signing-seed", scope.owner, HOSTED_FINGERPRINT_LABELS);
  const legacy = await fingerprintLegacyCapture(reference, key, HOSTED_FINGERPRINT_LABELS);
  assert.equal(legacy.shingles.length, 9);
  const fact = { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "fixture", text: {
    keyId: key.id,
    shingles: [...legacy.shingles, legacy.shingles[0]],
    digests: [await coreDigest("comparison digest"), {
      alg: "hmac", pipeline: "hosted-v1", keyId: key.id, redactionVersion: 1, value: legacy.text_hmac,
    }],
  } };
  // Six of ten entries match at the threshold, including the repeated entry.
  return { key, keys: [{ key, pipeline: "hosted-v1" }], legacy, fact };
}

test("shared fingerprints keep visibility, legacy ledger erasure and the unverified full path", async () => {
  const scope = { owner: "fixture-owner", namespace: null };
  const { key, keys, legacy, fact } = await fixture(scope);
  const stored = { fact, factId: "fixture" };
  const prepared = [prepareRowMatchFact(stored)];
  const cases = [
    [atThreshold, undefined, "withheld", true],
    [atThreshold.normalize("NFKC"), undefined, "withheld", true],
    [belowThreshold, undefined, "visible", false],
    [belowThreshold, legacy, "visible", true],
    [other.repeat(2_100), undefined, "unavailable", false],
  ];
  for (const text of [reference, "unrelated verification text"]) {
    const texts = new Map([[stored.factId, text]]);
    const grams = await verifyForgetGrams([stored], [key], texts);
    assert.equal(Boolean(grams), text === reference);
    const scanFingerprints = createRawFingerprintMemo();
    const lookup = { fingerprintKeys: () => [key] };
    const before = createRawFactVerdict(scope, [stored], lookup);
    const deny = createRawFactVerdict(scope, [stored], {
      ...lookup, scanFingerprints, verifyGrams: signers => verifyForgetGrams([stored], signers, texts),
    });
    const purge = prepareRawTextMatcher(scope, keys, prepared, scanFingerprints, grams);
    for (const [content, , visible] of cases) {
      const row = { ...session, content, messageId: "fixture", occurredAtMs: null };
      assert.equal(await before(row), visible);
      assert.equal(await deny(row), visible);
    }
    for (const [content, legacy, , erased] of cases) {
      assert.equal(await rawTextDefinitelyWithheld(content, legacy, keys, [stored], scope), erased);
      assert.equal(await purge(content, legacy), erased);
    }
  }
});

test("trusted row matching agrees with the defensive matcher for vectors and facts without text", async () => {
  const scope = { owner: "fixture-owner", namespace: null };
  const stored = { fact: { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "vector",
    text: { digests: [await coreDigest(reference)], embedding: [1, 0] } } };
  const identity = { fact: { ...scope, kind: "identity", origin: "forget", actionId: "identity", memoryId: "memory" } };
  const digests = [await coreDigest(other)];
  const policy = { rowShingles: false, vectorSuppression: true };
  const prepared = prepareRowMatchFact(stored);
  const preparedIdentity = prepareRowMatchFact(identity);
  for (const [embedding, expected] of [
    [Float32Array.of(1, 0), true], [Float64Array.of(0, 1), false], [Float32Array.of(NaN, 0), "ineligible"],
  ]) {
    const row = { scope, memoryId: "memory", digests, embedding };
    const match = prepareTrustedRowMatcher(row, policy);
    assert.equal(factHidesRow(stored, row, policy), expected);
    assert.equal(match(prepared), expected);
    assert.equal(match(preparedIdentity), factHidesRow(identity, row, policy));
  }
  const visible = createRawFactVerdict(scope, [identity], { scanFingerprints: createRawFingerprintMemo() });
  assert.equal(await visible({ ...session, content: reference, messageId: "copy", occurredAtMs: null }), "visible");
});

test("forget reuses fingerprints while purging the current Raw and ledger evidence",
  { ...migrationDbTest, timeout: 60_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  const { key, keys, legacy, fact } = await fixture(scope);
  const messages = [
    { id: "copy", content: atThreshold }, { id: "removed", content: atThreshold },
    { id: "replace", content: atThreshold }, { id: "visible", content: belowThreshold },
    { id: "legacy", content: belowThreshold, legacy_fingerprint: legacy },
  ];
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, id, $2, $3, id, 'user', content FROM jsonb_to_recordset($4::jsonb) AS seed(id text, content text)`,
  [scope.owner, session.client, session.sessionId, JSON.stringify(messages.filter(({ id }) => id !== "legacy"))]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    VALUES ($1, $2, $3, 'fixture', now(), $4::jsonb)`,
  [scope.owner, session.client, session.sessionId, JSON.stringify({ messages: messages.map(row => ({ ...row, role: "user" })) })]);

  let boundaryMacs = 0;
  const counts = { rawPages: 0, ledgerPages: 0, aliasSha: 0, hmac: 0 };
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        if (/\bSELECT (?:id, octet_length\(content\)|(?:r\.user_id, )?r\.id, r\.content)/u.test(sql)) counts.rawPages++;
        if (/^SELECT (?:client, session_id, event_id,\s+octet_length|e\.client, e\.session_id, e\.event_id, e\.raw_request)/u.test(sql)) {
          counts.ledgerPages++;
        }
        return connection.query(sql, values);
      } };
    },
  });
  const fingerprintKeys = () => [key];
  const options = { fingerprintKeys, lineageSecret: "fixture" };
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => keys });
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const digester = t.mock.method(crypto.subtle, "digest", (algorithm, bytes) => {
    if (new Error().stack.includes("at allDigests")) counts.aliasSha++;
    return digest(algorithm, bytes);
  });
  const signer = t.mock.method(crypto.subtle, "sign", (algorithm, key, bytes) => {
    if (new Error().stack.includes("at candidateRuns")) boundaryMacs++;
    else counts.hmac++;
    return sign(algorithm, key, bytes);
  });
  try {
    await uow.run(scope.owner, { pauseLock: true }, async tx => {
      const incarnation = "a".repeat(64);
      const stored = await suppressions.writeFact(tx, fact, incarnation, { forgetText: reference });
      await raw.fenceSession(tx, scope, { ...session, sessionId: "separate" });
      await query(tx, "DELETE FROM raw_messages WHERE user_id = $1 AND id = 'removed'", [scope.owner]);
      await query(tx, "UPDATE raw_messages SET content = $2 WHERE user_id = $1 AND id = 'replace'", [scope.owner, other]);
      await query(tx, `UPDATE capture_events SET raw_request =
        jsonb_set(jsonb_set(raw_request, '{messages,1,content}', '""'), '{messages,2,content}', to_jsonb($2::text))
        WHERE user_id = $1`, [scope.owner, other]);
      assert.deepEqual(await raw.purgeWithheld(tx, scope, [{ fact, incarnation, ...stored }], {
        forgetTexts: new Map([[stored.factId, reference]]),
      }), { rawDeleted: 1, ledgerBlanked: 2 });
    });
  } finally {
    digester.mock.restore();
    signer.mock.restore();
  }
  // Each hosted spelling probes its first four code points. The last four are not in the forgotten text, so they need no signature.
  assert.equal(boundaryMacs, 2);
  assert.deepEqual(counts, { rawPages: 6, ledgerPages: 6, aliasSha: 9, hmac: 32 });
  const { rows: archived } = await pool.query("SELECT id, content FROM raw_messages WHERE user_id = $1 ORDER BY id",
    [scope.owner]);
  assert.deepEqual(archived, [{ id: "replace", content: other }, { id: "visible", content: belowThreshold }]);
  const { rows: [ledger] } = await pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1", [scope.owner]);
  assert.deepEqual(ledger.raw_request.messages.map(({ id, content }) => [id, content]),
    [["copy", ""], ["removed", ""], ["replace", other], ["visible", belowThreshold], ["legacy", ""]]);
  const { rows: denials } = await pool.query("SELECT message_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY message_id",
    [scope.owner]);
  assert.deepEqual(denials.map(({ message_id }) => message_id), ["copy", "legacy", "removed", "replace"]);
  const { listRaw } = createPostgresRawReads(options);
  const { items } = await uow.run(scope.owner, { readOnly: true },
    tx => listRaw(tx, { owner: scope.owner, namespaces: [null] }, { cursor: null, limit: 10 }));
  assert.deepEqual(items.map(({ messageId }) => messageId).sort(), ["visible"]);
});

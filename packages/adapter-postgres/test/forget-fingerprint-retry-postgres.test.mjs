import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities, coreFingerprintLabels, normalizeForHash, userFingerprintKey } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres forget retries a denial shingle that is still pending when purge starts", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  const author = { kind: "mcp", client: null, sessionId: null };
  const content = "abcdefghijkl password: fixture-value zzzz";
  const key = await userFingerprintKey("fixture-signing-seed", scope.owner, HOSTED_FINGERPRINT_LABELS);
  let scan;
  let siblingKeyReads = 0;
  let siblingFailures = 0;
  const denialKey = { id: key.id, get signingKey() {
    if (siblingKeyReads > 0 && --siblingKeyReads === 0) {
      siblingFailures++;
      throw new Error("Fixture sibling signer unavailable");
    }
    return key.signingKey;
  } };
  const options = { lineageSecret: "fixture", nearDuplicate: false };
  const suppressions = createPostgresSuppressionStore({ ...options, fingerprintKeys: () => {
    scan = "denial";
    return [denialKey];
  } });
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => {
    scan = "purge";
    return [{ key, pipeline: "core" }];
  } });
  const api = createMemoryService({
    storage: {
      name: "postgres", uow: createPostgresUnitOfWork(source), raw, suppressions, pause: createPostgresPauseStore(),
      keys: { userKey: async () => key },
      capabilities: capabilities({ rawArchive: true, fingerprintKey: true, embeddingRequiredOnInsert: true }),
      memories: createPostgresMemoryStore(options), ...createPostgresMemoryReads(options),
    },
    clock: { nowMs: () => 1234, monotonicMs: () => 1234,
      sha256Hex: value => createHash("sha256").update(value).digest("hex"),
      hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call() { assert.fail("unexpected model call"); } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, config: { explicitWindowFence: { enabled: false } },
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [scope.owner]);
  const saved = await api.save(scope, "abcdefghijkl zzzz", author);
  assert.equal(saved.status, "saved");
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    VALUES ($1, 'copy', 'fixture', 'archive', 'copy', 'user', $2)`, [scope.owner, content]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    VALUES ($1, 'fixture', 'archive', 'event', now(), $2::jsonb)`,
  [scope.owner, JSON.stringify({ messages: [{ id: "copy", role: "user", content: "abcdefghijkl notes zzzz" }] })]);

  const pending = Promise.withResolvers();
  let denialSigns = 0;
  let purgeSigns = 0;
  let purgeStarted = false;
  let pendingRejected = false;
  let retried = false;
  const purgeExact = coreFingerprintLabels.legacyExactPrefix + normalizeForHash(content);
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "sign", (algorithm, signingKey, bytes) => {
    const value = Buffer.from(bytes).toString();
    // A verified filter reuses its fulfilled signatures. Fail verification on
    // both scans to exercise pending signatures in the unfiltered fallback.
    const attempt = scan && value === "zzzz" && (scan === "denial" ? ++denialSigns : ++purgeSigns);
    if (attempt === 1) return Promise.reject(new Error("Fixture unavailable filter"));
    if (scan === "denial" && attempt === 2) {
      // The next spelling finds its cache first, then fails to get its signer.
      siblingKeyReads = 2;
      return pending.promise;
    }
    if (scan === "purge" && value === purgeExact && !purgeStarted) {
      purgeStarted = true;
      // Purge starts the exact MAC and shingle lookup in the same turn.
      queueMicrotask(() => {
        pendingRejected = true;
        pending.reject(new Error("Fixture transient HMAC failure"));
      });
    }
    if (purgeStarted && value === "zzzz" && !pendingRejected) retried = true;
    return sign(algorithm, signingKey, bytes);
  });

  assert.equal((await api.forget(scope, saved.item.id, author)).status, "forgotten");
  assert.ok(pendingRejected);
  assert.equal(siblingFailures, 1);
  assert.ok(retried);
  const archived = await pool.query("SELECT id FROM raw_messages WHERE user_id = $1", [scope.owner]);
  assert.deepEqual(archived.rows, []);
  const ledger = await pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1", [scope.owner]);
  assert.deepEqual(ledger.rows, [{ raw_request: { messages: [{ id: "copy", role: "user", content: "" }] } }]);
  const denials = await pool.query("SELECT message_id FROM core_forgotten_sources WHERE user_id = $1", [scope.owner]);
  assert.deepEqual(denials.rows, [{ message_id: "copy" }]);
});

import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawPorts,
  createPostgresRawReads, createPostgresSuppressionStore, createPostgresUnitOfWork, HOSTED_FINGERPRINT_LABELS,
} from "../src/index.mjs";
import { createCardVisibility } from "../src/document-card-visibility.mjs";
import { readVisibilityFacts } from "../src/memory-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres forget filters both Raw and ledger scans and preserves durable source denials", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  const session = { client: "fixture", sessionId: randomUUID() };
  const author = { kind: "mcp", client: null, sessionId: null };
  const text = "The archivist keeps the blue folio beneath the copper lantern.";
  const related = `Notes from the visit. ${text} The window was open.`;
  const rawControl = "The zzzzz parcel stayed downstairs.";
  const ledgerControl = "The qqqqq picture stayed upstairs.";
  const key = await userFingerprintKey(randomBytes(32).toString("hex"), scope.owner, HOSTED_FINGERPRINT_LABELS);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [key], nearDuplicate: false };
  const uow = createPostgresUnitOfWork(source);
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] });
  const { listRaw } = createPostgresRawReads(options);
  const api = createMemoryService({
    storage: {
      name: "postgres", uow, raw, suppressions, pause: createPostgresPauseStore(),
      keys: { async userKey() { return key; } },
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
  const saved = await api.save(scope, text, author);
  assert.equal(saved.status, "saved");
  const address = [scope.owner, session.client, session.sessionId];
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT $1, id, $2, $3, id, 'user', content FROM unnest($4::text[], $5::text[]) AS seed(id, content)`,
  [...address, ["copy", "raw-control"], [related, rawControl]]);
  const ledger = [["copy", related], ["outbox-only", related], ["ledger-control", ledgerControl]];
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, $2, $3, request->'messages'->0->>'id', now(), request
    FROM jsonb_array_elements($4::jsonb) AS seed(request)`,
  [...address, JSON.stringify(ledger.map(([id, content]) => ({ messages: [{ id, role: "user", content }] })))]);

  const signedControls = { zzzz: 0, qqqq: 0 };
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const signer = t.mock.method(crypto.subtle, "sign", (algorithm, key, bytes) => {
    const value = Buffer.from(bytes).toString();
    if (Object.hasOwn(signedControls, value)) signedControls[value]++;
    return sign(algorithm, key, bytes);
  });
  try {
    assert.equal((await api.forget(scope, saved.item.id, author)).status, "forgotten");
    assert.deepEqual(signedControls, { zzzz: 0, qqqq: 0 });

    const query = pool.query.bind(pool);
    const [stored] = await readVisibilityFacts(query, scope.owner, { textOnly: true });
    assert.ok(stored);
    assert.ok(!JSON.stringify(stored.fact).includes(text));
    const actionVisibility = createCardVisibility(options)(query, scope, {
      actionId: stored.fact.actionId, factIds: [stored.factId], forgetTexts: new Map([[stored.factId, text]]),
    });
    assert.equal(await actionVisibility.withheld({ ...session, messageId: "raw-control" }), false);
    assert.deepEqual(signedControls, { zzzz: 0, qqqq: 0 });

    const fallback = await uow.run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [stored], {
      forgetTexts: new Map([[stored.factId, "An unrelated spelling"]]),
    }));
    assert.deepEqual(fallback, { rawDeleted: 0, ledgerBlanked: 0 });
    assert.ok(signedControls.zzzz > 0 && signedControls.qqqq > 0);
  } finally {
    signer.mock.restore();
  }

  const { items } = await uow.run(scope.owner, { readOnly: true },
    tx => listRaw(tx, { owner: scope.owner, namespaces: [null] }, { cursor: null, limit: 10 }));
  assert.deepEqual(items.map(({ messageId, content }) => [messageId, content]), [["raw-control", rawControl]]);
  const { rows: rawRows } = await pool.query("SELECT message_id FROM raw_messages WHERE user_id = $1", [scope.owner]);
  assert.deepEqual(rawRows.map(({ message_id }) => message_id), ["raw-control"]);
  const { rows: events } = await pool.query(`SELECT event_id, raw_request->'messages'->0->>'content' AS content
    FROM capture_events WHERE user_id = $1 ORDER BY event_id`, [scope.owner]);
  assert.deepEqual(events.map(({ event_id, content }) => [event_id, content]),
    [["copy", ""], ["ledger-control", ledgerControl], ["outbox-only", ""]]);
  const { rows: denials } = await pool.query(`SELECT message_id FROM core_forgotten_sources
    WHERE user_id = $1 ORDER BY message_id`, [scope.owner]);
  assert.deepEqual(denials.map(({ message_id }) => message_id), ["copy", "outbox-only"]);
  const replay = await uow.run(scope.owner, { pauseLock: true }, tx => raw.importArchive(tx, scope, session,
    ["copy", "outbox-only", "new"].map(id => ({
      id, occurredAtMs: null, role: "user", content: id === "new" ? "Different wording" : related,
    }))));
  assert.deepEqual(replay, { archived: 1, existing: 0, withheld: 2 });
});

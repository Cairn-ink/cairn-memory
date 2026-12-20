import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest } from "../../core/src/index.mjs";
import { createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { denyWithheldRawText } from "../src/raw-purge.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres forget batches ledger writes and records outbox-only denials before blanking", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "fixture", namespace: null };
  const forgotten = "cedar writing desk";
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget",
    text: { digests: [await coreDigest(forgotten)] } };
  await pool.query("INSERT INTO users (id) VALUES ('fixture'), ('other')");
  // Event IDs overlap between clients. Legacy strings can contain a NUL in a nested message ID.
  const events = Array.from({ length: 64 }, (_, i) => {
    const legacy = i % 2 === 1;
    const client = legacy ? "beta" : "alpha";
    const request = { messages: [
      { id: "original", content: forgotten, occurred_at: "invalid", normalized_empty: true },
      { id: legacy ? "next\0" : "next", content: 'keep "this" \\ unchanged' },
    ] };
    return { client, event_id: String(i >> 1), raw_request: legacy ? JSON.stringify(request) : request,
      metadata: [{ id: String(i) }] };
  });
  await pool.query(`INSERT INTO capture_events
    (user_id, client, session_id, event_id, received_at, raw_request, core_outbox_metadata, core_namespace)
    SELECT owner, client, 'thread', coalesce(namespace, '') || event_id, now(), raw_request, metadata, namespace
    FROM jsonb_to_recordset($1::jsonb) AS e(client text, event_id text, raw_request jsonb, metadata jsonb)
    CROSS JOIN (VALUES ('fixture', NULL), ('other', NULL), ('fixture', '"team"')) AS owners(owner, namespace)
    WHERE namespace IS NULL OR (client = 'alpha' AND event_id = '0')`,
  [JSON.stringify(events)]);
  // One outbox copy has a surviving Raw row at the same address.
  await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    VALUES ('fixture', 'raw', 'alpha', 'thread', '0', 'user', 'retained')`);
  await pool.query(`INSERT INTO core_quantity_ledger
    (user_id, memory_id, receipt_id, source_client, source_session_id, source_message_id, ledger_key,
     text_hash, date_ms, ordinal, kind, measure, category, value, unit, quantity_group, period, comparator)
    SELECT user_id, 'm', 'r', client, session_id, core_outbox_metadata->0->>'id', 'k',
      'hash', 1, 1, 'k', 'm', 'c', 1, 'u', 'g', 'p', 'c' FROM capture_events WHERE core_namespace IS NULL`);

  const queries = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        if (sql.startsWith("SELECT p.client")) queries.push("archive check");
        if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) queries.push("deny");
        if (sql.startsWith("UPDATE capture_events")) queries.push("blank");
        if (sql.includes("DELETE FROM core_quantity_ledger")) queries.push("quantities");
        return connection.query(sql, values);
      } };
    },
  });
  let purged;
  const { raw } = createPostgresRawPorts({
    lineageSecret: "fixture", async purgeCards(_query, _run, _scope, sources) { purged = sources; },
  });
  assert.deepEqual(await uow.run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [{ fact }])),
    { rawDeleted: 0, ledgerBlanked: events.length });
  const expected = events.slice(1).map(({ client, metadata }) => ({ client, sessionId: "thread", messageId: metadata[0].id }));
  const { rows: denials } = await pool.query(`SELECT client, session_id AS "sessionId", message_id AS "messageId"
    FROM core_forgotten_sources ORDER BY message_id::int`);
  assert.deepEqual(denials, expected);
  assert.deepEqual(purged.sort((a, b) => Number(a.messageId) - Number(b.messageId)), expected);
  const { rows: quantities } = await pool.query("SELECT user_id, count(*)::int AS n FROM core_quantity_ledger GROUP BY user_id");
  assert.deepEqual(quantities, [{ user_id: "other", n: events.length }]);
  const { rows } = await pool.query(`SELECT user_id, core_namespace, raw_request, core_outbox_metadata->0->>'id' AS id
    FROM capture_events`);
  assert.equal(rows.length, 2 * events.length + 1);
  for (const row of rows) {
    const original = events[Number(row.id)].raw_request;
    const legacy = typeof original === "string";
    const edited = legacy ? JSON.parse(original) : structuredClone(original);
    if (row.user_id === scope.owner && row.core_namespace === null) edited.messages[0] = { id: "original", content: "" };
    assert.deepEqual(row.raw_request, legacy ? JSON.stringify(edited) : edited);
  }
  assert.equal(queries.length, 5);
  assert.deepEqual(queries, ["archive check", "deny", "blank", "quantities", "archive check"]);
});

test("Postgres bounds dense ledger writes between events and isolates oversized events", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "fixture", namespace: null };
  const forgotten = "cedar writing desk";
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "forget",
    text: { digests: [await coreDigest(forgotten)] } };
  await pool.query("INSERT INTO users (id) VALUES ('fixture')");
  // All fit in one fetch. Event 4 exceeds the address budget alone, event 7 the patch budget.
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT 'fixture', 'alpha', 'thread', event::text, now(),
      jsonb_build_object('padding', repeat('x', padding), 'messages', (
        SELECT jsonb_agg(jsonb_build_object('id', event || '-' || n, 'content', $1::text))
        FROM generate_series(1, messages) AS seed(n)))
    FROM (VALUES (1, 1000, 0), (2, 1000, 0), (3, 1000, 0), (4, 2001, 0),
      (5, 1, 600000), (6, 1, 600000), (7, 1, 1100000), (8, 1, 0), (9, 1, 0)) AS f(event, messages, padding)`,
  [forgotten]);
  const denialBatches = [];
  assert.equal(await denyWithheldRawText(pool.query.bind(pool), scope, [{ fact }], { fingerprintKeys: () => [] },
    async addresses => {
      denialBatches.push(addresses.length);
      return addresses.length;
    }), 5006);
  assert.deepEqual(denialBatches, [2000, 1000, 2001, 5]);

  const writes = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        const result = await connection.query(sql, values);
        if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) writes.push(["deny", result.rowCount]);
        if (sql.startsWith("UPDATE capture_events")) writes.push(["blank", result.rowCount]);
        if (sql.includes("DELETE FROM core_quantity_ledger")) writes.push(["drop", JSON.parse(values[1]).length]);
        return result;
      } };
    },
  });
  const { raw } = createPostgresRawPorts({ lineageSecret: "fixture" });
  assert.deepEqual(await uow.run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [{ fact }])),
    { rawDeleted: 0, ledgerBlanked: 5006 });
  assert.deepEqual(writes, [[2000, 2], [1000, 1], [2001, 1], [1, 1], [1, 1], [1, 1], [2, 2]]
    .flatMap(([sources, events]) => [["deny", sources], ["blank", events], ["drop", sources]]));
});

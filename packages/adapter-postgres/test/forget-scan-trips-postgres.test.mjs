import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest } from "../../core/src/index.mjs";
import { createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { denyWithheldRawText } from "../src/raw-purge.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A large account: 2,000 Raw rows and 2,000 capture receipts, none of them forgotten.
const rows = 2_000;

/** Count the scan statements one connection sends: key pages and payload fetches. */
function counting(connection, counts) {
  return {
    ...connection,
    async query(sql, values) {
      const result = await connection.query(sql, values);
      const fields = result.fields?.map(field => field.name) ?? [];
      if (fields.includes("payload_bytes")) counts.keyPages++;
      else if (fields.includes("content") || fields.includes("raw_request")) counts.payloadFetches++;
      return result;
    },
  };
}

test("one forget scans 2,000 Raw rows and 2,000 receipts in a fixed number of statements",
  { ...migrationDbTest, timeout: 60_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT lpad(n::text, 5, '0'), $1, 'fixture', 'thread', n::text, 'user', 'linen valance ' || n
    FROM generate_series(1, $2::int) AS seed(n)`, [scope.owner, rows]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, 'fixture', 'thread', lpad(n::text, 5, '0'), now(), jsonb_build_object('messages',
      jsonb_build_array(jsonb_build_object('id', n::text, 'role', 'user', 'content', 'linen valance ' || n)))
    FROM generate_series(1, $2::int) AS seed(n)`, [scope.owner, rows]);
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: randomUUID(),
    text: { digests: [await coreDigest("cedar writing desk")] } };

  // The denial scan a new forget text fact runs when it is written.
  const denial = { keyPages: 0, payloadFetches: 0 };
  const connection = await source.connect();
  try {
    const { query } = counting(connection, denial);
    assert.equal(await denyWithheldRawText(query, scope, [{ fact }], { fingerprintKeys: () => [] }), 0);
  } finally {
    connection.release?.();
  }

  // The purge scan of the same forget.
  const purge = { keyPages: 0, payloadFetches: 0 };
  const { raw } = createPostgresRawPorts({ lineageSecret: "fixture" });
  assert.deepEqual(await createPostgresUnitOfWork({
    async connect() { return counting(await source.connect(), purge); },
  }).run(scope.owner, { pauseLock: true }, tx => raw.purgeWithheld(tx, scope, [{ fact }])),
  { rawDeleted: 0, ledgerBlanked: 0 });

  // Each scan reads one full key page and one empty page per table, and fetches each table's payloads once.
  assert.deepEqual({ denial, purge }, {
    denial: { keyPages: 4, payloadFetches: 2 },
    purge: { keyPages: 4, payloadFetches: 2 },
  });
});

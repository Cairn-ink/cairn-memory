import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest } from "../../core/src/index.mjs";
import { createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { LEDGER_SCRUB_PAGE, LEDGER_SCRUB_PAGE_BYTES, RAW_PURGE_PAGE, RAW_PURGE_PAGE_BYTES } from "../src/raw-purge.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const withheld = "cedar writing desk";
const retained = "linen valance";
const rawMatches = RAW_PURGE_PAGE + 1;
const ledgerMatches = LEDGER_SCRUB_PAGE + 1;
const MiB = 1024 * 1024;
// Each page case seeds more than 2,000 rows per table; slow shared runners need the margin.
const pageTest = { ...migrationDbTest, timeout: 60_000 };

async function seedPageRows(pool, owner) {
  // The first and last rows in each scan have unrelated text.
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT lpad(n::text, 4, '0'), $1, 'fixture', 'thread', n::text, 'user',
      CASE WHEN n BETWEEN 1 AND $2::int THEN $3 ELSE $4 END
    FROM generate_series(0, $2::int + 1) AS seed(n)`, [owner, rawMatches, withheld, retained]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, 'fixture', 'thread', lpad(n::text, 4, '0'), now(),
      jsonb_build_object('messages', jsonb_build_array(jsonb_build_object(
        'id', n::text, 'role', 'user', 'content', CASE WHEN n BETWEEN 1 AND $2::int THEN $3::text ELSE $4::text END)))
    FROM generate_series(0, $2::int + 1) AS seed(n)`, [owner, ledgerMatches, withheld, retained]);
}

async function fixture(t, seed = seedPageRows) {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const seeded = await seed(pool, scope.owner);

  const { raw } = createPostgresRawPorts({ lineageSecret: "fixture" });
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: randomUUID(),
    text: { digests: [await coreDigest(withheld)] } };
  return {
    pool,
    scope,
    seeded,
    source,
    purge(connectionSource = source) {
      return createPostgresUnitOfWork(connectionSource).run(scope.owner, { pauseLock: true },
        tx => raw.purgeWithheld(tx, scope, [{ fact }]));
    },
    async snapshot() {
      const { rows: raw } = await pool.query("SELECT * FROM raw_messages WHERE user_id = $1 ORDER BY id", [scope.owner]);
      const { rows: ledger } = await pool.query(`SELECT * FROM capture_events
        WHERE user_id = $1 ORDER BY client, event_id`, [scope.owner]);
      return { raw, ledger };
    },
  };
}

test("Postgres forget scan page sizes", () => {
  assert.equal(RAW_PURGE_PAGE, 2000);
  assert.equal(RAW_PURGE_PAGE_BYTES, 8 * MiB);
  assert.equal(LEDGER_SCRUB_PAGE, 2000);
  assert.equal(LEDGER_SCRUB_PAGE_BYTES, 16 * MiB);
});

test("Postgres text purge removes matches across Raw and ledger pages", pageTest, async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  assert.equal(before.raw.length, rawMatches + 2);
  assert.equal(before.ledger.length, ledgerMatches + 2);
  assert.deepEqual(await f.purge(), { rawDeleted: rawMatches, ledgerBlanked: ledgerMatches });

  const after = await f.snapshot();
  assert.equal(after.raw.length, 2);
  assert.deepEqual(after.raw, before.raw.filter(row => row.content === retained));
  assert.deepEqual(after.ledger, before.ledger.map(row => ({
    ...row,
    raw_request: {
      ...row.raw_request,
      messages: row.raw_request.messages.map(message =>
        message.content === withheld ? { ...message, content: "" } : message),
    },
  })));
});

test("Postgres text purge rolls back earlier writes when a later ledger page times out", pageTest, async t => {
  const f = await fixture(t);
  const before = await f.snapshot();
  let ledgerPages = 0;
  let rawDeleted = 0;
  let ledgerUpdated = 0;
  await assert.rejects(f.purge({
    async connect() {
      const connection = await f.source.connect();
      return {
        ...connection,
        async query(sql, values) {
          if (sql.endsWith("FOR UPDATE") && sql.includes("ORDER BY e.client, e.event_id") && ++ledgerPages === 2) {
            await connection.query("SET LOCAL statement_timeout = '1ms'");
            await connection.query("SELECT pg_sleep(1)");
          }
          const result = await connection.query(sql, values);
          if (sql.startsWith("DELETE FROM raw_messages")) rawDeleted += result.rowCount;
          if (sql.startsWith("UPDATE capture_events")) ledgerUpdated += result.rowCount;
          return result;
        },
      };
    },
  }), { code: "statement_timeout" });
  assert.equal(ledgerPages, 2);
  assert.equal(rawDeleted, rawMatches);
  assert.equal(ledgerUpdated, LEDGER_SCRUB_PAGE - 1);
  assert.deepEqual(await f.snapshot(), before);
});

async function seedByteRows(pool, owner) {
  // Trailing whitespace preserves the text digests while making the stored payloads large.
  const values = [owner, withheld, retained, MiB];
  const { rows: raw } = await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT id, $1, 'fixture', 'thread', id, 'user',
      (CASE WHEN matches THEN $2::text ELSE $3::text END) || repeat(' ', size_mib * $4::int)
    FROM (VALUES ('001', true, 5), ('002', false, 5), ('003', false, 0), ('004', true, 9)) AS seed(id, matches, size_mib)
    RETURNING id, octet_length(content) AS bytes, md5(content) AS digest`, values);
  // Multibyte metadata makes the two regular large events exceed the budget together.
  const { rows: ledger } = await pool.query(`INSERT INTO capture_events
    (user_id, client, session_id, event_id, received_at, raw_request, core_outbox_metadata)
    SELECT $1, client, 'thread', event_id, now(), jsonb_build_object('messages', jsonb_build_array(jsonb_build_object(
      'id', event_id, 'role', 'user', 'content',
      (CASE WHEN matches THEN $2::text ELSE $3::text END) || repeat(' ', request_mib * $4::int)))),
      CASE WHEN metadata_mib > 0 THEN jsonb_build_array(jsonb_build_object('padding', repeat('é', metadata_mib * $4::int / 2))) END
    FROM (VALUES ('alpha', '001', true, 4, 5), ('alpha', '002', false, 4, 5),
      ('beta', '001', false, 0, 0), ('beta', '003', true, 1, 16)) AS seed(client, event_id, matches, request_mib, metadata_mib)
    RETURNING client, event_id, octet_length(raw_request::text) + coalesce(octet_length(core_outbox_metadata::text), 0) AS bytes,
      md5(raw_request::text) AS digest, md5(core_outbox_metadata::text) AS metadata_digest`, values);
  return { raw, ledger };
}

test("Postgres text purge bounds payload fetches by bytes", migrationDbTest, async t => {
  const { pool, scope, seeded, source, purge } = await fixture(t, seedByteRows);
  const ledgerKey = row => `${row.client}/${row.event_id}`;
  const raw = new Map(seeded.raw.map(row => [row.id, row]));
  const ledger = new Map(seeded.ledger.map(row => [ledgerKey(row), row]));
  const keyReads = [];
  const rawFetches = [];
  const ledgerFetches = [];
  assert.deepEqual(await purge({
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        async query(sql, values) {
          const result = await connection.query(sql, values);
          const fields = result.fields.map(field => field.name);
          if (fields.includes("payload_bytes")) keyReads.push([fields, sql.endsWith("FOR UPDATE")]);
          if (fields.includes("content")) rawFetches.push(result.rows.map(row => row.id));
          if (fields.includes("raw_request") || fields.includes("core_outbox_metadata")) {
            ledgerFetches.push(result.rows.map(ledgerKey));
          }
          return result;
        },
      };
    },
  }), { rawDeleted: 2, ledgerBlanked: 2 });

  const rawKeyRead = [["id", "payload_bytes"], false];
  const ledgerKeyRead = [["client", "session_id", "event_id", "payload_bytes"], true];
  assert.deepEqual(keyReads, [rawKeyRead, rawKeyRead, ledgerKeyRead, ledgerKeyRead]);
  assert.deepEqual(rawFetches, [["001"], ["002", "003"], ["004"]]);
  assert.deepEqual(ledgerFetches, [["alpha/001"], ["alpha/002", "beta/001"], ["beta/003"]]);
  for (const [fetches, stored, budget] of [[rawFetches, raw, RAW_PURGE_PAGE_BYTES], [ledgerFetches, ledger, LEDGER_SCRUB_PAGE_BYTES]]) {
    for (const keys of fetches) {
      const bytes = keys.reduce((sum, key) => sum + stored.get(key).bytes, 0);
      assert.ok(bytes <= budget || keys.length === 1, `${keys.join(", ")} fetched ${bytes} bytes with a ${budget}-byte budget`);
    }
  }
  assert.ok(raw.get("004").bytes > RAW_PURGE_PAGE_BYTES);
  assert.ok(ledger.get("beta/003").bytes > LEDGER_SCRUB_PAGE_BYTES);

  const { rows: rawAfter } = await pool.query(`SELECT id, md5(content) AS digest FROM raw_messages
    WHERE user_id = $1 ORDER BY id`, [scope.owner]);
  assert.deepEqual(rawAfter, ["002", "003"].map(id => ({ id, digest: raw.get(id).digest })));
  const { rows: ledgerAfter } = await pool.query(`SELECT client, event_id, md5(raw_request::text) AS digest,
      raw_request->'messages'->0->>'content' = '' AS blanked, md5(core_outbox_metadata::text) AS metadata_digest
    FROM capture_events WHERE user_id = $1 ORDER BY client, event_id`, [scope.owner]);
  assert.deepEqual(ledgerAfter.map(ledgerKey), ledgerFetches.flat());
  for (const row of ledgerAfter) {
    const key = ledgerKey(row);
    const blanked = key === "alpha/001" || key === "beta/003";
    assert.equal(row.blanked, blanked);
    if (!blanked) assert.equal(row.digest, ledger.get(key).digest);
    assert.equal(row.metadata_digest, ledger.get(key).metadata_digest);
  }
});

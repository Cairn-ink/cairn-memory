import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest } from "../../core/src/index.mjs";
import { createPostgresRawPorts, createPostgresUnitOfWork } from "../src/index.mjs";
import { LEDGER_SCRUB_PAGE, RAW_PURGE_PAGE } from "../src/raw-purge.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const withheld = "cedar writing desk";
const retained = "linen valance";
const rawMatches = 251;
const ledgerMatches = 129;

async function fixture(t) {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  // The first and last rows in each scan have unrelated text.
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT lpad(n::text, 3, '0'), $1, 'fixture', 'thread', n::text, 'user',
      CASE WHEN n BETWEEN 1 AND $2::int THEN $3 ELSE $4 END
    FROM generate_series(0, $2::int + 1) AS seed(n)`, [scope.owner, rawMatches, withheld, retained]);
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, 'fixture', 'thread', lpad(n::text, 3, '0'), now(),
      jsonb_build_object('messages', jsonb_build_array(jsonb_build_object(
        'id', n::text, 'role', 'user', 'content', CASE WHEN n BETWEEN 1 AND $2::int THEN $3::text ELSE $4::text END)))
    FROM generate_series(0, $2::int + 1) AS seed(n)`, [scope.owner, ledgerMatches, withheld, retained]);

  const { raw } = createPostgresRawPorts({ lineageSecret: "fixture" });
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: randomUUID(),
    text: { digests: [await coreDigest(withheld)] } };
  return {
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
  assert.equal(RAW_PURGE_PAGE, 250);
  assert.equal(LEDGER_SCRUB_PAGE, 128);
});

test("Postgres text purge removes matches across Raw and ledger pages", migrationDbTest, async t => {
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

test("Postgres text purge rolls back earlier writes when a later ledger page times out", migrationDbTest, async t => {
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
          if (sql.includes("ORDER BY e.client, e.event_id") && ++ledgerPages === 2) {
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

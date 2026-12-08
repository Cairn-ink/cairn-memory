import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { RAW_CORRECTION_READ_CASES, rawCorrectionReadFixture } from "@cairn-ink/conformance/raw-correction-read";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { capabilities } from "../../core/src/index.mjs";
import {
  createPostgresCapturePorts, createPostgresDocumentCardStore, createPostgresMemoryCandidates, createPostgresMemoryReads,
  createPostgresMemoryStore, createPostgresPauseStore, createPostgresRawCorrectionStore, createPostgresRawPorts,
  createPostgresRawReads, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

async function open(t) {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  const other = { owner: randomUUID(), namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, other.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true), ($2, true)", [scope.owner, other.owner]);
  const hashSessionKey = (client, sessionId) => createHash("sha256").update(JSON.stringify([client, sessionId])).digest("hex");
  const spanSessionHash = ({ client, sessionId }) => hashSessionKey(client, sessionId);
  const options = { lineageSecret: randomUUID(), hashSessionKey };
  const statements = [];
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { query(sql, values) {
      if (sql.includes("pgroonga_query_escape($8)")) statements.push({ sql, values });
      return connection.query(sql, values);
    }, release: destroy => connection.release(destroy) };
  } });
  const storage = {
    name: "postgres", capabilities: capabilities({ rawArchive: true, rawCorrections: true, rawSpans: true, documentCards: true }),
    uow, capture: createPostgresCapturePorts(options),
    memories: createPostgresMemoryStore(options),
    suppressions: createPostgresSuppressionStore(options),
    pause: createPostgresPauseStore(), keys: { async userKey() { return null; } },
    ...createPostgresMemoryCandidates(options), ...createPostgresMemoryReads(options),
    raw: { ...createPostgresRawPorts(options).raw, ...createPostgresRawReads(options) },
    rawCorrections: createPostgresRawCorrectionStore(options), documentCards: createPostgresDocumentCardStore(options),
  };
  return { pool, storage, scope, other, statements, spanSessionHash, async deny({ client, sessionId, messageId }) {
    await pool.query("INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id) VALUES ($1, $2, $3, $4)",
      [scope.owner, client, sessionId, messageId]);
  } };
}

for (const { title, run } of RAW_CORRECTION_READ_CASES) {
  test(title, migrationDbTest, async t => run(await open(t)));
}

test("Postgres Find drops a stale applied version with the same text and original xmin", migrationDbTest, async t => {
  const fixture = await open(t);
  const { storage, scope, pool } = fixture;
  const f = rawCorrectionReadFixture(fixture);
  const root = await f.seed();
  const first = await f.fix(root, "cobalt", 0);
  const selection = { owner: scope.owner, namespaces: [null] };
  const rank = () => f.read(tx => storage.raw.raw(tx, selection, "instrument", "search", { limit: 10 }));
  const ranked = await rank();
  const readXmin = async () => (await pool.query("SELECT xmin::text AS xmin FROM raw_messages WHERE id = $1", [root.rawId])).rows[0].xmin;
  const beforeXmin = await readXmin();
  await f.fix(root, "cobalt", 1, first);
  assert.equal(await readXmin(), beforeXmin);
  const latest = await rank();
  assert.deepEqual(ranked.segments, latest.segments);
  assert.equal(ranked.segments.length, 1);
  const stale = contextReadTestService({ ...storage, raw: { ...storage.raw, async raw() { return ranked; } } });
  assert.deepEqual((await stale.find(scope, "instrument", { kinds: ["raw"], limit: 10 })).raw, []);
  assert.notEqual(ranked.witnesses.get(root.rawId), latest.witnesses.get(root.rawId));
});

test("Postgres Raw search uses the original pgroonga index with an applied-row anti-join", migrationDbTest, async t => {
  const fixture = await open(t);
  const { pool, scope, statements, storage } = fixture;
  const f = rawCorrectionReadFixture(fixture);
  await f.fix(await f.seed(), "cobalt", 0);
  await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    SELECT 'plan-' || n, $1, 'mcp', 'plan', 'plan-' || n, 'user', 'The ' || CASE n WHEN 1 THEN 'cobalt' ELSE 'generic' END || ' specimen.'
    FROM generate_series(1, 5000) n`, [scope.owner]);
  await pool.query("ANALYZE raw_messages");
  await pool.query("ANALYZE core_raw_applied_text");
  const selection = { owner: scope.owner, namespaces: [null] };
  const ranked = await f.read(tx => storage.raw.raw(tx, selection, "cobalt", "search", { limit: 10 }));
  assert.deepEqual(ranked.segments.map(({ messageId }) => messageId), ["plan-1", "document"]);
  const { sql, values } = statements.at(-1);
  const { rows: [row] } = await pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, values);
  const plan = row["QUERY PLAN"][0].Plan;
  function has(node, predicate) {
    return predicate(node) || (node.Plans ?? []).some(child => has(child, predicate));
  }
  assert.ok(has(plan, node => node["Index Name"] === "raw_messages_content_idx"), JSON.stringify(plan));
  assert.ok(has(plan, node => node["Join Type"] === "Anti" &&
    has(node, child => child["Index Name"] === "raw_messages_content_idx") &&
    has(node, child => child["Relation Name"] === "core_raw_applied_text")));
});

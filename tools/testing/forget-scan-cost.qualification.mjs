// CORE_PG_TEST_URL=... node tools/testing/forget-scan-cost.qualification.mjs base-root head-root [pairs] [profile]
// Each sample times sequential keyed service.forget calls on a fresh owner. CPU covers Node, excluding PostgreSQL.
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { migrationDatabase } from "../../packages/adapter-postgres/test/migration-database.mjs";

const [base, head, pairs = "3", only] = process.argv.slice(2);
assert.ok(process.env.CORE_PG_TEST_URL && base && head && Number.isSafeInteger(+pairs) && +pairs > 0);
const target = "The archivist keeps the blue folio beneath the copper lantern.";
const author = { kind: "mcp", client: null, sessionId: null };
const profiles = [
  { name: "ten-deletes", deletes: 10, rows: 200, lines: 12, mirror: true },
  { name: "forty-deletes", deletes: 40, rows: 200, lines: 12, mirror: true },
  { name: "short", rows: 2000, lines: 1, mirror: true },
  { name: "multiline", rows: 200, lines: 100, mirror: true },
  { name: "ledger-only", rows: 200, lines: 1, mirror: false },
].filter(({ name }) => !only || only === name);
assert.ok(profiles.length, "Unknown forget benchmark profile");

async function prepare(dir, { pool, source }, scope, targets) {
  const load = file => import(pathToFileURL(resolve(dir, "packages", file)).href);
  const { capabilities, userFingerprintKey } = await load("core/src/index.mjs");
  const { createMemoryService } = await load("core/src/service/index.mjs");
  const pg = await load("adapter-postgres/src/index.mjs");
  const key = await userFingerprintKey(randomUUID(), scope.owner, pg.HOSTED_FINGERPRINT_LABELS);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [key], nearDuplicate: false };
  const { raw } = pg.createPostgresRawPorts({ ...options, fingerprintKeys: () => [{ key, pipeline: "core" }] });
  let sql = 0;
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(statement, values) {
      sql++;
      return connection.query(statement, values);
    } };
  } });
  const service = createMemoryService({
    storage: {
      name: "postgres", uow, raw, keys: { async userKey() { return key; } },
      suppressions: pg.createPostgresSuppressionStore(options), pause: pg.createPostgresPauseStore(),
      capabilities: capabilities({ rawArchive: true, fingerprintKey: true, embeddingRequiredOnInsert: true }),
      memories: pg.createPostgresMemoryStore(options), ...pg.createPostgresMemoryReads(options),
    },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(),
      sha256Hex: value => createHash("sha256").update(value).digest("hex"),
      hmacHex: (secret, value) => createHmac("sha256", secret).update(value).digest("hex") },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call() { assert.fail("model call"); } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 }, config: { explicitWindowFence: { enabled: false } },
  });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
    VALUES ($1, true, true)`, [scope.owner]);
  const ids = [];
  for (const text of targets) {
    const saved = await service.save(scope, text, author);
    assert.equal(saved.status, "saved");
    ids.push(saved.item.id);
  }
  return async () => {
    sql = 0;
    const cpu = process.cpuUsage();
    const start = performance.now();
    for (const id of ids) assert.equal((await service.forget(scope, id, author)).status, "forgotten");
    const wallMs = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: Math.round(wallMs), nodeCpuMs: Math.round((user + system) / 1000), sql };
  };
}

async function sample(dir, db, { rows, lines, mirror, deletes = 1 }) {
  const { pool } = db;
  const scope = { owner: randomUUID(), namespace: null };
  const targets = deletes === 1 ? [target] : Array.from({ length: deletes }, (_, i) =>
    "Inventory record " + createHash("sha256").update(String(i)).digest("hex") + ".");
  const forget = await prepare(dir, db, scope, targets);
  const contents = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: lines }, (_, j) => {
      const note = `Maple leaves turn orange in plot ${i} on day ${j}.`;
      return j === 0 && (!mirror || i < deletes) ? targets[i % deletes] + " " + note : note;
    }).join("\n"));
  await pool.query(`INSERT INTO capture_events (user_id, client, session_id, event_id, received_at, raw_request)
    SELECT $1, 'fixture', 'thread', n::text, now(), jsonb_build_object('messages',
      jsonb_build_array(jsonb_build_object('id', n::text, 'role', 'user', 'content', content)))
    FROM unnest($2::text[]) WITH ORDINALITY AS seed(content, n)`, [scope.owner, contents]);
  if (mirror) await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
    SELECT user_id, user_id || event_id, client, session_id, event_id, 'user', raw_request #>> '{messages,0,content}'
    FROM capture_events WHERE user_id = $1`, [scope.owner]);
  await pool.query("ANALYZE raw_messages, capture_events");
  const metrics = await forget();
  const { rows: [counts] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM memories WHERE user_id = $1) AS memories,
    (SELECT count(*)::int FROM raw_messages WHERE user_id = $1) AS retained,
    (SELECT count(*)::int FROM core_forgotten_sources WHERE user_id = $1) AS denied,
    count(*)::int AS events, count(*) FILTER (WHERE raw_request #>> '{messages,0,content}' = '')::int AS blanked
    FROM capture_events WHERE user_id = $1`, [scope.owner]);
  const matches = mirror ? deletes : rows;
  assert.deepEqual(counts, { memories: 0, retained: rows - matches, denied: matches, events: rows, blanked: matches });
  return metrics;
}

const cleanup = [];
try {
  const db = await migrationDatabase({ after: fn => cleanup.push(fn) });
  for (const profile of profiles) {
    const samples = { base: [], head: [] };
    for (let i = 0; i <= +pairs; i++) {
      for (const revision of i % 2 ? ["base", "head"] : ["head", "base"]) {
        const result = await sample(revision === "base" ? base : head, db, profile);
        if (i) samples[revision].push(result);
        console.log(JSON.stringify({ profile: profile.name, revision, pair: i || "warmup", ...result }));
      }
    }
    for (const [revision, results] of Object.entries(samples)) {
      const median = key => {
        const values = results.map(row => row[key]).sort((a, b) => a - b);
        return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
      };
      console.log(JSON.stringify({ profile: profile.name, revision, pairs: results.length,
        median: { wallMs: median("wallMs"), nodeCpuMs: median("nodeCpuMs"), sql: median("sql") } }));
    }
  }
} finally {
  for (const fn of cleanup.reverse()) await fn();
}

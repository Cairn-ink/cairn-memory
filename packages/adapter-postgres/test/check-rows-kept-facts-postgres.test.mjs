import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { coreDigest, factIncarnationBody } from "../../core/src/index.mjs";
import {
  checkRows, createKeptFacts, createPostgresMemoryCandidates, createPostgresMemoryReads,
  createPostgresSuppressionStore, createPostgresUnitOfWork, query, readVisibility,
} from "../src/index.mjs";
import { readEntry, visibilityColumns } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "kept-owner";
const scope = { owner, namespace: null };
const selection = { owner, namespaces: [null] };
const sha = value => createHash("sha256").update(value).digest("hex");
const axis = index => Array.from({ length: 1536 }, (_, position) => Number(position === index));

async function setup(t, forgottenCount) {
  const { pool, source } = await migrationDatabase(t);
  const queries = [];
  const countedSource = {
    async connect() {
      const connection = await source.connect();
      return {
        ...connection,
        query(sql, values) {
          queries.push({ sql, values });
          return connection.query(sql, values);
        },
      };
    },
  };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled) VALUES ($1, true, false)", [owner]);
  for (let i = 0; i < forgottenCount; i++) {
    const text = `forgotten memory ${i}`;
    const embedding = axis(i);
    const digest = await coreDigest(text);
    const fact = {
      ...scope, kind: "text", origin: "forget", actionId: `act-${i}`, mode: "full",
      text: { digests: [digest], embedding },
    };
    const incarnation = sha(factIncarnationBody(fact));
    const uow = createPostgresUnitOfWork(source);
    await uow.run(owner, {}, tx => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
    await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, origin, redaction_version, created_at)
      VALUES ($1, $2, 'text', $3, $4, 'forget', 2, now() - interval '1 day')`,
    [`leg-${i}`, owner, digest.value, JSON.stringify(embedding)]);
  }
  const visibleText = "visible memory on axis 500";
  const hiddenText = "hidden memory near axis 3";
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at)
    VALUES ($1, $2, $3, $4, 'fact', $5, 'test', 'plugin', now()),
           ($6, $2, $7, $8, 'fact', $9, 'test', 'plugin', now())`,
  ["vis", owner, visibleText, sha(visibleText), JSON.stringify(axis(500)),
    "hid", hiddenText, sha(hiddenText), JSON.stringify(axis(3))]);
  return { pool, source, countedSource, queries };
}

test("checkRows and uow share verified brief facts across transactions and invalidate on forget", migrationDbTest, async (t) => {
  const { pool, countedSource, queries } = await setup(t, 40); // 80 forgotten vectors (> MANY_VECTORS)
  const keptFacts = createKeptFacts();
  const uow = createPostgresUnitOfWork(countedSource, { keptFacts });
  const reads = createPostgresMemoryReads();
  const candidates = createPostgresMemoryCandidates();

  const factReads = () => queries.filter(({ sql }) => sql.includes(" AS needs_digests") && !sql.includes("fact_id = ANY($2::text[])")).length;
  const versionChecks = () => queries.filter(({ sql }) => sql.includes("xmin || ctid AS version")).length;

  const entries = await uow.run(owner, { readOnly: true }, async tx => {
    const { rows } = await query(tx, `SELECT ${visibilityColumns(false)} FROM memories WHERE user_id = $1 ORDER BY id`, [owner]);
    return rows.map(row => readEntry(row, owner));
  });
  queries.length = 0;

  // 1. First read-only tx loads brief facts once, and assertVisible reuses them via FACT_VERSIONS.
  await uow.run(owner, { readOnly: true }, async tx => {
    const hydrated = await reads.hydrate.hydrate(tx, selection, [
      { type: "memory", id: "vis", namespace: null },
      { type: "memory", id: "hid", namespace: null },
    ], "read");
    assert.deepEqual(hydrated.map(({ ref }) => ref.id), ["vis"]);
    const fenced = await reads.fence.assertVisible(tx, selection, [
      { type: "memory", id: "vis", namespace: null },
      { type: "memory", id: "hid", namespace: null },
    ], "read");
    assert.deepEqual(fenced.map(({ id }) => id), ["vis"]);
  });
  assert.equal(factReads(), 1);
  assert.equal(versionChecks(), 1);

  // 2. Second read-only tx (lexical + checkRows) reuses the same kept brief facts with 0 extra full fact reads.
  await uow.run(owner, { readOnly: true }, async tx => {
    const lex = await candidates.lexical.lexical(tx, selection, "visible", 5);
    assert.deepEqual(lex.rows.map(({ ref }) => ref.id), ["vis"]);
    const checked = await checkRows((sql, values) => query(tx, sql, values), owner, entries, { keptFacts });
    assert.deepEqual(checked, [{ id: "hid", hidden: true }, { id: "vis", hidden: false }]);
  });
  assert.equal(factReads(), 1);
  assert.ok(versionChecks() >= 3);

  // 3. Writing a new forget immediately invalidates keptFacts via FACT_VERSIONS.
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, origin, redaction_version, created_at)
    VALUES ('forget-vis', $1, 'text', $2, $3, 'forget', 2, now())`,
  [owner, sha("forget vis"), JSON.stringify(axis(500))]);

  await uow.run(owner, { readOnly: true }, async tx => {
    const checked = await checkRows((sql, values) => query(tx, sql, values), owner, entries, { keptFacts });
    assert.deepEqual(checked, [{ id: "hid", hidden: true }, { id: "vis", hidden: true }]);
    const hydrated = await reads.hydrate.hydrate(tx, selection, [{ type: "memory", id: "vis", namespace: null }], "read");
    assert.deepEqual(hydrated, []);
  });
  assert.equal(factReads(), 2);

  // 4. Compare checkRows without keptFacts against whole readVisibility.
  await uow.run(owner, { readOnly: true }, async tx => {
    const q = (sql, values) => query(tx, sql, values);
    const whole = (await (await readVisibility(q, owner)).check(entries)).map(({ memory, hidden }) => ({ id: memory.id, hidden }));
    const checked = await checkRows(q, owner, entries);
    assert.deepEqual(checked, whole);
  });
});

test("empty visibleSelection skips suppression reads when ready and fails closed when legacy is pending", migrationDbTest, async (t) => {
  const { pool, countedSource, queries } = await setup(t, 5);
  const uow = createPostgresUnitOfWork(countedSource);
  const reads = createPostgresMemoryReads();

  queries.length = 0;
  const missing = await uow.run(owner, { readOnly: true }, tx =>
    reads.hydrate.hydrate(tx, selection, [{ type: "memory", id: "does-not-exist", namespace: null }], "read"));
  assert.deepEqual(missing, []);
  assert.equal(queries.filter(({ sql }) => sql.includes(" AS needs_digests")).length, 0);

  // Pending legacy suppression must still fail closed with ineligible even when 0 memories matched.
  await pool.query("UPDATE core_owner_state SET legacy_facts_ready = false WHERE user_id = $1", [owner]);
  await assert.rejects(
    uow.run(owner, { readOnly: true }, tx =>
      reads.hydrate.hydrate(tx, selection, [{ type: "memory", id: "does-not-exist", namespace: null }], "read")),
    { code: "ineligible" },
  );
  await assert.rejects(
    uow.run(owner, { readOnly: true }, tx => checkRows((sql, values) => query(tx, sql, values), owner, [])),
    { code: "ineligible" },
  );
});

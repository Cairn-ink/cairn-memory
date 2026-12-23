import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { hostedV1Digest } from "../../core/src/index.mjs";
import {
  createPostgresMemoryReads, createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "owner";
const scope = { owner, namespace: null };
const sha = value => createHash("sha256").update(value).digest("hex");
const axis = index => Array.from({ length: 1536 }, (_, position) => Number(position === index));

/** The cosine distance of each memory to one forgotten vector. The matcher hides up to 0.2, plus its tolerance. */
const distances = [0, 0.05, 0.19, 0.1999, 0.2, 0.2000005, 0.2001, 0.2005, 0.21, 0.3, 0.6, 1];
const hidesAt = distance => distance <= 0.2000005;

/** A unit vector at this distance from forgotten vector `near`, and at distance 1 from every other one. */
function vectorAt(distance, near, own) {
  const values = axis(near), cosine = 1 - distance;
  values[near] = cosine;
  values[own] = Math.sqrt(1 - cosine * cosine);
  return JSON.stringify(values);
}

async function open(t, count, forgotten) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, index_revision, legacy_facts_ready) VALUES ($1, 11, true)", [owner]);
  const memories = Array.from({ length: count }, (_, index) => {
    // Every topic, and the unfiled memories, get a run of all the distances.
    const distance = distances[index % distances.length], group = Math.floor(index / distances.length) % 5;
    return { id: `m${String(index).padStart(4, "0")}`, distance, embedding: vectorAt(distance, index % forgotten, 200 + index),
      kind: "plugin", hidden: hidesAt(distance), topic: group === 4 ? null : `t${group}` };
  });
  // An explicit save made after the forget may repeat it. A memory without a direction cannot be compared.
  memories.push({ id: "saved-again", distance: 0, embedding: vectorAt(0, 1, 1999 - 500), kind: "mcp", hidden: false, topic: "t1" });
  memories.push({ id: "no-direction", distance: NaN, embedding: JSON.stringify(Array(1536).fill(0)), kind: "plugin", hidden: true, topic: "t2" });
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, created_at, updated_at)
    SELECT id, $1, 'Record ' || id, encode(sha256(id::bytea), 'hex'), 'fact', embedding::vector, 'fixture', kind,
      CASE WHEN kind = 'mcp' THEN now() ELSE now() - interval '2 days' END, now() - rank * interval '1 second'
    FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS x(id, embedding, kind, rank)`,
  [owner, memories.map(({ id }) => id), memories.map(({ embedding }) => embedding), memories.map(({ kind }) => kind)]);
  await pool.query(`INSERT INTO topics (user_id, id, level, title, title_key)
    SELECT $1, id, 1, 'Title ' || id, 'title ' || id FROM unnest(ARRAY['t0', 't1', 't2', 't3']) AS x(id)`, [owner]);
  // Without this record an engine cannot tell where a title came from, and withholds it.
  await pool.query(`INSERT INTO topic_title_card_provenance (user_id, topic_id, card_sources)
    SELECT user_id, id, '[]'::jsonb FROM topics WHERE user_id = $1
    ON CONFLICT (user_id, topic_id) DO UPDATE SET card_sources = EXCLUDED.card_sources`, [owner]);
  await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status, attempts)
    SELECT $1, id, 1, CASE WHEN topic IS NULL THEN 'unfiled' ELSE 'filed' END, 0 FROM unnest($2::text[], $3::text[]) AS x(id, topic)`,
  [owner, memories.map(({ id }) => id), memories.map(({ topic }) => topic)]);
  await pool.query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
    SELECT $1, id, topic, 1 FROM unnest($2::text[], $3::text[]) AS x(id, topic) WHERE topic IS NOT NULL`,
  [owner, memories.map(({ id }) => id), memories.map(({ topic }) => topic)]);
  // A title needs all its sources. Those of t0 include hidden memories.
  const titled = memories.filter(({ topic, hidden }) => topic === "t0" || (topic && !hidden));
  await pool.query(`INSERT INTO topic_title_sources (user_id, topic_id, memory_id, memory_revision)
    SELECT $1, topic, id, 1 FROM unnest($2::text[], $3::text[]) AS x(id, topic)`,
  [owner, titled.map(({ id }) => id), titled.map(({ topic }) => topic)]);
  // The host's own rows, and one that the engine wrote.
  await pool.query(`INSERT INTO suppressions (id, user_id, kind, text_hash, embedding, origin, created_at)
    SELECT 'f' || rank, $1, 'text', encode(sha256(('forgotten ' || rank)::bytea), 'hex'), embedding::vector, 'forget', now() - interval '1 day'
    FROM unnest($2::text[]) WITH ORDINALITY AS x(embedding, rank)`,
  [owner, Array.from({ length: forgotten - 1 }, (_, index) => JSON.stringify(axis(index + 1)))]);
  const { run } = createPostgresUnitOfWork(source);
  await run(owner, {}, async tx => createPostgresSuppressionStore().writeFact(tx, { ...scope, kind: "text", origin: "forget",
    mode: "full", actionId: "first", text: { digests: [await hostedV1Digest("forgotten 0")], embedding: axis(0) } }, sha("first")));

  /** The memories whose vectors the engine loaded. */
  const loaded = new Set();
  const watched = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { release: connection.release, async query(...args) {
      const result = await connection.query(...args);
      for (const { rows = [] } of [result].flat()) for (const row of rows) if (row.id && row.embedding) loaded.add(row.id);
      return result;
    } };
  } });
  const near = memories.filter(({ distance }) => !(distance > 0.201)).map(({ id }) => id);
  return { memories, near, visible: memories.filter(({ hidden }) => !hidden), loaded,
    read: fn => watched.run(owner, { readOnly: true }, fn), write: fn => watched.run(owner, { pauseLock: true }, fn) };
}

const ids = rows => rows.map(({ id }) => id).sort();
const byTopic = visible => ["t0", "t1", "t2", "t3"].map(topic => [topic, visible.filter(row => row.topic === topic).length]);
const titles = items => items.map(({ id, title }) => [id, title]).sort();

// A few memories, fewer memories than forgotten vectors, and more of them with the forgotten ones in two statements.
for (const [count, forgotten, direct] of [[90, 5, true], [140, 150, true], [700, 70, false]]) {
  test(`topic reads agree with the memory reads for ${count} memories and ${forgotten} forgotten vectors`, { ...migrationDbTest, timeout: 120_000 }, async t => {
    const { memories, near, visible, loaded, read, write } = await open(t, count, forgotten);
    const store = createPostgresTopicStore(), reads = createPostgresMemoryReads();
    const reference = await read(async tx => {
      const found = [];
      let cursor = null;
      do {
        const page = await reads.recent.recent(tx, { owner, namespaces: [null] }, { cursor, limit: 100 });
        found.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return found;
    });
    assert.deepEqual(ids(reference), ids(visible));
    assert.ok(visible.length > 20 && memories.length - visible.length > 20);

    const expected = [["t0", null], ["t1", "Title t1"], ["t2", "Title t2"], ["t3", "Title t3"]];
    const catalog = tx => store.catalog(tx, scope, { cursor: null, limit: 10 });
    const checks = {
      counts: () => read(async tx => assert.equal((await store.memoryCounts(tx, scope)).memoryCount, visible.length)),
      unfiled: () => read(async tx => {
        const { count: total, items } = await store.unfiled(tx, scope, { cursor: null, limit: 50 });
        const rows = visible.filter(({ topic }) => topic === null);
        assert.equal(total, rows.length);
        for (const { id } of items) assert.ok(rows.some(row => row.id === id), id);
      }),
      catalog: () => read(async tx => assert.deepEqual(titles((await catalog(tx)).items), expected)),
      "locked catalog": () => write(async tx => assert.deepEqual(titles((await catalog(tx)).items), expected)),
      list: () => read(async tx => {
        const { items } = await store.list(tx, scope, { cursor: null, limit: 10 });
        assert.deepEqual(items.map(({ id, memberCount }) => [id, memberCount]).sort(), byTopic(visible));
        assert.deepEqual(titles(items), expected);
        for (const id of items.flatMap(item => item.newestMemberIds)) assert.ok(visible.some(row => row.id === id), id);
      }),
      "hosted list": () => read(async tx => {
        const { items } = await store.list(tx, scope, { projection: "hosted", cursor: null, limit: 10 });
        assert.deepEqual(items.map(({ id, memberCount }) => [id, memberCount]).sort(), byTopic(visible));
        assert.deepEqual(titles(items), expected);
      }),
      regroup: () => read(async tx => {
        const { topics } = await store.regroupSnapshot(tx, scope);
        assert.deepEqual(topics.map(({ id, members }) => [id, members]), byTopic(visible));
        assert.deepEqual(titles(topics), expected);
      }),
    };
    for (const [name, check] of Object.entries(checks)) {
      loaded.clear();
      await check();
      if (direct) continue;
      assert.ok(loaded.size > 0, name);
      assert.deepEqual([...loaded].filter(id => !near.includes(id)), [], `${name} loads other vectors`);
    }
  });
}

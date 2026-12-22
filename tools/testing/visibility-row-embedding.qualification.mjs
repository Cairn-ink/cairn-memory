// Cost of decoding forget facts for row visibility checks, on the read paths that now decode facts with an
// unfrozen embedding: hydrate (read), fence.assertVisible, recent (first page) and lexical candidates, and of
// vector candidates (find), which send the facts' vectors back to PostgreSQL.
// Run with node --expose-gc <this file> base-root head-root [pairs] [sizes] and CORE_PG_TEST_URL.
// FACTS lists forget-fact counts per owner (default 0,221,859); 0 is the run without the trigger. LEGACY=1 also
// stores each fact as a legacy suppression row with the same vector, owner state ready but not reconciled, so
// visibility reads both halves. readFence is one request's read and fence checks in one read-only run (hydrate,
// then fence.assertVisible on the same refs). peakMB is the heapUsed peak over a full-GC floor while CONCURRENCY
// (default 10) calls of a path run at once; totalMB is the same for heapUsed plus V8's external memory (ArrayBuffers,
// such as binary parameters and the driver's outgoing message buffers), sampled together. retainedMB is also given
// after readFence, inside its run.
// Each owner holds `size` memories (mixed Chinese and English text, 1536-d embeddings) and FACTS full text
// forget facts with 1536-d embeddings. ANALYZE runs after every seed, outside the timed window, and
// autovacuum is off. Each root loads its own production modules; the database and owners are shared, and
// every pair alternates which revision goes first. retainedMB is the heap still held, after a full GC,
// inside the read-only transaction right after the hydrate call (its fact caches are still alive).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import v8 from "node:v8";

const [base, head, pairText = "10", sizeList = "1000,4000"] = process.argv.slice(2);
assert.ok(base && head, "usage: node --expose-gc <tool> base-root head-root [pairs] [sizes]");
assert.equal(typeof globalThis.gc, "function", "run with --expose-gc");
const pairs = Number(pairText);
const sizes = sizeList.split(",").map(Number);
const factCounts = (process.env.FACTS ?? "0,221,859").split(",").map(Number);
const legacy = process.env.LEGACY === "1";
const concurrency = Number(process.env.CONCURRENCY ?? 10);
const load = (root, path) => import(pathToFileURL(resolve(root, "packages", path)).href);
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const emit = row => console.log(JSON.stringify(row));
const templates = [
  i => `第${i}則：今天在窯爐旁整理工具，記得補貨（第 ${i % 7 + 1} 段）。Also, check the glaze supplies before Friday.`,
  i => `Meeting note ${i}: 下週二和設計組討論首頁改版，記得帶上第 ${i % 4 + 1} 季的數據！Bring the mock-ups.`,
  i => `旅行清單 ${i}：護照、充電器、雨傘；don't forget the hotel booking and 給阿姨的伴手禮。`,
  i => `Reading log ${i} — 讀完《海邊的卡夫卡》第 ${i % 49 + 1} 章, notes on memory and 時間的形狀.`,
];
/** Deterministic unit vector. @param {number} seed */
function unit(seed) {
  let x = seed * 2654435761 % 4294967296;
  const v = Array.from({ length: 1536 }, () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 - 0.5; });
  const n = Math.hypot(...v);
  return v.map(value => Math.round(value / n * 1e6) / 1e6);
}

const roots = { base, head };
const mods = {};
for (const [name, root] of Object.entries(roots)) {
  mods[name] = { pg: await load(root, "adapter-postgres/src/index.mjs"), core: await load(root, "core/src/index.mjs") };
}
const { migrationDatabase } = await load(head, "adapter-postgres/test/migration-database.mjs");
const cleanup = [];
const db = await migrationDatabase({ after: fn => cleanup.push(fn) });
try {
  const { rows: [server] } = await db.pool.query("SELECT current_setting('server_version_num') AS version");
  emit({ kind: "server", version: server.version, node: process.version, sizes, factCounts, pairs, legacy, concurrency });
  const { rows: tables } = await db.pool.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'`);
  for (const { relname } of tables) await db.pool.query(`ALTER TABLE public."${relname}" SET (autovacuum_enabled = false)`);
  const ports = Object.fromEntries(Object.entries(mods).map(([name, { pg }]) => [name, {
    run: pg.createPostgresUnitOfWork(db.source).run, reads: pg.createPostgresMemoryReads(), candidates: pg.createPostgresMemoryCandidates(),
  }]));
  const results = [];
  for (const size of sizes) {
    for (const facts of factCounts) {
      const owner = `owner-${size}-${facts}`;
      const selection = { owner, namespaces: [null] };
      await db.pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
      if (legacy) {
        await db.pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
          VALUES ($1, true, false)`, [owner]);
      }
      for (let start = 0; start < size; start += 200) {
        const ids = [], texts = [], hashes = [], vectors = [];
        for (let i = start; i < Math.min(size, start + 200); i++) {
          const text = templates[i % templates.length](i);
          ids.push(`${owner}-m-${i}`); texts.push(text); hashes.push((await mods.head.core.coreDigest(text)).value);
          vectors.push(JSON.stringify(unit(i + 1)));
        }
        await db.pool.query(`INSERT INTO memories (id, user_id, core_namespace, text, text_hash, kind, source_kind,
            source_client, source_session_id, embedding, embedding_model)
          SELECT id, $1, NULL, text, hash, 'fact', 'mcp', 'client', 'session', vec::vector, 'test'
          FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS t(id, text, hash, vec)`, [owner, ids, texts, hashes, vectors]);
      }
      const store = mods.head.pg.createPostgresSuppressionStore();
      /** @type {string[][]} */
      const legacyRows = [];
      for (let start = 0; start < facts; start += 100) {
        await ports.head.run(owner, {}, async tx => {
          for (let i = start; i < Math.min(facts, start + 100); i++) {
            const fact = {
              owner, namespace: null, kind: "text", origin: "forget", actionId: `forget-${i}`, mode: "full",
              text: { digests: [await mods.head.core.coreDigest(`被遺忘的第 ${i} 句 forgotten sentence ${i}`)], embedding: unit(100000 + i) },
            };
            const incarnation = createHash("sha256").update(mods.head.core.factIncarnationBody(fact)).digest("hex");
            await store.writeFact(tx, fact, incarnation);
            if (legacy) legacyRows.push([`${owner}-legacy-${i}`, fact.text.digests[0].value, JSON.stringify(fact.text.embedding)]);
          }
        });
      }
      for (let start = 0; start < legacyRows.length; start += 100) {
        const batch = legacyRows.slice(start, start + 100);
        await db.pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, created_at)
          SELECT id, $1, 'text', 'forget', hash, vec::vector, now() FROM unnest($2::text[], $3::text[], $4::text[]) AS t(id, hash, vec)`,
        [owner, batch.map(row => row[0]), batch.map(row => row[1]), batch.map(row => row[2])]);
      }
      await db.pool.query("ANALYZE");
      const refs = Array.from({ length: 20 }, (_, k) => ({ type: "memory", id: `${owner}-m-${(k * 97) % size}`, namespace: null }));
      const paths = {
        hydrate: ({ reads }, tx) => reads.hydrate.hydrate(tx, selection, refs, "read"),
        assertVisible: ({ reads }, tx) => reads.fence.assertVisible(tx, selection, refs),
        recent: ({ reads }, tx) => reads.recent.recent(tx, selection, { cursor: null, limit: 20 }),
        lexical: ({ candidates }, tx) => candidates.lexical.lexical(tx, selection, "note", 10),
        vector: ({ candidates }, tx) => candidates.vector.vector(tx, selection, Float32Array.from(unit(7)), "test", 50),
        readFence: async ({ reads }, tx) => {
          await reads.hydrate.hydrate(tx, selection, refs, "read");
          return reads.fence.assertVisible(tx, selection, refs);
        },
      };
      const peakPaths = ["vector", "readFence"];
      const times = {}, visible = {}, retained = {}, peaks = {}, totals = {};
      for (let pair = 0; pair < pairs + 1; pair++) {
        const order = pair % 2 ? ["head", "base"] : ["base", "head"];
        for (const revision of order) {
          for (const [path, call] of Object.entries(paths)) {
            globalThis.gc();
            const started = performance.now();
            const out = await ports[revision].run(owner, { readOnly: true }, tx => call(ports[revision], tx));
            const ms = performance.now() - started;
            const count = Array.isArray(out) ? out.length : (out?.items ?? out?.rows)?.length ?? null;
            (visible[`${path}:${revision}`] ??= new Set()).add(count);
            if (pair > 0) (times[`${path}:${revision}`] ??= []).push(ms);
          }
          for (const path of ["hydrate", "readFence"]) {
            globalThis.gc();
            const before = process.memoryUsage().heapUsed;
            await ports[revision].run(owner, { readOnly: true }, async tx => {
              await paths[path](ports[revision], tx);
              globalThis.gc();
              if (pair > 0) (retained[`${path}:${revision}`] ??= []).push((process.memoryUsage().heapUsed - before) / 1048576);
            });
          }
          for (const path of peakPaths) {
            globalThis.gc();
            const floorStats = v8.getHeapStatistics();
            const floor = floorStats.used_heap_size, floorTotal = floor + floorStats.external_memory;
            let peak = floor, peakTotal = floorTotal;
            const sample = () => {
              const stats = v8.getHeapStatistics();
              peak = Math.max(peak, stats.used_heap_size);
              peakTotal = Math.max(peakTotal, stats.used_heap_size + stats.external_memory);
            };
            const sampler = setInterval(sample, 1);
            await Promise.all(Array.from({ length: concurrency }, () =>
              ports[revision].run(owner, { readOnly: true }, tx => paths[path](ports[revision], tx))));
            clearInterval(sampler);
            sample();
            if (pair > 0) (peaks[`${path}:${revision}`] ??= []).push((peak - floor) / 1048576);
            if (pair > 0) (totals[`${path}:${revision}`] ??= []).push((peakTotal - floorTotal) / 1048576);
          }
        }
      }
      for (const path of Object.keys(paths)) {
        assert.deepEqual([...visible[`${path}:base`]], [...visible[`${path}:head`]], `${path}: both revisions return the same count`);
        const row = { kind: "cell", size, facts, path, baseMs: +median(times[`${path}:base`]).toFixed(2),
          headMs: +median(times[`${path}:head`]).toFixed(2), returned: [...visible[`${path}:head`]][0] };
        row.deltaMs = +(row.headMs - row.baseMs).toFixed(2);
        emit(row); results.push(row);
      }
      for (const path of ["hydrate", "readFence"]) {
        emit({ kind: "retained", size, facts, path, baseMB: +median(retained[`${path}:base`]).toFixed(1), headMB: +median(retained[`${path}:head`]).toFixed(1) });
      }
      for (const path of peakPaths) {
        emit({ kind: "peak", size, facts, path, concurrency, baseMB: +median(peaks[`${path}:base`]).toFixed(1), headMB: +median(peaks[`${path}:head`]).toFixed(1),
          baseTotalMB: +median(totals[`${path}:base`]).toFixed(1), headTotalMB: +median(totals[`${path}:head`]).toFixed(1) });
      }
    }
  }
  const worst = results.reduce((a, b) => (b.deltaMs > a.deltaMs ? b : a));
  emit({ kind: "summary", cells: results.length, worstDeltaMs: worst.deltaMs, worst: `${worst.path} ${worst.size}/${worst.facts}` });
} finally {
  for (const fn of cleanup.reverse()) await fn();
}

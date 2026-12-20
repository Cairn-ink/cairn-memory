// Usage: node ...qualification.mjs BASE_ROOT HEAD_ROOT memory|sqlite|postgres SIZE [REPETITIONS]
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [base, head, adapter, size, repeat = "20"] = process.argv.slice(2);
const count = Number(size), repetitions = Number(repeat);
assert.ok(["memory", "sqlite", "postgres"].includes(adapter) && Number.isSafeInteger(count) && count > 0 &&
  Number.isSafeInteger(repetitions) && repetitions > 0);
const now = 1_735_689_600_000;
const sha = s => createHash("sha256").update(s).digest("hex");
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const author = { kind: "mcp", client: null, sessionId: null };
const contact = "Ferry terminal contact: deck@example.org.";
const redacted = "Ferry terminal contact: [REDACTED].";
const miss = "An unrelated boatyard phone number is [REDACTED].";
const shapeNames = ["empty", "unmarked", "marked-miss", "marked-hit"];
const plan = [
  "Remember this maintenance plan for the community workshop.",
  "The hatch opens at 8 each morning.",
  "Inspect the fittings after opening and record the results in the log.",
  "Clean the workbench after the inspection and leave the aisle clear.",
].join("\n");
const change = "The hatch now opens at 10.";
const dimensions = adapter === "postgres" ? 1536 : 4;
const vector = Float32Array.from({ length: dimensions }, (_, index) => Number(index === 0));
const embedding = { model: "fixture", vector };
const load = async () => { while (Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]) > 14) await sleep(10000); };
const cleanup = [];
let work;
// SQLite statements carry the tree they came from. Only the sampled tree counts:
// the other tree's background work (for example a vector cache rebuild after
// seeding) must not land in this sample.
let sampling = null, activity = 0;
const treeUrl = root => pathToFileURL(root).href;
const roots = new Set([treeUrl(base), treeUrl(head)]), strangers = new Set();
globalThis[Symbol.for("cairn.qualification.sqliteRow")] = origin => { if (work && origin === sampling) work.rows++; };
globalThis[Symbol.for("cairn.qualification.sqlite")] = (sql, key, result, origin) => {
  activity++;
  if (!roots.has(origin)) strangers.add(origin);
  if (!work || origin !== sampling || !["get", "all", "iterate", "run"].includes(key)) return;
  statement(sql);
  if (key !== "iterate") work.rows += key === "all" ? result.length : Number(!!result);
};
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url.endsWith("/adapter-sqlite/src/port-scope.mjs")) {
      const anchor = "const result = Reflect.apply(invoke, target, args);";
      const origin = JSON.stringify(url.split("/packages/")[0]);
      const input = Buffer.from(loaded.source).toString();
      assert.ok(input.includes(anchor));
      return { ...loaded, source: input.replace("const result = iterator.next();",
        "const result = iterator.next(); if (!result.done) " +
        'globalThis[Symbol.for("cairn.qualification.sqliteRow")](' + origin + ');').replace(anchor, anchor +
        'globalThis[Symbol.for("cairn.qualification.sqlite")](sql, key, result, ' + origin + ');') };
    }
    return loaded;
  },
});

function statement(sql) {
  if (!work) return;
  work.statements++;
  work.sqlBytes += Buffer.byteLength(sql);
}
async function fixture(root, shape, owner) {
  const get = path => import(pathToFileURL(resolve(root, "packages", path)));
  const core = await get("core/src/index.mjs");
  const { createMemoryService } = await get("core/src/service/index.mjs");
  const scope = { owner, namespace: null };
  const features = { rawArchive: true, semanticRetrieval: true, documentCards: true };
  let storage, db;
  if (adapter === "memory") {
    const { createMemoryAdapter } = await get("adapter-memory/src/index.mjs");
    storage = createMemoryAdapter({ now: () => now, capabilities: { ...features, fingerprintKey: false, inspect: true } });
  } else if (adapter === "sqlite") {
    const { scratch } = await get("adapter-sqlite/test/storage-fixtures.mjs");
    const { createSqliteAdapter } = await get("adapter-sqlite/src/adapter.mjs");
    const { openStorage } = await get("adapter-sqlite/src/schema/open.mjs");
    const file = scratch();
    cleanup.push(() => file.remove());
    const db = await openStorage(file.path);
    storage = createSqliteAdapter(db, { now: () => now, capabilities: features });
    cleanup.push(() => storage.close());
  } else {
    const pg = await get("adapter-postgres/src/index.mjs");
    const { migrationDatabase } = await get("adapter-postgres/test/migration-database.mjs");
    db = await migrationDatabase({ after(fn) { cleanup.push(fn); } });
    const { pool, source } = db;
    await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state(user_id, legacy_facts_ready) VALUES ($1,true)", [owner]);
    const options = { lineageSecret: randomUUID(), nearDuplicate: false,
      hashSessionKey: (c, s) => sha(JSON.stringify([c, s])), fingerprintKeys: () => [] };
    const uow = pg.createPostgresUnitOfWork({ async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        statement(sql);
        if (work) work.roundTrips++;
        const result = await connection.query(sql, values);
        if (work) work.rows += result.rows?.length ?? 0;
        return result;
      } };
    } });
    const ports = pg.createPostgresRawPorts(options);
    storage = { name: adapter, uow, keys: pg.createPostgresFingerprintKeyProvider(null, { uow }),
      capabilities: core.capabilities({ ...features, embeddingRequiredOnInsert: true, sessionLineage: true }),
      sessionLineage: ports.sessionLineage,
      pause: pg.createPostgresPauseStore(), memories: pg.createPostgresMemoryStore(options),
      raw: { ...ports.raw, ...pg.createPostgresRawReads(options) },
      capture: pg.createPostgresCapturePorts({ ...options, now: () => now }),
      suppressions: pg.createPostgresSuppressionStore(options),
      ...pg.createPostgresMemoryCandidates(options), ...pg.createPostgresMemoryReads(options) };
    // As in conformance-postgres, compose the memory fence with the card store.
    const { documentCardVisible } = await get("core/src/routing/index.mjs");
    const cards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
    storage.documentCards = cards;
    const fence = storage.fence;
    storage.fence = { ...fence, async assertVisible(tx, selection, refs, intent) {
      const visible = await fence.assertVisible(tx, selection, refs.filter(r => r.type !== "card"), intent);
      const targets = refs.filter(r => r.type === "card" && selection.namespaces.includes(r.namespace));
      const inputs = await cards.visibilityInputs(tx, scope, targets, { requireRaw: true });
      for (const [i, input] of inputs.entries()) {
        if (input && (await documentCardVisible(input)).visible) visible.push(targets[i]);
      }
      return visible;
    } };
  }
  function observe(port, method, field) {
    const original = storage[port];
    storage[port] = { ...original, [method](...args) {
      if (work) work[field(args)]++;
      return original[method](...args);
    } };
  }
  observe("pause", "get", args => args.length >= 3 ? "pauseWithThird" : "pauseWithoutThird");
  observe("fence", "visibleSources", () => "visibleSources");
  const cards = storage.documentCards;
  storage.documentCards = { ...cards, async amend(...args) {
    work.apply++;
    const result = await cards.amend(...args);
    if (result.status === "inserted") work.inserted++;
    if (result.status === "hidden_card") work.refused++;
    return result;
  } };
  let cardId;
  const diagnostics = [];
  const service = createMemoryService({ storage,
    documentCardSessionKey: ({ client, sessionId }) => adapter === "postgres"
      ? sha(JSON.stringify([client, sessionId])) : storage.hashSessionKey?.(scope, client, sessionId) ?? sessionId,
    clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha,
      hmacHex: (k,v) => createHmac("sha256", k).update(v).digest("hex") },
    diagnostics: entry => diagnostics.push(entry),
    // Allow a full send refresh even on slow qualification hosts.
    config: { deadlines: { extract: 120_000 }, documentCards: { enabled: true, amendments: true }, explicitWindowFence: { enabled: false } },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: {
      model: "fixture", countTokens: () => 1, contextWindow: 32768,
      async call() { return { items: [] }; },
      async detectChanges({ input }) {
        work.detect++;
        if (!input.includes(change)) return { changes: [] };
        work.detectSawTurn++;
        return { changes: [{ card_id: cardId, quote: change, new_value: change }] };
      },
      async verifyChange({ input }) {
        work.verify++;
        if (input.includes(change)) work.verifySawTurn++;
        return { applies: true, line: change };
      },
    },
    embedder: { model: "fixture", dimensions, async embed(texts) { return texts.map(() => vector); } },
  });
  const { memories, uow, documentCards } = storage;
  const read = cb => uow.run(owner, { readOnly: true }, cb);
  const write = cb => uow.run(owner, { pauseLock: true }, cb);
  const enqueue = async (event, input) => {
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [input] })).status, "accepted");
  };
  const turn = (id, content) => ({ id, content, role: "user", occurredAtMs: now + 86_400_000 });
  const first = { client: "desk", sessionId: "plan", eventId: "plan" };
  await enqueue(first, { ...turn("plan", plan), occurredAtMs: now });
  const seeded = await service.runCapture(scope, first);
  assert.equal(seeded.status, "done", json(seeded));
  assert.equal(seeded.result.memories.length, 0);
  const earlier = await read(tx => documentCards.list(tx, scope));
  assert.equal(earlier.length, 1, json(diagnostics));
  cardId = earlier[0].id;

  // Authenticate a clean turn at its root. A second client holds the sensitive copy.
  // Only the fresh child event runs extraction, never the root or a completed replay.
  const parent = { client: "desk", sessionId: "mcp-save:root" };
  const message = turn("source", change);
  const key = { client: "desk", sessionId: "capture", eventId: "capture" };
  await enqueue({ ...parent, client: "mcp", eventId: "copy" }, turn(message.id, contact));
  await service.importRawMessages(scope, [{ ...parent, messages: [message] }]);
  await enqueue({ ...parent, eventId: "root" }, message);
  await enqueue(key, message);
  await write(async tx => {
    for (let i = 0; i < count; i++) {
      const text = "Notebook marina inventory " + i;
      await memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha(text.toLowerCase()), source: author, kind: "fact", origin: "explicit",
        confidence: 1, embedding,
      }, [], i + 1);
    }
    if (shape === "empty") return;
    for (let i = 0; i < count; i++) {
      const marked = i === count - 1 && shape.startsWith("marked-");
      const text = marked ? (shape === "marked-hit" ? redacted : miss) : "Unrelated inventory entry " + i;
      const fact = { ...scope, actionId: "text-" + i, origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await core.hostedV1Digest(text)], ...(marked && { maskedSpans: 1 }) } };
      await storage.suppressions.writeFact(tx, fact, sha(core.factIncarnationBody(fact)));
    }
  });
  if (db) await db.pool.query("ANALYZE");
  return { root, run: () => service.runCapture(scope, key), async check(result, sample) {
    assert.equal(result.status, "done", json(result));
    const card = await read(tx => documentCards.get(tx, scope, cardId));
    sample.visibleAmendment = Number(card?.amendments.some(a => a.quote === change && a.sentence === change) ?? false);
    sample.applied = Number(sample.inserted === 1 && !json(diagnostics).includes("amend_failed"));
    if (shape !== "marked-hit") {
      assert.deepEqual([sample.detectSawTurn, sample.verifySawTurn, sample.apply, sample.applied, sample.visibleAmendment],
        [1, 1, 1, 1, 1], json({ root, shape, diagnostics, sample }));
    } else if (root === head) {
      assert.equal(sample.detectSawTurn + sample.verifySawTurn + sample.applied, 0);
    }
  } };
}

const percentile = (values, p) => [...values].sort((a,b) => a - b)[Math.ceil(values.length * p) - 1];
function summary(samples) {
  const times = samples.map(sample => sample.ms);
  const mean = Object.fromEntries(Object.keys(samples[0]).map(field =>
    [field, samples.reduce((sum, item) => sum + item[field], 0) / samples.length]));
  return { p50: percentile(times, 0.5), p95: percentile(times, 0.95), mean, applied: mean.applied === 1, appliedCount: samples.filter(s => s.applied).length };
}

// Wait until no storage statement runs for one window, so background work started
// by seeding or by the previous sample finishes outside every measurement.
// A seeded SQLite store rebuilds its vector cache in short background slices, which can take
// longer than 10 s on a busy machine. Allow up to 120 s and report the wait on stderr.
async function quiesce() {
  const started = performance.now();
  for (let window = 0; window < 4800; window++) {
    const seen = activity;
    await sleep(25);
    if (activity === seen) {
      if (window > 40) console.error(JSON.stringify({ quiesceMs: Math.round(performance.now() - started) }));
      return;
    }
  }
  throw new Error("Background storage work did not settle");
}
async function sample(tree) {
  if (adapter === "sqlite") await quiesce();
  sampling = treeUrl(tree.root);
  const captured = { statements: 0, roundTrips: 0, rows: 0, sqlBytes: 0,
    pauseWithThird: 0, pauseWithoutThird: 0, visibleSources: 0, detect: 0, verify: 0, apply: 0, inserted: 0, refused: 0,
    detectSawTurn: 0, verifySawTurn: 0 };
  work = captured;
  const begin = performance.now();
  const result = await tree.run();
  captured.ms = performance.now() - begin;
  work = undefined;
  await tree.check(result, captured);
  return captured;
}

try {
  for (const shape of shapeNames) {
    const samples = [[], []];
    for (let i = -2; i < repetitions; i++) {
      console.error(json({ shape, pair: i + 1, repetitions, time: Date.now() }));
      await load();
      const owner = "write-" + randomUUID();
      try {
        const trees = [await fixture(base, shape, owner), await fixture(head, shape, owner)];
        for (const side of (i % 2 === 0 ? [0, 1] : [1, 0])) {
          const current = await sample(trees[side]);
          console.error(json({ shape, pair: i + 1, side, ms: current.ms, time: Date.now() }));
          if (i >= 0) samples[side].push(current);
        }
      } finally {
        while (cleanup.length) await cleanup.pop()();
      }
    }
    const [before, after] = samples.map(summary);
    const delta = {};
    for (const stat of ["p50", "p95"]) {
      const ms = after[stat] - before[stat];
      delta[stat] = { ms, percent: 100 * ms / before[stat] };
    }
    console.log(json({ adapter, count, shape, route: "runCapture", repetitions, initialMemories: count,
      textFacts: shape === "empty" ? 0 : count, base: before, head: after, delta }));
  }
} finally {
  hooks.deregister();
}
assert.equal(strangers.size, 0);
console.log(json({ adapter, count, rc: 0 }));
process.exitCode = 0;

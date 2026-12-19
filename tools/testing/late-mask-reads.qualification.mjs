// Usage: node ...qualification.mjs BASE_ROOT HEAD_ROOT memory|sqlite|postgres SIZE [REPETITIONS]
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [base, head, adapter, size, repeat = "20"] = process.argv.slice(2);
const count = Number(size), repetitions = Number(repeat);
assert.ok(["memory", "sqlite", "postgres"].includes(adapter) && count >= 8 && repetitions > 0);
const now = 1_735_689_600_000;
const sha = s => createHash("sha256").update(s).digest("hex");
const page = { cursor: null, limit: 10 };
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const author = { kind: "mcp", client: null, sessionId: null };
const contact = "Ferry terminal contact: deck@example.org.";
const redacted = "Ferry terminal contact: [REDACTED].";
const miss = "An unrelated boatyard phone number is [REDACTED].";
const overflow = Array.from({ length: 110 }, (_, i) => `Kiln order ${2100 + i} costs $24.50.`).join(" ");
const shapeNames = ["empty", "unmarked", "miss", "hit", "unavailable"];
const clean = "The marina sells wooden paddles and charts.";
const query = "notebook";
const dimensions = adapter === "postgres" ? 1536 : 4;
const vector = Float32Array.from({ length: dimensions }, (_, index) => Number(index === 0));
const embedding = { model: "fixture", vector };
const load = async () => { while (Number(readFileSync("/proc/loadavg", "utf8").split(".")[0]) >= 20) await sleep(10000); };
const cleanup = [];
let work;
const observed = new Set();
const observe = Symbol.for("cairn.qualification.address");
globalThis[observe] = (client, session, id) => {
  if (work) observed.add(JSON.stringify([client, session, id]));
};
const addressProbe = 'globalThis[Symbol.for("cairn.qualification.address")]';
const counter = field => 'globalThis[Symbol.for("cairn.qualification.mask")]("' + field + '");';
const sign = crypto.subtle.sign.bind(crypto.subtle);
crypto.subtle.sign = (...args) => { if (work) work.signs++; return sign(...args); };
const probe = Symbol.for("cairn.qualification.mask");
globalThis[probe] = name => { if (work) work[name]++; };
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
    // Count delivery work only at the source loader, before the optional
    // receipt projection. The two paths can visit the same address.
    const inject = (anchor, expression) => {
      const source = Buffer.from(loaded.source).toString();
      return { ...loaded, source: source.replace(anchor, anchor + expression) };
    };
    if (url.endsWith("/adapter-memory/src/raw.mjs")) {
      return inject("async function resolve(scope, source) {", addressProbe + "(source.client,source.sessionId,source.messageId);");
    }
    if (url.endsWith("/adapter-sqlite/src/receipt-read-safety.mjs")) {
      return inject("function resolve(address, check) {", addressProbe + "(address.client,address.sessionId,address.messageId);");
    }
    if (url.endsWith("/adapter-postgres/src/delivery-sources.mjs")) {
      return inject("for (const [position, row] of rows.entries()) {", addressProbe + "(row.client,row.session_id,row.message_id);");
    }
    if (url.endsWith("/privacy/text.mjs")) {
      return inject("function maskedComparisonTexts(text, wholeSpellings, workLimit) {", counter("spellings"));
    }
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
    if (!url.endsWith("/privacy/withholds.mjs")) return loaded;
    const input = Buffer.from(loaded.source).toString();
    const instrument = key => `globalThis[Symbol.for("cairn.qualification.mask")]("${key}");`;
    const source = input.replace("async function prepareMaskedTextRead(scope, textFacts, loadKeys, options) {",
      anchor => anchor + instrument("preparations")).replace("const outcome = await compare(texts, legacyTexts, inputs, skips);",
      anchor => instrument("comparisons") + anchor);
    assert.ok(source.includes(instrument("preparations")) && source.includes(instrument("comparisons")));
    return { ...loaded, source };
  },
});

const metric = () => ({ statements: 0, roundTrips: 0, rows: 0, sqlBytes: 0, raw: 0,
  providers: 0, signs: 0, preparations: 0, comparisons: 0, spellings: 0, refills: 0, distinctAddresses: 0 });
function statement(sql) {
  if (!work) return;
  work.statements++;
  work.sqlBytes += Buffer.byteLength(sql);
  if (/\b(?:raw_messages|cairn_raw_messages)\b/iu.test(sql)) work.raw++;
}
async function fixture(root, shape, owner) {
  const get = path => import(pathToFileURL(resolve(root, "packages", path)));
  const core = await get("core/src/index.mjs");
  const { createMemoryService } = await get("core/src/service/index.mjs");
  const { buildDocumentCard } = await get("core/src/routing/index.mjs");
  const scope = { owner, namespace: null };
  const selection = { owner, namespaces: [null] };
  const ctx = { ...selection, accessGenerations: [1] };
  const types = { types: ["memory"], intent: "current" };
  const features = { documentCards: true, placement: true, contextRead: true, semanticRetrieval: true, rawArchive: true };
  let storage, db;
  if (adapter === "memory") {
    const { createMemoryAdapter } = await get("adapter-memory/src/index.mjs");
    storage = createMemoryAdapter({ now: () => now, capabilities: { ...features, fingerprintKey: false, inspect: true } });
    for (const name of ["userKey", "retainedDigesters"]) {
      const fn = storage.keys?.[name];
      if (fn) storage.keys[name] = (...args) => { if (work) work.providers++; return fn(...args); };
    }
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
      hashSessionKey: (c, s) => sha(JSON.stringify([c, s])), fingerprintKeys() { if (work) work.providers++; return []; } };
    const uow = pg.createPostgresUnitOfWork({ async connect() {
      const connection = await source.connect();
      return { ...connection, async query(sql, values) {
        statement(sql);
        if (work) {
          work.roundTrips++;
          if ((sql.startsWith("WITH delivery_citations") && values[2]) ||
              (sql.includes("pgroonga_score") && values.at(-1) > 0) ||
              (sql.includes("AND ($7::bigint IS NULL OR (updated_at") && values[6] != null)) work.refills++;
        }
        const result = await connection.query(sql, values);
        if (work) work.rows += result.rows?.length ?? 0;
        return result;
      } };
    } });
    const cards = pg.createPostgresDocumentCardStore({ ...options, sessionKey: options.hashSessionKey });
    const ports = pg.createPostgresRawPorts({ ...options, purgeCards: cards.purgeCards });
    storage = { name: adapter, uow, hashSessionKey: (_, c, s) => options.hashSessionKey(c, s), documentCards: cards,
      capabilities: core.capabilities({ ...features, embeddingRequiredOnInsert: true, fingerprintKey: false }),
      pause: pg.createPostgresPauseStore(), memories: pg.createPostgresMemoryStore(options),
      raw: { ...ports.raw, ...pg.createPostgresRawReads(options) },
      capture: pg.createPostgresCapturePorts(options), suppressions: pg.createPostgresSuppressionStore(options),
      contextRead: pg.createPostgresContextReadStore({ ...options, storeId: randomUUID(), cursorKey: randomBytes(32) }),
      placement: pg.createPostgresTopicStore({ ...options, documentCards: cards }),
      ...pg.createPostgresMemoryCandidates(options), ...pg.createPostgresMemoryReads(options) };
  }
  const service = createMemoryService({ storage,
    clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha, hmacHex: (k,v) => createHmac("sha256", k).update(v).digest("hex") },
    config: {}, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    contextReadCounter: { count: text => text.length }, contextReadFormat: json,
    model: { model: "fixture", countTokens: () => 1, contextWindow: 8192, call: assert.fail },
    embedder: { model: "fixture", dimensions, embed: async texts => texts.map(() => vector) },
  });
  const { placement, documentCards, contextRead, uow } = storage;
  const read = cb => uow.run(owner, { readOnly: true }, cb);
  const write = cb => uow.run(owner, { pauseLock: true }, cb);
  const records = [];
  const address = i => ({ client: "fixture", sessionId: "session-" + Math.floor(i / 50), messageId: "turn-" + i });
  const rawText = i => i >= count - 5 ? (shape === "unavailable" ? overflow : contact) : clean + " " + i;
  for (let first = 0; first < count; first += 50) {
    const end = Math.min(count, first + 50);
    const session = address(first);
    const messages = Array.from({ length: end - first }, (_, offset) => ({
      id: address(first + offset).messageId, content: rawText(first + offset), role: "user", occurredAtMs: first + offset + 1,
    }));
    await write(async tx => {
      const archived = await storage.raw.archive(tx, { ...session, scope, eventId: "event-" + first,
        payloadDigest: sha(json(messages)) }, messages);
      assert.equal(archived.archived, end - first);
      for (let i = first; i < end; i++) {
        const text = "Notebook marina inventory " + i;
        const row = await storage.memories.insert(tx, scope, {
          text, textHash: "sha256:" + sha(text.toLowerCase()), source: author, kind: "fact", origin: "explicit",
          confidence: 1, embedding,
        }, [{ ...address(i), role: "user", occurredAtMs: i + 1, excerpt: rawText(i).slice(0, 500) }], i + 1);
        records.push({ id: row.id, revision: row.revision });
      }
    });
  }
  const sample = records.slice(-10);
  const refs = sample.map(({ id }) => ({ type: "memory", namespace: null, id }));
  const subject = sample.at(-1);
  const current = sample.map(row => ({ type: "memory", scope, ...row }));
  const topicId = await write(async tx => {
    const { indexRevision } = await placement.catalog(tx, scope, page);
    const guard = { memoryId: subject.id, revision: subject.revision };
    const filed = await placement.applyPlacement(tx, scope, { indexRevision, memoryRevisions: [guard] },
      { items: [{ memoryId: subject.id, parentIds: [], newL1: { title: "Marina inventory", parentL2Ids: [] } }] });
    return filed.createdTopics[0].id;
  });
  const direct = { ...address(count), sessionId: "manual" };
  const message = { id: direct.messageId, content: rawText(count), occurredAtMs: 7, role: "user" };
  const canonicalSessionKey = storage.hashSessionKey?.(scope, direct.client, direct.sessionId) ??
    direct.sessionId;
  const { card } = await buildDocumentCard(message, { scope, client: direct.client, canonicalSessionKey });
  await write(async tx => {
    await storage.raw.archive(tx, { scope, ...direct, eventId: "direct", payloadDigest: sha(message.content) }, [message]);
    for (const router of [true, false]) {
      const body = router ? "Warehouse opening hours" : "Anchorage checklist";
      assert.equal((await documentCards.put(tx, scope, {
        id: router ? card.id : "linked", scope, origin: router ? "router" : "manual", title: "Station guide", body,
        contentHash: sha(body), date: null, sourceMessage: router ? direct : null,
        sourceMemories: router ? [] : [{ memoryId: subject.id, id: subject.id, revision: subject.revision }],
        sentences: [], stale: [],
      })).status, "inserted");
    }
  });
  let oracle;
  if (shape !== "empty") {
    const fact = { ...scope, actionId: "text", origin: "forget", kind: "text", mode: "exact", text: {
      digests: [await core.hostedV1Digest(shape === "unmarked" ? clean + " elsewhere" : shape === "miss" ? miss : redacted)],
      ...(shape !== "unmarked" && { maskedSpans: 1 }),
    } };
    await write(tx => storage.suppressions.writeFact(tx, fact, sha(core.factIncarnationBody(fact))));
    if (root === head && fact.text.maskedSpans) {
      // Independently examine each single, known complete turn, outside the
      // timed samples. Never obtain the reference set through delivery.
      const { readTimeMaskedTextWithholding } = await get("core/src/privacy/withholds.mjs");
      const { readTimeMaskedPassageWithholding } = await get("core/src/privacy/legacy-passages.mjs");
      const check = await readTimeMaskedTextWithholding(scope, [fact], async () => ({ fingerprintKey: null }),
        { allOrigins: true, legacyPassages: false });
      const passage = readTimeMaskedPassageWithholding(scope, [fact], { fingerprintKey: null });
      oracle = { clear: 0, masked: 0, unavailable: 0, pages: 0 };
      for (let start = 0; start < records.length; start += 128) {
        const batch = records.slice(start, start + 128);
        const expected = [];
        for (const [i, row] of batch.entries()) {
          const text = [rawText(start + i)];
          const { outcome } = await check.detailed(text);
          const verdict = outcome === "clear" ? await passage.detailed(text) : outcome;
          oracle[verdict]++;
          if (verdict === "clear") expected.push(row.id);
        }
        const refs = batch.map(({ id }) => ({ id, namespace: null, type: "memory" }));
        const delivered = await read(tx => storage.hydrate.hydrate(tx, selection, refs, "read", { receipts: false }));
        assert.deepEqual(delivered.map(row => row.ref.id), expected);
        oracle.pages++;
      }
      assert.equal(oracle.clear, shape === "miss" ? count : count - 5);
      if (shape !== "miss") assert.equal(oracle[shape === "hit" ? "masked" : "unavailable"], 5);
    }
  }
  // SQLite checkpoints a bounded number of documents per maintenance run.
  // Warm both trees to publication before measuring any consumer.
  if (contextRead.prepareLexical) {
    for (let pass = 0; ; pass++) {
      assert.ok(pass <= count, "Context index did not reach publication");
      await contextRead.prepareLexical(ctx, types, {});
      if (adapter !== "sqlite" || (await read(tx => contextRead.observeIndex(tx, ctx, types))).ready) break;
    }
  }
  if (db) await db.pool.query("ANALYZE");
  return { oracle, root, routes: {
    list: () => service.recent(scope, page),
    lexical: () => read(tx => storage.lexical.lexical(tx, selection, query, 10)),
    vector: () => read(tx => storage.vector.vector(tx, selection, vector, embedding.model, 10)),
    recall: () => service.recall(scope, query, { mode: "search" }),
    find: () => service.find(scope, query, { kinds: ["memory"] }),
    hydrate: () => read(tx => storage.hydrate.hydrate(tx, selection, refs, "read", { receipts: true })),
    omit: () => read(tx => storage.hydrate.hydrate(tx, selection, refs, "read", { receipts: false })),
    fence: () => read(tx => storage.fence.assertVisible(tx, selection, refs, "read")),
    read: () => service.read(scope, { type: "memory", id: subject.id }),
    title: () => read(tx => placement.catalog(tx, scope, page)),
    members: () => read(tx => placement.members(tx, scope, topicId, page)),
    pending: () => read(tx => placement.pending(tx, scope, { limit: 5 })),
    direct: () => read(tx => documentCards.get(tx, scope, card.id)),
    linked: () => read(tx => documentCards.get(tx, scope, "linked")),
    contextFind: () => read(tx => contextRead.lexical(tx, ctx, types, query, 10, {})),
    evidence: () => read(tx => contextRead.evidence(tx, ctx, current, "current")),
    preModel: () => read(async tx => {
      await storage.memories.readRevision(tx, scope, subject.id);
      const revision = await placement.catalog(tx, scope, { limit: 1, cursor: null });
      if (!revision.ownerMarked) return revision;
      return [await placement.pending(tx, scope, { limit: 5 }), await placement.catalog(tx, scope, page)];
    }),
  } };
}

const percentile = (values, p) => [...values].sort((a,b) => a - b)[Math.ceil(values.length * p) - 1];
function summary(samples) {
  const times = samples.map(sample => sample.ms);
  const mean = Object.fromEntries(Object.keys(samples[0]).map(field =>
    [field, samples.reduce((sum, item) => sum + item[field], 0) / samples.length]));
  return { p50: percentile(times, 0.5), p95: percentile(times, 0.95), mean };
}

// Wait until no storage statement runs for one window, so background work started
// by seeding or by the previous sample finishes outside every measurement.
async function quiesce() {
  for (let window = 0; window < 400; window++) {
    const seen = activity;
    await sleep(25);
    if (activity === seen) return;
  }
  throw new Error("Background storage work did not settle");
}
async function sample(op, root) {
  await quiesce();
  sampling = treeUrl(root);
  const start = process.cpuUsage();
  observed.clear();
  work = metric();
  const begin = performance.now();
  const result = await op();
  const ms = performance.now() - begin;
  const captured = work;
  captured.distinctAddresses = observed.size;
  work = undefined;
  const { user, system } = process.cpuUsage(start);
  return { ...captured, ms, userMs: user / 1000, systemMs: system / 1000, rss: process.memoryUsage().rss,
    bytes: Buffer.byteLength(json(result)),
    visible: Array.isArray(result) ? result.filter(Boolean).length :
      result?.items?.length ?? result?.rows?.length ?? result?.memories?.length ?? Number(!!result && result.status !== "not_found") };
}

const failures = [];
try {
  for (const shape of shapeNames) {
    await load();
    const owner = "read-" + randomUUID();
    try {
      const trees = [await fixture(base, shape, owner), await fixture(head, shape, owner)];
      for (const route of Object.keys(trees[0].routes)) {
        const samples = [[], []];
        for (let i = -2; i < repetitions; i++) {
          for (const side of (i % 2 === 0 ? [0, 1] : [1, 0])) {
            const current = await sample(trees[side].routes[route], trees[side].root);
            if (i >= 0) samples[side].push(current);
          }
        }
        const [before, after] = samples.map(summary);
        const delta = {};
        const issues = [];
        for (const stat of ["p50", "p95"]) {
          const difference = after[stat] - before[stat];
          const unmarked = shape === "empty" || shape === "unmarked";
          const ceiling = unmarked ? before[stat] + Math.max(0.1 * before[stat], 20) : stat === "p95" ? 250 : null;
          delta[stat] = { ms: difference, percent: 100 * difference / before[stat], ceiling };
          if (ceiling !== null && after[stat] > ceiling) issues.push(stat);
        }
        if (shape === "empty" || shape === "unmarked") {
          for (const field of ["statements", "roundTrips", "providers", "signs", "raw", "comparisons", "preparations", "spellings", "distinctAddresses"]) {
            if (samples[1].some((sample, i) => sample[field] !== samples[0][i][field])) issues.push(field);
          }
        }
        if (issues.length) failures.push({ shape, route, issues });
        console.log(json({ adapter, count, shape, route, repetitions, oracle: trees[1].oracle, base: before, head: after, delta, issues }));
      }
    } finally {
      while (cleanup.length) await cleanup.pop()();
    }
  }
} finally {
  hooks.deregister();
  crypto.subtle.sign = sign;
}
assert.equal(strangers.size, 0, "SQLite statements came from a root other than the two trees");
console.log(json({ adapter, count, failures }));
if (failures.length) process.exitCode = 1;

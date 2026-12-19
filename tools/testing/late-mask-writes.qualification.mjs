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
assert.ok(["memory", "sqlite", "postgres"].includes(adapter) && Number.isSafeInteger(count) && count >= 8 &&
  Number.isSafeInteger(repetitions) && repetitions > 0);
const now = 1_735_689_600_000;
const sha = s => createHash("sha256").update(s).digest("hex");
const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
const author = { kind: "mcp", client: null, sessionId: null };
const contact = "Ferry terminal contact: deck@example.org.";
const redacted = "Ferry terminal contact: [REDACTED].";
const miss = "An unrelated boatyard phone number is [REDACTED].";
const overflow = Array.from({ length: 110 }, (_, i) => `Kiln order ${2100 + i} costs $24.50.`).join(" ");
const shapeNames = ["empty", "unmarked", "miss", "hit", "unavailable"];
const clean = "The marina sells wooden paddles and charts.";
const note = "The harbor gates open at sunrise.";
const revision = "The ferry terminal closes at sunset.";
const extracted = "The marina keeps spare wooden paddles.";
const routeNames = ["save", "duplicate", "runCapture", "correct"];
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
  const scope = { owner, namespace: null };
  const captureScope = shape === "empty" ? { ...scope, owner: owner + "-capture" } : scope;
  const features = { rawArchive: true, semanticRetrieval: true };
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
    for (const id of new Set([owner, captureScope.owner])) {
      await pool.query("INSERT INTO users(id) VALUES ($1)", [id]);
      await pool.query("INSERT INTO core_owner_state(user_id, legacy_facts_ready) VALUES ($1,true)", [id]);
    }
    const options = { lineageSecret: randomUUID(), nearDuplicate: false,
      hashSessionKey: (c, s) => sha(JSON.stringify([c, s])), fingerprintKeys() { if (work) work.providers++; return []; } };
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
  }
  for (const name of ["userKey", "userKeyForWrite", "retainedDigesters", "captureDigesters"]) {
    const fn = storage.keys?.[name];
    if (fn) storage.keys[name] = function (...args) {
      if (work) work.providers++;
      return fn.apply(this, args);
    };
  }
  const calls = [], batches = [];
  const service = createMemoryService({ storage,
    clock: { nowMs: () => now, monotonicMs: () => performance.now(), sha256Hex: sha,
      hmacHex: (k,v) => createHmac("sha256", k).update(v).digest("hex") },
    config: { explicitWindowFence: { enabled: false } }, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: { model: "fixture", countTokens: () => 1, contextWindow: 32768, async call(...args) {
      calls.push(args);
      return { items: [{ content: extracted, kind: "fact", confidence: 0.9, sourceIndices: [0] }] };
    } },
    embedder: { model: "fixture", dimensions, async embed(texts) {
      batches.push([...texts]);
      return texts.map(() => vector);
    } },
  });
  const { memories, uow } = storage;
  const write = cb => uow.run(owner, { pauseLock: true }, cb);
  const seed = [];
  const size = shape === "empty" ? 0 : count;
  await write(async tx => {
    for (let i = 0; i < size; i++) {
      const text = "Notebook marina inventory " + i;
      seed.push(await memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha(text.toLowerCase()), source: author, kind: "fact", origin: "explicit",
        confidence: 1, embedding,
      }, [], i + 1));
    }
  });
  const source = shape === "unavailable" ? overflow : contact;
  if (shape !== "empty") {
    const fact = { ...scope, actionId: "text", origin: "forget", kind: "text", mode: "exact", text: {
      digests: [await core.hostedV1Digest(shape === "unmarked" ? clean + " elsewhere" : shape === "miss" ? miss : redacted)],
      ...(shape !== "unmarked" && { maskedSpans: 1 }),
    } };
    await write(tx => storage.suppressions.writeFact(tx, fact, sha(core.factIncarnationBody(fact))));
    if (root === head && fact.text.maskedSpans) {
      const { readTimeMaskedTextWithholding } = await get("core/src/privacy/withholds.mjs");
      const check = await readTimeMaskedTextWithholding(scope, [fact], async () => ({ fingerprintKey: null }),
        { allOrigins: true, legacyPassages: false });
      assert.equal((await check.detailed([source])).outcome,
        shape === "miss" ? "clear" : shape === "hit" ? "masked" : "unavailable");
    }
  }

  // Only the receipt source is sensitive. The caller supplies an independent, clean write body.
  const session = { client: "desk", sessionId: "manual" };
  const turn = (id, content) => ({ id, content, role: "user", occurredAtMs: now });
  const receipt = { ...session, messageId: "receipt", role: "user", occurredAtMs: now };
  await service.importRawMessages(scope, [{ ...session, messages: [turn(receipt.messageId, source)] }]);

  // Authenticate a clean turn at its root. A second client holds the sensitive copy.
  // Only the fresh child event runs extraction, never the root or a completed replay.
  const parent = { client: "desk", sessionId: "mcp-save:root" };
  const message = turn("source", clean);
  const key = { client: "desk", sessionId: "capture", eventId: "capture" };
  const enqueue = async (event, input) => {
    assert.equal((await service.enqueueCapture(captureScope, { ...event, messages: [input] })).status, "accepted");
  };
  await enqueue({ ...parent, client: "mcp", eventId: "copy" }, turn(message.id, source));
  await service.importRawMessages(captureScope, [{ ...parent, messages: [message] }]);
  await enqueue({ ...parent, eventId: "root" }, message);
  await enqueue(key, message);
  if (db) await db.pool.query("ANALYZE");

  // Observe the storage write even when the public acknowledgement has no ID.
  let saved, touched, replaced;
  const { insert, touchDuplicate, replaceContent } = memories;
  memories.insert = async (...args) => saved = await insert.apply(memories, args);
  memories.touchDuplicate = (...args) => {
    touched = args[2];
    return touchDuplicate.apply(memories, args);
  };
  memories.replaceContent = (...args) => {
    replaced = args[2];
    return replaceContent.apply(memories, args);
  };
  const save = () => service.save(scope, note, author, "fact", { receipt });
  const target = () => seed[0] ?? saved;
  const routes = {
    save, duplicate: save,
    runCapture: () => service.runCapture(captureScope, key),
    correct: () => service.correct(scope, target().id, target().revision, revision, author, { receipt }),
  };

  const hidden = shape === "hit" || shape === "unavailable";
  async function check(route, result) {
    const capture = route === "runCapture";
    const expected = capture ? extracted : route === "correct" ? revision : note;
    const id = capture ? result.result?.memories[0]?.id : route === "correct" ? target().id : saved?.id;
    if (capture) assert.equal(result.status, "done", json(result));
    if (root === head || !hidden) {
      if (!capture) {
        assert.ok(saved?.id);
        if (route === "duplicate") assert.equal(touched, saved.id);
        if (route === "correct") assert.equal(replaced, target().id);
      }
      if (hidden) {
        if (capture) {
          assert.deepEqual(result.result.memories, []);
          assert.equal(result.result.duplicateCount, 0);
          assert.deepEqual(calls, []);
          assert.deepEqual(batches, []);
        } else {
          assert.equal(result.status, "suppressed");
          assert.ok(Object.keys(result).every(k => k === "status" || k === "indexRevision"));
          assert.ok(!json(result).includes(id));
        }
      } else if (capture) {
        assert.equal(result.result.memories.length, 1);
        assert.equal(result.result.memories[0].outcome, "inserted");
        assert.equal(calls.length, 1);
        assert.ok(json(calls).includes(clean));
      } else {
        assert.equal(result.status, route === "duplicate" ? "duplicate" : "saved");
        assert.equal(result.item.id, id);
        assert.equal(result.item.text, expected);
      }
      if (!hidden || !capture) {
        assert.deepEqual(batches, [[expected.toLowerCase()]]);
        const current = capture ? captureScope : scope;
        const row = await uow.run(current.owner, { readOnly: true }, tx => memories.get(tx, current, id));
        assert.equal(row.text, expected);
      }
    }
    // Retire one unrelated filler after each insert so the next route starts at SIZE.
    // Empty duplicate and correction reuse the first save. Empty capture has its own owner.
    if (size && (route === "save" || (capture && id))) {
      assert.equal(await write(tx => memories.erase(tx, scope, seed.pop().id)), true);
    }
    calls.length = batches.length = 0;
  }
  return { routes, check, root };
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
async function sample(tree, route) {
  await quiesce();
  sampling = treeUrl(tree.root);
  const start = process.cpuUsage();
  observed.clear();
  work = metric();
  const begin = performance.now();
  const result = await tree.routes[route]();
  const ms = performance.now() - begin;
  const captured = work;
  captured.distinctAddresses = observed.size;
  work = undefined;
  const { user, system } = process.cpuUsage(start);
  await tree.check(route, result);
  return { ...captured, ms, userMs: user / 1000, systemMs: system / 1000, rss: process.memoryUsage().rss,
    bytes: Buffer.byteLength(json(result)),
    visible: result.result?.memories.length ?? Number(!!result.item) };
}

const failures = [];
try {
  for (const shape of shapeNames) {
    const measurements = Object.fromEntries(routeNames.map(name => [name, [[], []]]));
    // A fresh pair per repetition also isolates correction facts and capture claims.
    for (let i = -2; i < repetitions; i++) {
      await load();
      const owner = "write-" + randomUUID();
      try {
        const trees = [await fixture(base, shape, owner), await fixture(head, shape, owner)];
        for (const route of routeNames) {
          for (const side of (i % 2 === 0 ? [0, 1] : [1, 0])) {
            const current = await sample(trees[side], route);
            if (i >= 0) measurements[route][side].push(current);
          }
        }
      } finally {
        while (cleanup.length) await cleanup.pop()();
      }
    }
    for (const [route, samples] of Object.entries(measurements)) {
      const initialMemories = shape === "empty" ? Number(route === "duplicate" || route === "correct") : count;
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
      console.log(json({ adapter, count, shape, route, repetitions, initialMemories, base: before, head: after, delta, issues }));
    }
  }
} finally {
  hooks.deregister();
  crypto.subtle.sign = sign;
}
assert.equal(strangers.size, 0, "SQLite statements came from a root other than the two trees");
const rc = failures.length ? 1 : 0;
console.log(json({ adapter, count, failures, rc }));
process.exitCode = rc;

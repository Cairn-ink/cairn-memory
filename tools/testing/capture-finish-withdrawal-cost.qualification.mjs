// Run from the repository root with Node 22 or 24. Pass the base revision as argv[2]
// (defaults to HEAD for an uncommitted change). Only capture.mjs differs.
// Alternate order within pairs. Summarize individual holds, including rollbacks.
// Count dispatch signer calls (capture.deniedModelPositions) over the whole run.
// Gate the median of individual holds (20 interleaved pairs) against base +
// max(10% of base, 20 ms). When base's median <= 250 ms, also require head's
// median <= 250 ms. Max holds are reported, with a flag when one would exceed
// the same limit. Quiet finish and provider counts must match.
// Report whole-run port calls (excluding UoW) separately from finish counts.
// Fixtures run serially, with no other work on the instrumented connections.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteAdapter } from "../../packages/adapter-sqlite/src/adapter.mjs";
import { coreDigest } from "../../packages/core/src/index.mjs";
import { factIncarnationBody } from "../../packages/core/src/suppression-fact.mjs";
import { createMemoryService as head } from "../../packages/core/src/service/index.mjs";

async function loadBase(revision) {
  const source = execFileSync("git", ["show", revision + ":packages/core/src/service/capture.mjs"], { encoding: "utf8" });
  const entry = new URL("../../packages/core/src/service/index.mjs?base", import.meta.url).href;
  const capture = new URL("./capture.mjs?base", entry).href;
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(context.parentURL === entry && name === "./capture.mjs" ? capture : name, context);
    },
    load(url, context, next) {
      return url === capture ? { shortCircuit: true, format: "module", source } : next(url, context);
    },
  });
  try { return (await import(entry)).createMemoryService; } finally { hooks.deregister(); }
}

const base = await loadBase(process.argv[2] ?? "HEAD");
const sha256Hex = value => createHash("sha256").update(value).digest("hex");
const clock = { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex,
  hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") };
const countTokens = () => 1;
const write = { pauseLock: true };
async function seed({ storage, owner }, n, offset = 0, marked = false) {
  const facts = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const id = "prior-" + (i + offset);
    return { owner, namespace: null, actionId: id, origin: "forget", kind: "text", mode: "exact",
      sourceMemory: { id, createdAtMs: 100 }, text: { ...(marked && !i ? { maskedSpans: 1 } : {}), digests: [await coreDigest("Retired inventory " + id, null)] } };
  }));
  return storage.uow.run(owner, write, async tx => {
    let last;
    for (const fact of facts) {
      last = await storage.suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact)));
      assert.ok(last.created);
    }
    return last.factId;
  });
}

let active;
function observeSqlite(DatabaseSync, StatementSync) {
  // Count executions, including repeated steps of cached statements, once
  // per invocation rather than counting both prepare and execution.
  const restore = [];
  function wrap(proto, name) {
    const original = proto[name];
    proto[name] = function (...args) {
      if (active?.callback) active.sql++;
      const result = original.apply(this, args);
      if (active && name === "exec" && ["COMMIT", "ROLLBACK"].includes(args[0])) active.end = performance.now();
      return result;
    };
    restore.push(() => { proto[name] = original; });
  }
  wrap(DatabaseSync.prototype, "exec");
  for (const name of ["run", "get", "all", "iterate"]) wrap(StatementSync.prototype, name);
  return () => restore.forEach(fn => fn());
}

function observePostgres(source) {
  return { async connect() {
    const client = await source.connect();
    return { ...client, async query(sql, values) {
      if (active?.callback) active.sql++;
      const result = await client.query(sql, values);
      if (active && (sql === "COMMIT" || sql === "ROLLBACK")) active.end = performance.now();
      return result;
    } };
  } };
}

async function sample(fixture, create, forget, index) {
  const { storage, owner } = fixture;
  const holds = [];
  let whole_run_calls = 0, receiptWithheld = 0;
  let injected, model = 0, embed = 0, signer = 0, afterEmbed = false;
  const observed = { ...storage };
  for (const [port, methods] of Object.entries(storage)) {
    if (!methods || typeof methods !== "object" || port === "uow") continue;
    const wrapped = { ...methods };
    for (const [name, fn] of Object.entries(methods)) if (typeof fn === "function") {
      wrapped[name] = (...args) => {
        whole_run_calls++;
        if (name === "receiptWithheld") receiptWithheld++;
        if (port === "capture" && name === "deniedModelPositions") signer++;
        if (!active?.callback) return fn.apply(methods, args);
        const hold = active;
        hold.calls++;
        if (port === "capture" && name === "eligible") hold.dispatch = true;
        const key = port + "." + name;
        const start = performance.now();
        const record = () => {
          hold.where[key] = (hold.where[key] ?? 0) + (performance.now() - start);
        };
        const result = fn.apply(methods, args);
        if (result?.then) return result.finally(record);
        record();
        return result;
      };
    }
    observed[port] = wrapped;
  }
  observed.uow = { ...storage.uow, async run(owner, options, work) {
    if (!afterEmbed || options.readOnly) return storage.uow.run(owner, options, work);
    const hold = { calls: 0, sql: 0, where: {}, callback: true };
    try {
      return await storage.uow.run(owner, options, async tx => {
        hold.start = performance.now();
        active = hold;
        try { return await work(tx); } finally { hold.callback = false; }
      });
    } finally {
      active = undefined;
      if (!hold.dispatch && hold.start !== undefined) {
        assert.ok(hold.end >= hold.start && hold.sql > 0);
        hold.ms = hold.end - hold.start;
        holds.push(hold);
      }
    }
  } };
  const scope = { owner, namespace: null };
  const selection = { client: "fixture", sessionId: randomUUID(), eventId: randomUUID() };
  const content = "The station has a brass clock number " + index + ".";
  const service = create({ storage: observed, clock, config: {}, tokens: { countTokens }, gate: { async assertOpen() {} },
    model: { model: "fixture", contextWindow: 16384, countTokens, async call() {
      model++;
      return { items: [{ kind: "fact", content, confidence: 0.9, sourceIndices: [0] }] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      embed++;
      if (forget && !injected) injected = await seed(fixture, 1, 10000 + index);
      afterEmbed = true;
      return texts.map(() => Float32Array.of(1, ...Array(1535).fill(0)));
    } },
  });
  const messages = [{ id: "turn", role: "user", content, occurredAtMs: 1000 }];
  assert.equal((await service.enqueueCapture(scope, { ...selection, messages })).status, "accepted");
  const result = await service.runCapture(scope, selection);
  assert.equal(result.status, "done", result.code);
  assert.equal(result.result.memories.length, 1);
  assert.equal(holds.length, forget && create === head ? 2 : 1);
  if (injected) await fixture.removeInjection(injected);
  const sum = key => holds.reduce((total, hold) => total + hold[key], 0);
  return { holds, whole_run_calls, receiptWithheld, calls: sum("calls"), sql: sum("sql"), model, embed, signer };
}

const counts = ["calls", "model", "embed", "signer", "sql"];
function summary(samples) {
  const holds = samples.flatMap(s => s.holds).sort((a, b) => a.ms - b.ms);
  const mid = holds.length / 2;
  const result = { holds: holds.length, p50: (holds[mid - 1].ms + holds[mid].ms) / 2,
    p95: holds[Math.ceil(holds.length * .95) - 1].ms, max: holds.at(-1).ms,
    maxWhereMs: holds.at(-1).where };
  for (const key of [...counts, "whole_run_calls", "receiptWithheld"]) {
    const values = samples.map(s => s[key]);
    result[key] = new Set(values).size === 1 ? values[0] : values;
  }
  return result;
}

async function qualify(store, open) {
  for (const facts of [1000, 4000]) for (const cell of ["quiet", "forget", "clean-history", "ownerMarked"]) {
    const forget = cell === "forget", marked = cell === "ownerMarked";
    const fixture = await open();
    try {
      await seed(fixture, facts, 0, marked);
      const state = await fixture.storage.uow.run(fixture.owner, write,
        tx => fixture.storage.pause.get(tx, fixture.owner, true));
      assert.equal(state.ownerMarked === true, marked);
      await fixture.analyze?.();
      let index = 0;
      const samples = { head: [], base: [] };
      for (let i = 0; i < 20; i++) {
        for (const name of i % 2 ? ["head", "base"] : ["base", "head"]) {
          samples[name].push(await sample(fixture, name === "head" ? head : base, forget, ++index));
        }
        if (i % 5 === 4) console.error(store, facts, { cell, pairs: i + 1 });
      }
      const a = summary(samples.head), b = summary(samples.base);
      const limitFor = base => Math.min(base <= 250 ? 250 : Infinity, base + Math.max(.1 * base, 20));
      const limit = limitFor(b.p50);
      const countsEqual = samples.head.every((s, i) => counts.every(key => s[key] === samples.base[i][key]));
      const pass = a.p50 <= limit && (forget || countsEqual);
      const max_over_limit = a.max > limitFor(b.max);
      const base_over_250_where = b.p50 > 250 ? b.maxWhereMs : null;
      if (base_over_250_where) console.error(store, facts, "forget=" + forget,
        "base median itself exceeds 250 ms", b.p50, "ms, slowest base hold storage times (ms)", JSON.stringify(base_over_250_where));
      console.log(JSON.stringify({ store, facts, forget, cell, base_over_250: b.p50 > 250,
        head_p50: a.p50, head_max: a.max, relative_pass: a.p50 <= b.p50 + Math.max(.1 * b.p50, 20), max_over_limit,
        pairs: 20, head: a, base: b, limit, countsEqual, base_over_250_where, pass }));
      if (!pass) process.exitCode = 1;
    } finally { await fixture.close?.(); }
  }
}

// Remove only the injected fixture fact between trials to keep the live count fixed.
await qualify("sqlite", async () => {
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "capture-cost-"));
  const file = join(dir, "cost.sqlite");
  const storage = await openSqliteAdapter(file, { capabilities: { semanticRetrieval: false } });
  const db = new DatabaseSync(file);
  const restore = observeSqlite(DatabaseSync, StatementSync);
  const owner = randomUUID();
  return { storage, owner, removeInjection(id) {
    assert.equal(db.prepare("DELETE FROM cairn_suppression_facts WHERE owner_id=? AND fact_id=?").run(owner, id).changes, 1);
  }, async close() {
    restore();
    db.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  } };
});

if (!process.env.CORE_PG_TEST_URL) console.error("Skipping PostgreSQL because CORE_PG_TEST_URL is unset.");
else {
  const { migrationDatabase } = await import("../../packages/adapter-postgres/test/migration-database.mjs");
  const { raceFixture } = await import("../../packages/adapter-postgres/test/capture-race-fixture.mjs");
  const { createPostgresUnitOfWork } = await import("../../packages/adapter-postgres/src/index.mjs");
  const cleanup = [];
  try {
    const { pool, source } = await migrationDatabase({ after: fn => cleanup.push(fn) });
    await qualify("postgres", async () => {
      const fixture = await raceFixture(pool, createPostgresUnitOfWork(observePostgres(source)));
      return { ...fixture, analyze: () => pool.query("ANALYZE"), async removeInjection(id) {
        const params = [fixture.owner, id];
        await pool.query("DELETE FROM core_fact_digests WHERE user_id=$1 AND fact_id=$2", params);
        assert.equal((await pool.query("DELETE FROM core_suppression_facts WHERE user_id=$1 AND fact_id=$2", params)).rowCount, 1);
      } };
    });
  } finally { for (const close of cleanup.reverse()) await close(); }
}

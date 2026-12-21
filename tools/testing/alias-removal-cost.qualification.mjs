import { assemblyClock, fixtureCount, formatAssembly } from "../../packages/conformance/src/context-assembly-cases.mjs";
import { createMemoryService } from "../../packages/core/src/service/index.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { contextReadTestService } from "../../packages/conformance/src/context-read-cases.mjs";
import { explicitSaveAlias } from "../../packages/core/src/routing/index.mjs";
import { recordRemoval } from "../../packages/adapter-sqlite/src/alias-removal.mjs";

const BASE = "9a0015ce17396d62a2d10ed5d2a9719c213369eb";
// Run each additional block separately with --conversations, --inserts,
// --ordinary-fences or --distinct. The default block uses live deadlines.
// --fixed-deadlines holds index work constant, --base-pair compares main to itself.
const ordinaryFences = process.argv.includes("--ordinary-fences");
const distinct = process.argv.includes("--distinct");
const conversations = process.argv.includes("--conversations");
const inserts = process.argv.includes("--inserts");
const adapter = "sqlite", pairs = 7;
const supportedSizes = distinct || ordinaryFences ? [4096] : conversations ? [500, 1000, 4000]
  : inserts ? [1000, 4000, 8000] : [1000, 4000];
const option = process.argv.indexOf("--size");
const sizes = option < 0 ? supportedSizes : [Number(process.argv[option + 1])];
assert.ok(sizes.every(n => supportedSizes.includes(n)), "Unsupported --size for this block");
const conditions = ordinaryFences ? [false] : distinct ? [true] : [false, true];
const repo = fileURLToPath(new URL("../../", import.meta.url));
const packages = pathToFileURL(join(repo, "packages/")).href;
const ADAPTER_SRC = /^packages\/adapter-sqlite\/src\//;

// A module loaded with ?rev=base or ?rev=head passes the tag to every adapter
// source module it imports. Base modules come from git, head from the worktree.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    const tag = /\?rev=(base|head)$/.exec(context.parentURL ?? "")?.[1];
    if (!tag || result.url.includes("?") || !result.url.startsWith(packages)) return result;
    const path = relative(repo, fileURLToPath(result.url));
    return ADAPTER_SRC.test(path) ? { ...result, url: `${result.url}?rev=${tag}` } : result;
  },
  load(url, context, next) {
    // Count the resolver's candidate batch, including incremental addresses
    // supplied from the current transaction without another SQL query.
    if (url.endsWith("/adapter-sqlite/src/alias-removal.mjs?rev=head")) {
      const result = next(url, context);
      const source = result.source.toString();
      const anchor = "const walked = new Set();";
      assert.equal(source.split(anchor).length, 2);
      return { ...result, source: source.replace(anchor, `globalThis.countAliasRows(rows.length); ${anchor}`) };
    }
    if (!url.endsWith("?rev=base")) return next(url, context);
    const path = relative(repo, fileURLToPath(url.slice(0, -"?rev=base".length)));
    const source = execFileSync("git", ["-C", repo, "show", `${BASE}:${path}`], { encoding: "utf8", maxBuffer: 1 << 26 });
    return { format: "module", source, shortCircuit: true };
  },
});

// A real deadline makes the amount of index maintenance depend on scheduling.
// Fix only the service/adapter deadline clocks. Wall and lock times remain real.
const monotonicMs = process.argv.includes("--fixed-deadlines") ? () => 0 : () => performance.now();
const baseline = process.argv.includes("--base-pair");
const locks = new WeakMap();
let sample;
globalThis.countAliasRows = count => { if (sample) sample.candidates += count; };
for (const [proto, methods] of [[DatabaseSync.prototype, ["exec"]], [StatementSync.prototype, ["get", "all", "iterate", "run"]]]) {
  for (const name of methods) {
    const original = proto[name];
    proto[name] = function (...args) {
      const result = original.apply(this, args);
      if (sample) {
        sample.sql++;
        if (name === "exec") {
          if (args[0] === "BEGIN IMMEDIATE") locks.set(this, performance.now());
          if (args[0] === "COMMIT" && locks.has(this)) {
            sample.holds.push(performance.now() - locks.get(this));
            locks.delete(this);
          }
        } else if (name === "all") {
          sample.rows += result.length;
          if (sample.trace && result.length && "session_key" in result[0] && this.sourceSQL.includes("UNION")
              && this.sourceSQL.includes("cairn_raw_messages") && this.sourceSQL.includes("cairn_document_card_sources")) {
            sample.scanned += result.length;
          }
        } else if (name === "get" && result !== undefined) sample.rows++;
        else if (name === "iterate" && sample.trace) {
          const metrics = sample;
          return (function* () {
            for (const row of result) { metrics.rows++; yield row; }
          })();
        }
      }
      return result;
    };
  }
}

const dir = mkdtempSync(join(tmpdir(), "alias-cost-"));
const owner = "garden", scope = { owner, namespace: null }, selection = { owner, namespaces: [null] };
const set = { ...selection, accessGenerations: [1] };
const editor = { kind: "mcp", client: null, sessionId: null };
const sha = text => createHash("sha256").update(text).digest("hex");
const prefix = ["mcp", "save:cost"].join("-");
const address = (i, trigger) => ({ client: i % 3 ? "desktop" : "mcp",
  sessionId: (trigger && i % 2 ? prefix : "ordinary") + (distinct || ordinaryFences ? i : Math.floor(i / 50)), messageId: "m" + i });
assert.ok(explicitSaveAlias(address(1, true)));
assert.ok(!explicitSaveAlias(address(1, false)));
const message = i => ({ id: "m" + i, role: "user", occurredAtMs: 1000 + i, content: "Juniper crate " + i });
const key = (i, trigger) => ({ scope, ...address(i, trigger), eventId: "event" + i, payloadDigest: sha(String(i)) });
const vector = Float32Array.of(1, 0, 0, 0);
const capabilities = { contextRead: true, contextRawRead: true, documentCards: true };
async function open(rev, file) {
  const { openSqliteAdapter } = await import("../../packages/adapter-sqlite/src/index.mjs?rev=" + rev);
  return openSqliteAdapter(file, { capabilities, monotonicMs });
}

// Every pair starts with a byte copy of the same closed store.
const session = trigger => ({ client: "desktop", sessionId: trigger ? prefix : "ordinary" });
function existing(i, trigger) {
  return { client: "writer" + (i % 96), sessionId: trigger && i === 0 ? prefix : "ordinary" };
}

async function seed(n, trigger) {
  const file = join(dir, "seed" + n + trigger);
  const storage = await open("head", file);
  const ids = [];
  try {
    for (let first = 0; first < n; first += 100) {
      await storage.uow.run(owner, { pauseLock: true }, async tx => {
        for (let i = first; i < Math.min(n, first + 100); i++) {
          if (inserts || conversations) {
            const source = inserts ? existing(i, trigger) : session(trigger);
            const result = await storage.raw.archive(tx, { ...key(i, trigger), ...source }, [message(i)]);
            assert.equal(result.archived, 1);
            continue;
          }
          if (ordinaryFences) {
            await storage.raw.fenceSession(tx, scope, address(i, trigger));
            continue;
          }
          const { content: text, role, occurredAtMs } = message(i);
          const hash = "sha256:" + sha(text);
          await storage.raw.archive(tx, key(i, trigger), [message(i)]);
          const { id } = await storage.memories.insert(tx, scope, { text, textHash: hash,
            kind: "fact", confidence: 1, origin: "explicit", source: editor, embedding: null },
          [{ ...address(i, trigger), role, occurredAtMs }], 2000 + i);
          ids.push(id);
          const card = { id: "card" + i, scope, title: text, body: text, contentHash: hash, date: null,
            origin: "manual", sourceMessage: null, sourceMemories: [], stale: [],
            sentences: [{ source: address(i, trigger), start: 0, end: text.length }] };
          await storage.documentCards.put(tx, scope, card, { model: "fixture", vector, dimensions: vector.length });
        }
      });
      console.error("seed", n, Math.min(n, first + 100), loadavg());
    }
  } finally { await storage.close(); }
  const verify = new DatabaseSync(file);
  try {
    const sessions = verify.prepare("SELECT DISTINCT session_key FROM cairn_raw_messages").all();
    const reserved = sessions.filter(row => explicitSaveAlias({client:"mcp", sessionId:JSON.parse(row.session_key)}));
    assert.equal(reserved.length, trigger ? (inserts || conversations ? 1 : distinct ? n / 2 : n / 50) : 0);
    if (inserts) assert.equal(verify.prepare("SELECT COUNT(DISTINCT client_key) AS n FROM cairn_raw_messages").get().n, 96);
  } finally { verify.close(); }
  return { ids, file };
}

async function measure(fn, trace = false) {
  const metrics = { sql: 0, rows: 0, holds: [], scanned: 0, candidates: 0, trace }, start = performance.now();
  sample = metrics;
  try { await fn(); } finally { sample = undefined; }
  return { ms: performance.now() - start, sql: metrics.sql, holds: metrics.holds,
    ...(trace && { rows: metrics.rows, scanned: metrics.scanned, candidates: metrics.candidates }) };
}
async function run(rev, seed, n, trigger, operation) {
  const path = join(dir, "run-" + rev + "-" + n + "-" + crypto.randomUUID());
  copyFileSync(seed.file, path);
  if (trigger) {
    const db = new DatabaseSync(path);
    try {
      recordRemoval(db, scope, { ...address(1, true), client: "mcp" });
      recordRemoval(db, scope, { client: "mcp", sessionId: address(51, true).sessionId });
      db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(owner, "null",
        "forgotten-memory:read-receipt-address-v1:" + sha(JSON.stringify(["unknown", prefix, "gone"])));
    } finally { db.close(); }
  }
  let storage;
  const recovery = await measure(async () => { storage = await open(baseline ? "base" : rev, path); }, true);
  try {
    if (conversations) {
      const elapsed = await measure(() => storage.uow.run(owner, { pauseLock: true }, async tx => {
        const result = await storage.raw[operation](tx, scope, session(trigger));
        if (operation === "deleteConversation") assert.equal(result.rawDeleted, n);
      }), true);
      assert.equal(elapsed.holds.length, 1);
      return { [operation]: elapsed };
    }
    if (inserts) {
      // The upgrade scan is outside both measured appends.
      const appends = { insertRecovery: recovery };
      for (const i of [n, n + 1]) {
        const elapsed = await measure(() => storage.uow.run(owner, { pauseLock: true }, async tx => {
          const result = await storage.raw.archive(tx, { ...key(i, trigger), ...existing(1, trigger) }, [message(i)]);
          assert.equal(result.archived, 1);
        }), true);
        assert.equal(elapsed.holds.length, 1);
        appends["insert" + (i - n + 1)] = elapsed;
      }
      // A reopen takes the checkpoint. The first append after it is the first
      // clue-bearing write after open, and the second shows it walks only once.
      await storage.close();
      appends.insertReopen = await measure(async () => { storage = await open(baseline ? "base" : rev, path); }, true);
      for (const i of [n + 2, n + 3]) {
        const elapsed = await measure(() => storage.uow.run(owner, { pauseLock: true }, async tx => {
          const result = await storage.raw.archive(tx, { ...key(i, trigger), ...existing(1, trigger) }, [message(i)]);
          assert.equal(result.archived, 1);
        }), true);
        assert.equal(elapsed.holds.length, 1);
        appends["insertAfterReopen" + (i - n - 1)] = elapsed;
      }
      return appends;
    }
    const results = { recovery };
    await storage.close();
    results.reopen = await measure(async () => { storage = await open(baseline ? "base" : rev, path); }, true);
    results.unrelated = await measure(() => storage.uow.run("other", {}, async () => {}), true);
    if (ordinaryFences) {
      results.fence = await measure(() => storage.uow.run(owner, { pauseLock: true },
        tx => storage.raw.fenceSession(tx, scope, address(n, trigger))), true);
    }
    if (distinct || ordinaryFences) return results;
    const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
    const api = contextReadTestService(storage);
    const assembly = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(monotonicMs),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    const search = process.argv.includes("--fixed-deadlines") ? assembly : api;
    const { raw, documentCards: cards, contextRead, capture } = storage;
    const id = seed.ids[1];
    const ref = { type: "memory", scope, id, revision: 1 };
    const card = { type: "card", scope, id: "card1", revision: 1, bodyRevision: 1 };
    const query = { query: "juniper", intent: "current", types: ["card", "memory"] };
    const operations = {
      list: () => read(tx => raw.listRaw(tx, selection, { limit: 20, cursor: null })),
      conversations: () => read(tx => raw.conversations(tx, scope)),
      context: () => read(tx => raw.raw(tx, selection, "juniper", "context", { limit: 20 })),
      find: () => api.find(scope, "juniper", { kinds: ["raw"] }),
      inspect: () => api.inspect(scope, { memoryId: id, includeQualification: true }),
      evidence: () => read(tx => contextRead.evidence(tx, set, [ref, card], "current")),
      getCard: () => read(tx => cards.get(tx, scope, card.id)),
      listCards: () => read(tx => cards.list(tx, scope)),
      backlog: () => read(tx => cards.embeddingBacklog(tx, set, { model: "other", dimensions: 4, limit: 10 })),
      vector: () => read(tx => contextRead.cardVector(tx, set, vector, "fixture", 10, {})),
      lexical: () => search.findCandidates(set, query),
      assembly: () => assembly.readContext(set, query),
      veto: () => read(tx => capture.deniedModelPositions(tx, key(1, trigger), [message(1)])),
      forget: async () => assert.equal((await api.forget(scope, seed.ids[0], editor)).status, "forgotten"),
    };
    results.coldIndex = await measure(async () => {
      for (let attempt = 0; ; attempt++) {
        try { await search.findCandidates(set, query); break; }
        catch (error) {
          if (error.code !== "index_unavailable" || attempt >= 32) throw error;
        }
      }
    });
    for (const [name, fn] of Object.entries(operations)) results[name] = await measure(fn);
    return results;
  } finally { await storage.close(); rmSync(path); }
}
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
};

const rows = [];
try {
  for (const n of sizes) {
    console.error("starting", n, loadavg());
    for (const trigger of conditions) {
      const fixture = await seed(n, trigger);
      for (let i = -1; i < pairs; i++) {
        for (const rev of i % 2 ? ["base", "head"] : ["head", "base"]) {
          const results = conversations
            ? { ...await run(rev, fixture, n, trigger, "deleteConversation"),
                ...await run(rev, fixture, n, trigger, "fenceSession") }
            : await run(rev, fixture, n, trigger);
          console.log(JSON.stringify({ adapter, n, trigger, i, rev, results, load: loadavg() }));
          if (i >= 0) rows.push({ n, trigger, rev, results });
        }
      }
    }
  }
} finally {
  delete globalThis.countAliasRows;
  hooks.deregister();
  rmSync(dir, { recursive: true, force: true });
}

let misses = 0;
for (const n of sizes) {
  for (const trigger of conditions) {
    for (const op of Object.keys(rows[0].results)) {
      const pick = (rev, key) => rows.filter(row => row.n === n && row.trigger === trigger && row.rev === rev)
        .map(row => row.results[op][key]);
      const [base, head] = ["base", "head"].map(rev => ({ p50: quantile(pick(rev, "ms"), 0.5), p95: quantile(pick(rev, "ms"), 0.95),
        sql: quantile(pick(rev, "sql"), 0.5),
        rows: quantile(pick(rev, "rows"), 0.5), scanned: quantile(pick(rev, "scanned"), 0.5),
        candidates: quantile(pick(rev, "candidates"), 0.5),
        lock: quantile(pick(rev, "holds").map(holds => Math.max(0, ...holds)), 0.5) }));
      const allowance = value => value + Math.max(value * 0.1, 20);
      // Pair by round and transaction ordinal. An additional hold has a zero baseline.
      const before = pick("base", "holds"), after = pick("head", "holds");
      const deltas = Array.from({ length: Math.max(...after.map(holds => holds.length)) }, (_, j) =>
        quantile(after.map((holds, i) => (holds[j] ?? 0) - (before[i][j] ?? 0)), 0.5));
      const added = deltas.length ? Math.max(...deltas) : 0;
      const lockMiss = added > 250;
      const miss = lockMiss || head.p50 > allowance(base.p50) || head.p95 > allowance(base.p95) ||
        (!trigger && head.sql !== base.sql);
      if (miss) misses++;
      console.log(JSON.stringify({ summary: { adapter, n, trigger, op, base, head, added, miss, lockMiss, oldLimit: trigger && head.p95 > 250 } }));
    }
  }
}
console.log(JSON.stringify({ adapter, pairs, sizes, misses }));

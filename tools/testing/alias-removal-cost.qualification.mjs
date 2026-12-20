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

const BASE = "ab8d85e16084a9c59679e41630457d89d637eabb";
const adapter = "sqlite", sizes = [1000, 4000], pairs = 5;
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
    if (!url.endsWith("?rev=base")) return next(url, context);
    const path = relative(repo, fileURLToPath(url.slice(0, -"?rev=base".length)));
    const source = execFileSync("git", ["-C", repo, "show", `${BASE}:${path}`], { encoding: "utf8", maxBuffer: 1 << 26 });
    return { format: "module", source, shortCircuit: true };
  },
});

let sample;
for (const [proto, methods] of [[DatabaseSync.prototype, ["exec"]], [StatementSync.prototype, ["get", "all", "iterate", "run"]]]) {
  for (const name of methods) {
    const original = proto[name];
    proto[name] = function (...args) {
      if (sample) sample.sql++;
      return original.apply(this, args);
    };
  }
}

const dir = mkdtempSync(join(tmpdir(), "alias-cost-"));
const owner = "garden", scope = { owner, namespace: null }, selection = { owner, namespaces: [null] };
const set = { ...selection, accessGenerations: [1] };
const editor = { kind: "mcp", client: null, sessionId: null };
const sha = text => createHash("sha256").update(text).digest("hex");
const prefix = ["mcp", "save:cost"].join("-");
const address = i => ({ client: i % 3 ? "desktop" : "mcp",
  sessionId: (i % 2 ? prefix : "ordinary") + Math.floor(i / 50), messageId: "m" + i });
assert.ok(explicitSaveAlias(address(1)));
const message = i => ({ id: "m" + i, role: "user", occurredAtMs: 1000 + i, content: "Juniper crate " + i });
const key = i => ({ scope, ...address(i), eventId: "event" + i, payloadDigest: sha(String(i)) });
const vector = Float32Array.of(1, 0, 0, 0);
const capabilities = { contextRead: true, contextRawRead: true, documentCards: true };
async function open(rev, file) {
  const { openSqliteAdapter } = await import("../../packages/adapter-sqlite/src/index.mjs?rev=" + rev);
  return openSqliteAdapter(file, { capabilities });
}

// Every pair starts with a byte copy of the same closed store.
async function seed(n) {
  const file = join(dir, "seed" + n);
  const storage = await open("head", file);
  const ids = [];
  try {
    for (let first = 0; first < n; first += 100) {
      await storage.uow.run(owner, { pauseLock: true }, async tx => {
        for (let i = first; i < first + 100; i++) {
          const { content: text, role, occurredAtMs } = message(i);
          const hash = "sha256:" + sha(text);
          await storage.raw.archive(tx, key(i), [message(i)]);
          const { id } = await storage.memories.insert(tx, scope, { text, textHash: hash,
            kind: "fact", confidence: 1, origin: "explicit", source: editor, embedding: null },
          [{ ...address(i), role, occurredAtMs }], 2000 + i);
          ids.push(id);
          const card = { id: "card" + i, scope, title: text, body: text, contentHash: hash, date: null,
            origin: "manual", sourceMessage: null, sourceMemories: [], stale: [],
            sentences: [{ source: address(i), start: 0, end: text.length }] };
          await storage.documentCards.put(tx, scope, card, { model: "fixture", vector, dimensions: vector.length });
        }
      });
      console.error("seed", n, first + 100, loadavg());
    }
  } finally { await storage.close(); }
  return { ids, file };
}

async function measure(fn) {
  const metrics = { sql: 0 }, start = performance.now();
  sample = metrics;
  try { await fn(); } finally { sample = undefined; }
  return { ms: performance.now() - start, sql: metrics.sql };
}
async function run(rev, seed, n, trigger) {
  const path = join(dir, "run-" + rev + "-" + n + "-" + crypto.randomUUID());
  copyFileSync(seed.file, path);
  if (trigger) {
    const db = new DatabaseSync(path);
    try {
      recordRemoval(db, scope, { ...address(1), client: "mcp" });
      recordRemoval(db, scope, { client: "mcp", sessionId: address(51).sessionId });
      db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(owner, "null",
        "forgotten-memory:read-receipt-address-v1:" + sha(JSON.stringify(["unknown", prefix, "gone"])));
    } finally { db.close(); }
  }
  const storage = await open(rev, path);
  try {
    const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
    const api = contextReadTestService(storage);
    const assembly = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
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
      lexical: () => api.findCandidates(set, query),
      assembly: () => assembly.readContext(set, query),
      veto: () => read(tx => capture.deniedModelPositions(tx, key(1), [message(1)])),
      forget: async () => assert.equal((await api.forget(scope, seed.ids[0], editor)).status, "forgotten"),
    };
    const results = {};
    results.coldIndex = await measure(async () => {
      for (let attempt = 0; ; attempt++) {
        try { await api.findCandidates(set, query); break; }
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
    const fixture = await seed(n);
    for (const trigger of [false, true]) {
      for (let i = -1; i < pairs; i++) {
        for (const rev of i % 2 ? ["base", "head"] : ["head", "base"]) {
          const results = await run(rev, fixture, n, trigger);
          console.log(JSON.stringify({ adapter, n, trigger, i, rev, results, load: loadavg() }));
          if (i >= 0) rows.push({ n, trigger, rev, results });
        }
      }
    }
  }
} finally {
  hooks.deregister();
  rmSync(dir, { recursive: true, force: true });
}

// Thresholds: without the trigger head p50 and p95 within base + max(10%, 20 ms)
// with the same statement count; with it head p95 at most 250 ms.
let misses = 0;
for (const n of sizes) {
  for (const trigger of [false, true]) {
    for (const op of Object.keys(rows[0].results)) {
      const pick = (rev, key) => rows.filter(row => row.n === n && row.trigger === trigger && row.rev === rev)
        .map(row => row.results[op][key]);
      const [base, head] = ["base", "head"].map(rev => ({ p50: quantile(pick(rev, "ms"), 0.5), p95: quantile(pick(rev, "ms"), 0.95),
        sql: quantile(pick(rev, "sql"), 0.5) }));
      const allowance = value => value + Math.max(value * 0.1, 20);
      const miss = trigger ? head.p95 > 250
        : head.p50 > allowance(base.p50) || head.p95 > allowance(base.p95) || head.sql !== base.sql;
      if (miss) misses++;
      console.log(JSON.stringify({ summary: { adapter, n, trigger, op, base, head, miss } }));
    }
  }
}
console.log(JSON.stringify({ adapter, pairs, sizes, misses }));

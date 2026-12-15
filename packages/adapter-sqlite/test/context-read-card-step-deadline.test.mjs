import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { localClock } from "../../../packaging/core-local/local-provider.mjs";
import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";
import { callTool, compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { buildDocumentCard } from "../../core/src/routing/card.mjs";
import { fetchForAssembly } from "../../core/src/service/context-read-assembly-evidence.mjs";
import { responseBytes } from "../../core/src/service/context-read-evidence.mjs";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { readContextMethod } from "../../core/src/service/context-read.mjs";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";

const readSet = { owner: "owner", namespaces: [null], accessGenerations: [0] };
const request = { query: "west dome", types: ["memory", "card"], intent: "current", semantic: true,
  raw: false, representation: "context-compact-v2", includeCardFetchRefs: true };
const embedding = { model: "fixture", vector: Float32Array.of(1) };
const digest = text => createHash("sha256").update(text).digest("hex");

async function fixture(namespace = null) {
  const scope = { owner: readSet.owner, namespace };
  let now = 0, ticks = 0, expireAt;
  const clock = { ...localClock, monotonicMs() {
    if (++ticks === expireAt) now = 1000;
    return now;
  }, nowMs: () => 1000 };
  const storage = createMemoryAdapter({ now: clock.nowMs, monotonicMs: clock.monotonicMs,
    capabilities: { contextRead: true, documentCards: true, rawArchive: true, semanticRetrieval: true } });
  const session = { client: "fixture", sessionId: crypto.randomUUID() };
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    async function archive(id, content) {
      const message = { id, content, role: "user", occurredAtMs: 1000 };
      const key = { ...session, scope, eventId: id, payloadDigest: digest(content) };
      assert.equal((await storage.raw.archive(tx, key, [message])).archived, 1);
      return message;
    }
    const text = "The west dome holds the telescope.";
    const entry = await archive("entry", text);
    const memory = await storage.memories.insert(tx, scope, { text, textHash: "sha256:" + digest(text), kind: "fact",
      origin: "explicit", confidence: 1, embedding, source: { kind: "mcp", client: null, sessionId: null } },
    [{ ...session, messageId: entry.id, role: entry.role, excerpt: text, occurredAtMs: 1000 }], 1000);
    const body = "The west dome shutters open at dusk.";
    const message = await archive("card", body);
    const { card } = await buildDocumentCard(message, { scope, client: session.client, canonicalSessionKey: session.sessionId });
    await storage.documentCards.put(tx, scope, { id: card.id, scope, title: "West dome", body, date: 1000,
      contentHash: digest(body), origin: "router", sourceMessage: { ...session, messageId: message.id },
      sourceMemories: [{ id: memory.id, revision: memory.revision }], sentences: [], stale: [] });
  });

  const port = storage.contextRead;
  async function read(stop, mode = "session", padding = 0) {
    now = 0;
    ticks = 0;
    expireAt = stop;
    const controller = new AbortController();
    let blocks = 0, rankings = 0, vectorDeadline, lastMemoryFormat, rankingStart;
    let cardBlocks = 0, hideCard = false;
    const deliveries = [];
    const fetch = fetchForAssembly({ ...storage, contextRead: { ...port, async evidence(...args) {
      const rows = await port.evidence(...args);
      return hideCard ? rows.map(row => row?.type === "card" ? null : row) : rows;
    } } });
    const methods = findCandidatesMethod({ clock, embedQuery: { async embedQuery() { return embedding; } },
      storage: { ...storage, contextRead: { ...port, async cardVector(...args) {
        const result = await port.cardVector(...args);
        vectorDeadline = args.at(-1).deadlineAtMs;
        if (stop === "vector" || stop === "both") now = vectorDeadline;
        return result;
      } } } });
    const reader = readContextMethod({ storage, clock, sessionLinkedCards: mode === "session",
      startEmbedding: methods.startAssemblyEmbedding,
      counter: { count: text => padding ? 1 : Math.ceil(Buffer.byteLength(text) / 8) },
      format(value) {
        // The trial and final count each format both variants when notices are enabled.
        if (value.items.length && ++blocks === (mode === "off" ? 2 : 3) && stop === "skip") now = 1000;
        if (!rankings && value.items.length) lastMemoryFormat = ticks;
        // The card trial formats both variants before the final delivery block.
        if (value.items.length === 2 && ++cardBlocks === 3) {
          if (stop === "settle" || stop === "settle-stale") now = 1000;
          hideCard = stop === "settle-stale" || stop === "stale";
        }
        return formatBlock(value) + (value.items.length ? " ".repeat(padding) : "");
      },
      async find(...args) {
        if (args[1].types.includes("card")) rankingStart = ticks;
        const found = await methods.findForAssembly(...args);
        if (args[1].types.includes("card")) {
          rankings++;
          if (stop === "ranking" || stop === "both") now = 1000;
        }
        return found;
      },
      async fetch(...args) {
        const evidence = await fetch(...args);
        return { ...evidence,
          async prepareLinkedCards(...params) {
            if (stop === "abort") controller.abort();
            if (stop === "empty") return [];
            const picks = await evidence.prepareLinkedCards(...params);
            return stop === "omit" ? [] : picks;
          },
          async deliver(...params) {
            const snapshot = await evidence.deliver(...params);
            deliveries.push(params[0].length);
            if (stop === "drop") now = 1000;
            return snapshot;
          },
        };
      },
    });
    const input = mode === "off" ? { ...request, types: ["memory"], includeCardFetchRefs: undefined } : request;
    const result = await reader({ ...readSet, namespaces: [namespace] }, input, { signal: controller.signal });
    return { ...result, rankings, vectorDeadline, deliveries, lastMemoryFormat, rankingStart };
  }
  await read();
  return read;
}

function marked({ diagnostics: { candidates } }) {
  assert.equal(candidates.coverage.status, "partial");
  assert.deepEqual(candidates.channels.lexical.causes, ["timeout"]);
}

for (const stop of ["skip", "ranking", "drop", "abort", "both"]) {
  test("card step preserves the memory pack and marks timeout: " + stop, async () => {
    const read = await fixture();
    const mode = stop === "abort" ? "linked" : "session";
    // A dropped card already qualified, so the memory pack retains its omission notice.
    const control = await read(stop === "drop" ? "omit" : "empty", mode);
    const result = await read(stop, mode);
    assert.equal(result.rankings, stop === "skip" || stop === "abort" ? 0 : 1);
    assert.deepEqual(result.deliveries, stop === "drop" ? [2, 1] : [1]);
    assert.equal(JSON.stringify(result.assembly), JSON.stringify(control.assembly));
    assert.equal(formatBlock(result.assembly), formatBlock(control.assembly));
    assert.deepEqual(result.diagnostics.budget, control.diagnostics.budget);
    assert.deepEqual(result.diagnostics.candidates.channels.semantic.causes, stop === "both" ? ["timeout"] : []);
    marked(result);
  });
}

test("finished card step keeps complete coverage", async () => {
  const result = await (await fixture())();
  assert.deepEqual(result.deliveries, [2]);
  assert.equal(result.diagnostics.candidates.coverage.status, "complete");
  assert.deepEqual(result.diagnostics.candidates.channels.lexical.causes, []);
});

test("every deadline between final memory formatting and session ranking records the stop", async () => {
  const read = await fixture();
  const { lastMemoryFormat, rankingStart } = await read();
  assert.ok(rankingStart > lastMemoryFormat);
  for (let tick = lastMemoryFormat + 1; tick <= rankingStart; tick++) {
    const result = await read(tick);
    assert.equal(result.rankings, 0);
    assert.deepEqual(result.deliveries, [1]);
    marked(result);
    assert.equal(result.diagnostics.stops.deadline, true, "clock read " + tick);
  }
});

for (const mode of ["session", "linked"]) {
  test(mode + " cards expiring during final formatting never enter delivery", async () => {
    const read = await fixture();
    for (const stop of ["settle", "settle-stale"]) {
      const control = await read(stop === "settle" ? "omit" : "empty", mode);
      const result = await read(stop, mode);
      assert.deepEqual(result.deliveries, [1]);
      assert.deepEqual(result.assembly, control.assembly);
      assert.deepEqual(result.diagnostics.budget, control.diagnostics.budget);
      assert.equal(result.diagnostics.stops.deadline, true);
      assert.ok(result.snapshot);
      marked(result);
    }
    await assert.rejects(read("stale", mode), { code: "snapshot_stale" });
  });
}

test("card vector deadline alone marks only semantic coverage", async () => {
  const result = await (await fixture())("vector");
  assert.equal(result.vectorDeadline, 250);
  assert.deepEqual(result.deliveries, [1]);
  assert.equal(result.diagnostics.candidates.coverage.status, "partial");
  assert.deepEqual(result.diagnostics.candidates.channels.semantic.causes, ["timeout"]);
  assert.deepEqual(result.diagnostics.candidates.channels.lexical.causes, []);
});

test("cards off keeps memory diagnostics at the deadline", async () => {
  const read = await fixture();
  const control = await read(undefined, "off");
  const result = await read("skip", "off");
  assert.equal(result.rankings, 0);
  assert.deepEqual(result.assembly, control.assembly);
  assert.deepEqual(result.diagnostics, { ...control.diagnostics,
    stops: { ...control.diagnostics.stops, deadline: true },
    trace: { ...control.diagnostics.trace, timings: { assemblyMs: 1000 } } });
});

async function lastLinkedPadding(read, fitsResponse = result => result.assembly.items.length) {
  let fits = 1, exceeds = 65_536;
  while (exceeds - fits > 1) {
    const padding = Math.floor((fits + exceeds) / 2);
    if (fitsResponse(await read("skip", "linked", padding))) fits = padding;
    else exceeds = padding;
  }
  return fits;
}

test("escaped project refs keep the same snapshot boundary with and without a timeout", async () => {
  const read = await fixture('project\0西側"圓頂\\甲');
  const fits = await lastLinkedPadding(read, result => result.snapshot);
  for (const mode of ["linked", "session"]) {
    const padding = mode === "linked" ? fits : fits - (Buffer.byteLength(JSON.stringify("card_index_rebuilding")) - 1);
    for (const stop of ["empty", mode === "linked" ? "skip" : "both"]) {
      const last = await read(stop, mode, padding);
      const next = await read(stop, mode, padding + 1);
      assert.ok(last.snapshot);
      assert.equal(next.snapshot, null);
      assert.equal(last.assembly.items.length, 1);
      assert.deepEqual(next.assembly, last.assembly);
      assert.ok(responseBytes({ metered: last.assembly, diagnostics: last.diagnostics, snapshot: last.snapshot }) + padding <= 65_536);
    }
  }
});

test("linked byte trials reserve timeout even at the last fitting byte", async t => {
  const read = await fixture();
  const fits = await lastLinkedPadding(read);
  const stringify = t.mock.method(JSON, "stringify");
  const result = await read("skip", "linked", fits);
  stringify.mock.restore();
  const trials = stringify.mock.calls.map(({ arguments: [arg] }) => arg?.value?.diagnostics)
    .filter(d => d?.items.length);
  assert.ok(trials.length > 0);
  for (const trial of trials) assert.deepEqual(trial.candidates.channels.lexical.causes, ["timeout"]);
  marked(result);
  const bytes = responseBytes({ metered: result.assembly, diagnostics: result.diagnostics, snapshot: result.snapshot }) + fits;
  assert.ok(bytes <= 65_536 && bytes > 65_280, String(bytes));
});

test("session trials reserve both timeouts at the exact rebuilding boundary", async t => {
  const read = await fixture();
  const fits = await lastLinkedPadding(read);
  const padding = fits - (Buffer.byteLength(JSON.stringify("card_index_rebuilding")) - 1);
  const stringify = t.mock.method(JSON, "stringify");
  const result = await read("both", "session", padding);
  stringify.mock.restore();
  assert.equal(result.assembly.items.length, 1);
  assert.equal((await read("both", "session", padding + 1)).assembly.items.length, 0);
  const trials = stringify.mock.calls.map(({ arguments: [arg] }) => arg?.value?.diagnostics)
    .filter(d => d?.items.length);
  assert.ok(trials.length > 0);
  for (const { candidates } of trials) {
    assert.deepEqual(candidates.channels.lexical.causes, ["timeout", "card_index_rebuilding"]);
    assert.deepEqual(candidates.channels.semantic.causes, ["timeout"]);
  }
  marked(result);
  assert.deepEqual(result.diagnostics.candidates.channels.semantic.causes, ["timeout"]);
  const bytes = responseBytes({ metered: result.assembly, diagnostics: result.diagnostics, snapshot: result.snapshot }) + padding;
  assert.ok(bytes <= 65_536 && bytes > 65_280, String(bytes));
});

for (const sessionLinkedCards of [true, false]) {
  const mode = sessionLinkedCards ? "session" : "linked";
  test(mode + " card trials keep the full memory pack at both default budgets", async t => {
    let now = 0;
    const clock = { ...localClock, monotonicMs: () => now, nowMs: () => 1700000000000 };
    const personal = { owner: "owner", namespace: "personal\0" };
    const file = scratch();
    t.after(file.remove);
    const storage = await openSqliteAdapter(file.path, { now: clock.nowMs, monotonicMs: clock.monotonicMs,
      capabilities: { contextRead: true, documentCards: true, semanticRetrieval: true } });
    t.after(() => storage.close());
    const encoding = tokenizer.get_encoding("o200k_base");
    t.after(() => encoding.free());
    const counter = { count: text => encoding.encode(text, [], []).length, compactBlockParts };
    // The extra 22 bytes in the session trial cover the rebuilding cause less the status change.
    const longer = sessionLinkedCards ? 32 : 54;
    await storage.uow.run(personal.owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < 64; i++) {
        const text = ("dome " + String(i).padStart(2, "0") + " ").padEnd(i < longer ? 505 : 504, "=");
        await storage.memories.insert(tx, personal, { text, textHash: "sha256:" + digest(text), kind: "fact",
          origin: "explicit", confidence: 1, source: { kind: "import", client: null, sessionId: null },
          embedding: { model: "fixture", vector: [1] } }, [], 1000 + i);
      }
    });
    const query = { query: "dome", types: ["memory", "card"], intent: "current" };
    const fetch = fetchForAssembly(storage);
    const target = { model: "fixture", dimensions: 1 };
    for (const maxTokens of [3000, 6000]) {
      const local = maxTokens === 3000;
      const methods = findCandidatesMethod({ storage, clock, embedQuery: { async embedQuery() { return embedding; } },
        ...(local && { memoryQueryTarget: target, cardQueryTarget: target }) });
      async function run(stop) {
        now = 0;
        const reader = readContextMethod({ storage, clock, sessionLinkedCards, counter, format: formatBlock,
          find: methods.findForAssembly, startEmbedding: methods.startAssemblyEmbedding,
          async fetch(...args) {
            const evidence = await fetch(...args);
            return { ...evidence, async prepareLinkedCards(...params) {
              if (stop) now = 1000;
              return evidence.prepareLinkedCards(...params);
            } };
          } });
        if (!local) return reader({ ...readSet, namespaces: [personal.namespace] },
          { ...query, raw: false, representation: "context-compact-v2", includeCardFetchRefs: true });
        let result;
        const host = { async readContext(...args) {
          result = await reader(...args);
          return result;
        } };
        const reply = await callTool(host, personal, { issue: () => null }, "read_memory_context", query, undefined, undefined, true);
        assert.equal(reply.isError, false, reply.content[0].text.slice(0, 200));
        return result;
      }
      await run(false); // Publish the indexes before measuring the pack.
      for (const stop of [false, true]) {
        await t.test(maxTokens + (stop ? " stopped" : " uninterrupted"), async () => {
          const result = await run(stop);
          const { assembly, diagnostics, snapshot } = result;
          assert.equal(assembly.items.length, 64);
          assert.equal(diagnostics.budget.maxTokens, maxTokens);
          assert.equal(diagnostics.budget.used, sessionLinkedCards ? 1292 : 1270);
          assert.equal(diagnostics.stops.deadline, stop);
          if (stop) marked(result);
          else assert.equal(diagnostics.candidates.coverage.status, "complete");
          assert.ok(responseBytes({ metered: assembly, diagnostics, snapshot }) <= 65_536);
        });
      }
    }
  });
}

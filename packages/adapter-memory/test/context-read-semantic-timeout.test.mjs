import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { localClock } from "../../../packaging/core-local/local-provider.mjs";
import tokenizer from "../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { callTool, compactBlockParts, formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
import { buildDocumentCard } from "../../core/src/routing/card.mjs";
import { fetchForAssembly } from "../../core/src/service/context-read-assembly-evidence.mjs";
import { responseBytes } from "../../core/src/service/context-read-evidence.mjs";
import { findCandidatesMethod } from "../../core/src/service/context-read-find.mjs";
import { readContextMethod } from "../../core/src/service/context-read.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const request = { query: "west dome", types: ["memory", "card"], intent: "current", semantic: true,
  raw: false, representation: "context-compact-v2", includeCardFetchRefs: true };
const embedding = { model: "fixture", vector: Float32Array.of(1) };
const digest = text => createHash("sha256").update(text).digest("hex");

async function fixture() {
  let now = 0;
  const clock = { ...localClock, monotonicMs: () => now, nowMs: () => 1000 };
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
    await storage.memories.insert(tx, scope, { text, textHash: "sha256:" + digest(text), kind: "fact",
      origin: "explicit", confidence: 1, embedding, source: { kind: "mcp", client: null, sessionId: null } },
    [{ ...session, messageId: entry.id, role: entry.role, excerpt: text, occurredAtMs: 1000 }], 1000);
    const body = "The west dome shutters open at dusk.";
    const message = await archive("card", body);
    const { card } = await buildDocumentCard(message, { scope, client: session.client, canonicalSessionKey: session.sessionId });
    await storage.documentCards.put(tx, scope, { id: card.id, scope, title: "West dome", body, date: 1000,
      contentHash: digest(body), origin: "router", sourceMessage: { ...session, messageId: message.id },
      sourceMemories: [], sentences: [], stale: [] });
  });

  const port = storage.contextRead;
  async function read(fault, { enabled = true, hidePartial = false, padding = 0 } = {}) {
    now = 0;
    let primary, mixed, vectorDeadline, embeddings = 0;
    const contextRead = { ...port,
      async lexical(...args) {
        const result = await port.lexical(...args);
        if (!args[2].types.includes("card")) return result;
        if (fault === "lexical") return { ...result, cardTimedOut: true };
        if (fault === "capped") return { ...result, matched: null };
        return result;
      },
      async cardVector(...args) {
        const result = await port.cardVector(...args);
        vectorDeadline = args.at(-1).deadlineAtMs;
        if (fault === "semantic") now = vectorDeadline;
        if (fault === "deadline") now = 1000;
        return result;
      },
    };
    const methods = findCandidatesMethod({ storage: { ...storage, contextRead }, clock,
      embedQuery: { async embedQuery() { embeddings++; return embedding; } } });
    const reader = readContextMethod({ storage, clock, sessionLinkedCards: enabled, fetch: fetchForAssembly(storage),
      startEmbedding: methods.startAssemblyEmbedding,
      counter: { count: text => padding ? 1 : Math.ceil(Buffer.byteLength(text) / 8) },
      format: value => formatBlock(value) + (value.items.length ? " ".repeat(padding) : ""),
      async find(...args) {
        const found = await methods.findForAssembly(...args);
        if (args[1].types.length === 1) primary = structuredClone(found.result);
        else {
          mixed = found.result;
          // Keep the same ranked rows but hide the optional ranking's status for the pack comparison.
          if (hidePartial) return { ...found, result: { ...mixed, coverage: { ...mixed.coverage, status: "complete" } } };
        }
        return found;
      },
    });
    const result = await reader(readSet, request);
    assert.equal(embeddings, 1);
    assert.equal(primary.coverage.status, "complete");
    assert.equal(primary.channels.semantic.state, "ready");
    return { ...result, candidates: result.diagnostics.candidates, primary, mixed, vectorDeadline };
  }
  await read(); // Publish both indexes before comparing reads.
  return read;
}

test("card vector timeout marks semantic coverage and preserves the memory pack", async () => {
  const read = await fixture();
  const baseline = await read("semantic", { hidePartial: true });
  const result = await read("semantic");
  assert.equal(result.vectorDeadline, 250);
  assert.deepEqual(result.mixed.channels.semantic.causes, ["timeout"]);
  assert.deepEqual(result.mixed.channels.lexical.causes, []);
  assert.deepEqual(result.mixed.items.map(item => item.ref.type), ["memory"]);
  assert.equal(result.assembly.items.length, 1);
  assert.deepEqual(result.assembly, baseline.assembly);
  assert.deepEqual(result.diagnostics.budget, baseline.diagnostics.budget);
  assert.equal(result.candidates.coverage.status, "partial");
  assert.deepEqual(result.candidates.channels.semantic, { ...result.primary.channels.semantic, causes: ["timeout"] });
  assert.deepEqual(result.candidates.channels.lexical, result.primary.channels.lexical);
});

test("complete mixed ranking attaches the card without a mark", async () => {
  const { assembly, candidates, mixed, vectorDeadline } = await (await fixture())();
  assert.equal(vectorDeadline, 250);
  assert.equal(mixed.coverage.status, "complete");
  assert.ok(assembly.items.some(item => typeof item.ref === "string"));
  assert.equal(candidates.coverage.status, "complete");
  assert.deepEqual(candidates.channels.semantic.causes, []);
  assert.deepEqual(candidates.channels.lexical.causes, []);
});

test("lexical timeout stays on the lexical channel", async () => {
  const { candidates } = await (await fixture())("lexical");
  assert.equal(candidates.coverage.status, "partial");
  assert.deepEqual(candidates.channels.lexical.causes, ["timeout"]);
  assert.deepEqual(candidates.channels.semantic.causes, []);
});

test("a short capped scan marks coverage without inventing a cause", async () => {
  const { mixed, candidates, primary } = await (await fixture())("capped");
  assert.equal(mixed.coverage.status, "partial");
  assert.deepEqual(mixed.channels.semantic.causes, []);
  assert.deepEqual(mixed.channels.lexical.causes, []);
  assert.equal(candidates.coverage.status, "partial");
  assert.deepEqual(candidates.channels, primary.channels);
});

test("disabled session selection keeps the primary diagnostics", async () => {
  const read = await fixture();
  const control = await read(undefined, { enabled: false });
  const result = await read("semantic", { enabled: false });
  assert.equal(result.mixed, undefined);
  assert.equal(result.vectorDeadline, undefined);
  assert.deepEqual(result.diagnostics, control.diagnostics);
  assert.deepEqual(result.candidates.coverage, result.primary.coverage);
  assert.deepEqual(result.candidates.channels, result.primary.channels);
});

test("session byte trials keep the lexical boundary and fit the semantic mark", async t => {
  const read = await fixture();
  const cap = 65_536;
  let fits = 1, exceeds = cap;
  while (exceeds - fits > 1) {
    const padding = Math.floor((fits + exceeds) / 2);
    const result = await read("semantic", { enabled: false, padding });
    if (result.assembly.items.length) fits = padding;
    else exceeds = padding;
  }
  // The empty arrays already include brackets. Changing complete to partial saves one byte.
  const reserve = Buffer.byteLength(JSON.stringify("card_index_rebuilding")) - 1;
  const padding = fits - reserve;
  // The total alone cannot distinguish a funded timeout from a lexical-only trial.
  const stringify = t.mock.method(JSON, "stringify");
  const { assembly, diagnostics, snapshot } = await read("semantic", { padding });
  stringify.mock.restore();
  assert.equal(assembly.items.length, 1);
  assert.equal((await read("semantic", { padding: padding + 1 })).assembly.items.length, 0);
  const trials = stringify.mock.calls.map(({ arguments: [arg] }) => arg?.value?.diagnostics)
    .filter(d => d?.items.length && d.candidates.channels.lexical.causes.includes("card_index_rebuilding"));
  assert.ok(trials.length > 0);
  for (const trial of trials) assert.deepEqual(trial.candidates.channels.semantic.causes, ["timeout"]);
  assert.deepEqual(diagnostics.candidates.channels.semantic.causes, ["timeout"]);
  const bytes = responseBytes({ metered: assembly, diagnostics, snapshot }) + padding;
  assert.ok(bytes <= cap && bytes > cap - 256, String(bytes));
});

test("a mixed timeout returned at the read deadline preserves the stopped memory pack", async () => {
  const read = await fixture();
  const control = await read("deadline", { hidePartial: true });
  const result = await read("deadline");
  assert.equal(result.vectorDeadline, 250);
  assert.equal(result.mixed.coverage.status, "partial");
  assert.deepEqual(result.mixed.channels.semantic.causes, ["timeout"]);
  assert.equal(result.diagnostics.stops.deadline, true);
  assert.equal(result.assembly.items.length, 1);
  assert.deepEqual(result.assembly, control.assembly);
  assert.deepEqual(result.diagnostics.budget, control.diagnostics.budget);
  assert.equal(result.candidates.coverage.status, "partial");
  assert.deepEqual(result.candidates.channels.semantic.causes, ["timeout"]);
});

test("complete session ranking keeps 64 memories at both default token budgets", async t => {
  const clock = { ...localClock, nowMs: () => 1700000000000, monotonicMs: () => 0 };
  const personal = { owner: "owner", namespace: "personal\0" };
  const storage = createMemoryAdapter({ now: clock.nowMs, monotonicMs: clock.monotonicMs,
    capabilities: { contextRead: true, documentCards: true, rawArchive: true } });
  const encoding = tokenizer.get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  const writer = createMemoryService({ storage, clock, config: {}, model: null, embedder: null,
    gate: { async assertOpen() {} }, tokens: { countTokens: count } });
  const handles = { issue: () => null };
  // Repeated punctuation keeps the formatted block small in tokens but near the response byte cap.
  for (let i = 0; i < 64; i++) {
    const content = ("dome " + String(i).padStart(2, "0") + " ").padEnd(i < 62 ? 533 : 532, "=");
    const saved = await callTool(writer, personal, handles, "remember_memory", { content });
    assert.ok(!saved.isError, saved.content[0].text);
  }
  const methods = findCandidatesMethod({ storage, clock });
  const rankings = [];
  const reader = readContextMethod({ storage, clock, counter: { count, compactBlockParts }, format: formatBlock,
    sessionLinkedCards: true, fetch: fetchForAssembly(storage), startEmbedding: methods.startAssemblyEmbedding,
    async find(...args) {
      const found = await methods.findForAssembly(...args);
      if (args[1].types.includes("card")) rankings.push(found.result.coverage.status);
      return found;
    } });
  const query = { query: "dome", types: ["memory", "card"], intent: "current" };
  async function hostRead() {
    let result;
    const host = { async readContext(...args) {
      result = await reader(...args);
      return result;
    } };
    const wire = await callTool(host, personal, handles, "read_memory_context", query, undefined, undefined, true);
    assert.ok(!wire.isError, wire.content[0].text);
    return result;
  }
  await hostRead(); // Publish the indexes before measuring either budget.
  rankings.length = 0;
  const local = await hostRead();
  const engine = await reader({ ...readSet, namespaces: [personal.namespace] },
    { ...query, representation: "context-compact-v2", raw: false, includeCardFetchRefs: true });
  assert.deepEqual(rankings, ["complete", "complete"]);
  assert.deepEqual([local, engine].map(r => r.diagnostics.budget.maxTokens), [3000, 6000]);
  assert.deepEqual([local, engine].map(r => r.assembly.items.length), [64, 64]);
});

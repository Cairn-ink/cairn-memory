import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { localClock } from "../../../packaging/core-local/local-provider.mjs";
import { formatBlock } from "../../../packaging/core-local/wire-tools.mjs";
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
  const fetch = fetchForAssembly(storage);
  async function read(stop, mode = "session", padding = 0) {
    now = 0;
    const controller = new AbortController();
    let blocks = 0, rankings = 0, vectorDeadline;
    const deliveries = [];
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
        return formatBlock(value) + (value.items.length ? " ".repeat(padding) : "");
      },
      async find(...args) {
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
    const result = await reader(readSet, input, { signal: controller.signal });
    return { ...result, rankings, vectorDeadline, deliveries };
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

test("linked byte trials reserve timeout even at the last fitting byte", async t => {
  const read = await fixture();
  let fits = 1, exceeds = 65_536;
  while (exceeds - fits > 1) {
    const padding = Math.floor((fits + exceeds) / 2);
    if ((await read("skip", "linked", padding)).assembly.items.length) fits = padding;
    else exceeds = padding;
  }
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

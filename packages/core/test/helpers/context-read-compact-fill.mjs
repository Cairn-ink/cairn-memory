import assert from "node:assert/strict";
import { fuseCandidates } from "../../src/retrieval/fusion.mjs";
import { fetchForAssembly } from "../../src/service/context-read-assembly-evidence.mjs";
import { readContextMethod } from "../../src/service/context-read.mjs";
import { createMemoryService } from "../../src/service/index.mjs";
import { format, input, readSet } from "./context-read-compact.mjs";
import { hostedScope as scope, memory, serviceFake } from "./service-fake.mjs";

export const observationText = i => "Telescope observation " + i + ".";
const refOf = ({ id }) => ({ type: "memory", id, namespace: scope.namespace });
const qualify = ({ id, revision }) => ({ type: "memory", scope, id, revision });
const scored = (row, i) => ({ ref: refOf(row), qualified: qualify(row), score: 1 - i / 256 });
const generations = [{ memory: 1 }];
export const request = { ...input, semantic: true, budget: { maxTokens: 3000 } };

export function fixture(counter, { withReceipts = true, text = observationText, size = 132, block = format, createService = createMemoryService, now = () => 0, withRaw = false } = {}) {
  if (typeof counter === "function") counter = { count: counter };
  const observations = Array.from({ length: size }, (_, i) => memory("observation-" + i, { text: text(i) }));
  const lexical = observations.map(scored);
  const semantic = observations.slice().reverse().map(scored);
  const { calls, storage, deps, hooks } = serviceFake({ rows: observations, recall: true, semantic: true });
  const byId = new Map(observations.map((row, i) => [row.id, { row, i }]));
  const distances = new Map(semantic.map(({ ref, score }) => [ref.id, 1 - score]));
  hooks.vectorDistance = ({ id }) => distances.get(id);
  const depths = [], batches = [];
  Object.assign(storage.capabilities, { contextRead: true, documentCards: true, inspect: true });
  storage.inspect = { identity() {}, item() {}, list() {} };
  storage.contextRead = {
    maintenanceAvailable: true,
    async identity() { return { storeId: "fixture", cursorKey: new Uint8Array(32) }; },
    async observeIndex() {
      return { indexState: "current", ready: true,
        byType: { memory: { eligible: observations.length, indexed: observations.length } },
        maintenance: { available: true, state: "ready", buildState: "ready", reason: null, progress: null } };
    },
    async lexical(_tx, _set, _selection, _query, depth) {
      depths.push(depth);
      return { matched: lexical.length, rows: lexical.slice(0, depth).map(({ qualified: ref, score }) => ({ ref, score })) };
    },
    async snapshotState() { return generations; },
    async evidence(_tx, _set, refs) {
      return refs.map(ref => {
        const { row, i } = byId.get(ref.id);
        return { type: "memory", ref, text: row.text, metadata: { state: "active", reviewState: "none",
          filing: { status: "unfiled" }, kind: row.kind, origin: row.origin, confidence: row.confidence },
        qualification: null, attribution: { status: "unassessed", commitment: "unknown" }, sourceAccess: "available",
        // Dates interleave across the old and new sets after the relevance cutoff.
        receipts: withReceipts ? [{ id: "receipt-" + i, client: "fixture", sessionId: "observations", eventId: String(i),
          role: "user", excerpt: row.text, createdAtMs: i, occurredAtMs: Date.UTC(2026, 0, 1, 0, (i * 17) % 137) }] : [],
        receiptCoverage: { status: "complete", included: Number(withReceipts), omitted: 0 } };
      });
    },
  };
  if (withRaw) {
    storage.capabilities.contextRawRead = true;
    const turn = { scope, conversationId: "observation", messageId: "raw", role: "user", occurredAtMs: null,
      ranges: [{ start: 0, text: "A telescope follows a distant comet." }], witness: "retained" };
    storage.contextRead.raw = {
      async search() { return { turns: [turn], coverage: "included" }; },
      async revalidate(_tx, _set, turns) { assert.deepEqual(turns, [turn]); return true; },
    };
  }
  storage.documentCards = {
    async cardsForMemories(tx, target, ids) {
      assert.ok(tx.options.readOnly);
      assert.deepEqual(target, scope);
      batches.push(ids);
      assert.ok(ids.length <= 64);
      return [];
    },
  };
  const clock = { ...deps.clock, nowMs: () => 100, monotonicMs: now };
  const service = createService({ ...deps, clock, contextReadCounter: counter, contextReadFormat: block });
  function reference(actual, limit, readRequest = request) {
    const { rows } = fuseCandidates(lexical, semantic, { preset: "rrf-k60-d64-compact", depth: 64, limit,
      semanticState: "ready", coverageComplete: true });
    const items = rows.map(({ qualified: ref, fusionScore, channels }, i) => ({ ref, fusionScore, channels, rank: i + 1 }));
    const { channels, coverage, trace } = actual.diagnostics.candidates;
    const read = readContextMethod({ storage, clock, counter, format: block, fetch: fetchForAssembly(storage),
      async find() { return { generations, result: { items, channels, coverage, trace } }; },
    });
    return read(readSet, readRequest);
  }
  return { service, reference, depths, batches, calls };
}

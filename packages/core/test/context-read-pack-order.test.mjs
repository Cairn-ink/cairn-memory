import assert from "node:assert/strict";
import { test } from "node:test";
import { readContextMethod } from "../src/service/context-read.mjs";
import { format, input, readSet } from "./helpers/context-read-compact.mjs";

const scope = { owner: readSet.owner, namespace: readSet.namespaces[0] };
const memories = ["west", "east", "north", "south"].map((id, i) => ({
  item: { type: "memory", ref: { type: "memory", scope, id, revision: 1 }, text: id,
    state: "active", kind: "fact", origin: "explicit", reviewState: "none", confidence: 1,
    filing: { status: "unfiled" }, provenance: { sourceAccess: "available", coverage: { status: "complete" } } },
  sources: [{ id, role: "user", excerpt: id, createdAtMs: i, occurredAtMs: Date.UTC(2026, 0, [4, 1, 3, 2][i]) }],
  amendments: [], fence: "fence-" + id,
}));
const cards = memories.slice(0, 2).map(({ item: { ref: memory } }) => {
  const id = memory.id + "-notes";
  return { memory, evidence: {
    item: { type: "card", ref: { type: "card", scope, id, revision: 1, bodyRevision: 1 },
      title: "", body: id, origin: "manual", state: "active" },
    documentCard: true, cardFetchRef: "fetch-" + id, sources: [], amendments: [], fence: "fence-" + id,
  } };
});
const compact = ["memory-compact-v1", "context-compact-v2"];
const byDate = ["east", "south", "north", "west"];
const byRank = ["west", "east", "north", "south"];
const ids = result => result.diagnostics.items.map(({ ref }) => ref.id);
const bodies = result => result.assembly.items.map(({ body }) => body);

function read(compactOrder, { representation = compact[1], maxTokens = 1000, ranks = [1, 2, 3, 4],
  includeCompactItemRank = false, projections = [], count = Buffer.byteLength, block = format } = {}) {
  const linked = representation === compact[1];
  const items = memories.map(({ item: { ref } }, i) => ({ ref, rank: ranks[i] }));
  const readContext = readContextMethod({
    storage: { uow: {}, capabilities: {} }, clock: { monotonicMs: () => 0, nowMs: () => 0 },
    compactOrder, includeCompactItemRank, sessionLinkedCards: linked, counter: { count },
    format(value, refs) {
      projections.push(refs?.map(ref => ref.id));
      return block(value);
    },
    async find() {
      return { result: { items, channels: { lexical: { causes: [] }, semantic: { state: "disabled", causes: ["disabled", "absent"] } },
        coverage: { status: "complete", depths: { lexical: items.length }, omitted: {} }, trace: {} } };
    },
    async fetch() {
      return { rows: memories, payload: () => ({}),
        async prepareLinkedCards(refs, _active, issue) {
          projections.push(["parents", ...refs.map(ref => ref.id)]);
          const picks = cards.filter(({ memory }) => refs.includes(memory));
          for (const { evidence } of picks) issue.qualified(evidence.item.ref);
          return picks;
        },
        async deliver(rows) { return rows.map(row => row.item.ref.id).join("."); },
      };
    },
  });
  return readContext(readSet, { ...input, representation, budget: { maxTokens },
    ...(linked && { types: ["memory", "card"], includeCardFetchRefs: true }) });
}

test("compact rank order keeps linked cards immediately after their memories", async () => {
  for (const representation of compact) {
    const options = { representation, includeCompactItemRank: true };
    const date = await read("date", options);
    const rank = await read("rank", options);
    const withCards = order => order.flatMap(id => representation === compact[1] && ["west", "east"].includes(id)
      ? [id, id + "-notes"] : [id]);
    assert.deepEqual(bodies(date), withCards(byDate));
    assert.deepEqual(ids(date), bodies(date));
    assert.deepEqual(bodies(rank), withCards(byRank));
    assert.deepEqual(ids(rank), bodies(rank));
    for (const [i, detail] of rank.diagnostics.items.entries()) {
      const parent = detail.linkedFrom ?? detail.ref;
      assert.equal(detail.rank, byRank.indexOf(parent.id) + 1);
      if (detail.linkedFrom) assert.deepEqual(detail.linkedFrom, rank.diagnostics.items[i - 1].ref);
    }
  }
});

test("equal ranks preserve date order across memory and card groups", async () => {
  const result = await read("rank", { ranks: [1, 1, 3, 2] });
  assert.deepEqual(ids(result), ["east", "east-notes", "west", "west-notes", "south", "north"]);
  assert.deepEqual(bodies(result), ids(result));
});

test("both orders fit the same refs in date order at every budget", async () => {
  for (const representation of compact) {
    let cut = false, full = false;
    for (const maxTokens of [300, 350, 400, 1000]) {
      const options = { representation, maxTokens };
      const trials = [], rankedTrials = [];
      const date = await read("date", { ...options, projections: trials });
      const rank = await read("rank", { ...options, projections: rankedTrials });
      assert.deepEqual(rankedTrials.slice(0, trials.length), trials, "date-ordered fitting projections");
      assert.deepEqual(new Set(ids(rank)), new Set(ids(date)));
      const entries = result => new Map(result.diagnostics.items.map((detail, i) =>
        [detail.ref.id, { detail, item: result.assembly.items[i] }]));
      assert.deepEqual(entries(rank), entries(date));
      assert.deepEqual({ ...rank.diagnostics, items: date.diagnostics.items }, date.diagnostics);
      assert.equal(rank.snapshot, date.snapshot);
      assert.equal(Buffer.byteLength(format(rank.assembly)), Buffer.byteLength(format(date.assembly)));
      assert.equal(Buffer.byteLength(JSON.stringify(rank)), Buffer.byteLength(JSON.stringify(date)));
      assert.ok(rank.diagnostics.budget.used <= maxTokens);
      const selected = ids(date).filter(id => byRank.includes(id));
      if (representation === compact[1]) assert.ok(trials.some(row =>
        row[0] === "parents" && row.slice(1).join() === selected.join()));
      if (selected.length >= 2) {
        assert.notDeepEqual(ids(rank), ids(date));
        cut ||= selected.length < memories.length && date.diagnostics.stops.budget;
        full ||= selected.length === memories.length;
      }
    }
    assert.ok(cut && full);
  }
});

test("an oversized rank render keeps the fitted items and budget", async () => {
  const representation = compact[0];
  const date = await read("date", { representation });
  const maxTokens = date.diagnostics.budget.used;
  const count = text => Buffer.byteLength(text) + Number(text.includes('"body":"west"},{"date":'));
  const limited = { representation, count, maxTokens };
  assert.deepEqual(await read("rank", limited), await read("date", limited));

  const block = value => format(value) + (value.items[0]?.body === "west" && value.items.length > 1 ? " ".repeat(65536) : "");
  const padded = { representation, block, count: () => 1 };
  assert.deepEqual(await read("rank", padded), await read("date", padded));
});

test("date is the byte-identical default and full representations ignore rank", async () => {
  for (const representation of [...compact, "representation-v2", "representation-v2-dated"]) {
    const date = JSON.stringify(await read("date", { representation }));
    assert.equal(JSON.stringify(await read(undefined, { representation })), date);
    if (!compact.includes(representation)) assert.equal(JSON.stringify(await read("rank", { representation })), date);
  }
});

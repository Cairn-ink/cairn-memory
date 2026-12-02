import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { ledgerDropSelector, ledgerRowKey } from "../src/ledger/index.mjs";
import {
  amendmentBoundary, amendmentExcerptBoundary, amendmentExcerptCases,
  captureBoundary, cardBoundary, judgeBoundary, rationaleBoundary, scope,
} from "./helpers/purge-output-boundary.mjs";

// Core tests can load the sibling adapter without an adapter dependency install.
const adapterImports = new Map([
  ["@cairn-ink/core", new URL("../src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(adapterImports.get(specifier) ?? specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const storage = () => createMemoryAdapter({
  capabilities: {
    rawArchive: true, documentCards: true, documentCardSearch: true, placement: true, inspect: true,
    semanticRetrieval: true, supersession: true, conflictEdges: true,
  },
});
const read = (adapter, work) => adapter.uow.run(scope.owner, { readOnly: true }, work);

// This optional host port has no engine adapter implementation. Keep its
// writes staged until the memory adapter transaction commits.
function withLedger(adapter) {
  let committed = new Map();
  const active = new WeakMap();
  const rows = tx => active.get(tx);
  return {
    ...adapter,
    capabilities: { ...adapter.capabilities, quantityLedger: true },
    uow: { async run(owner, options, work) {
      let written;
      const result = await adapter.uow.run(owner, options, async tx => {
        const staged = new Map(committed);
        active.set(tx, staged);
        try {
          const result = await work(tx);
          if (!tx.readOnly) written = staged;
          return result;
        } finally {
          active.delete(tx);
        }
      });
      if (written) committed = written;
      return result;
    } },
    quantityLedger: {
      async put(tx, _scope, incoming) {
        const count = rows(tx).size;
        for (const row of incoming) rows(tx).set(ledgerRowKey(row), structuredClone(row));
        return { inserted: rows(tx).size - count };
      },
      async dropWhere(tx, _scope, selector) {
        const field = ledgerDropSelector(selector);
        const count = rows(tx).size;
        for (const [key, row] of rows(tx)) if (row[field] === selector.id) rows(tx).delete(key);
        return { dropped: count - rows(tx).size };
      },
      async listForMemory(tx, _scope, id) { return [...rows(tx).values()].filter(row => row.memoryId === id); },
      async list(tx, _scope, { fromMs, toMs }) {
        return [...rows(tx).values()].filter(({ date }) => fromMs <= date && date < toMs);
      },
      async terms(tx) { return [...new Set([...rows(tx).values()].flatMap(row => [row.measure, row.category, row.group]))]; },
    },
  };
}

const judgeEdges = (adapter, kind, current, lost) => read(adapter, tx => kind === "supersedes"
  ? adapter.supersession.incomingCount(tx, scope, current.id) : adapter.conflicts.degree(tx, scope, lost.id));

for (const [relation, endpoint] of [["contradicts", "candidate"], ["supersedes", "reviewed memory"]]) {
  test(`memory judge discards ${relation} when it forgets the ${endpoint}`, async () => {
    await judgeBoundary(storage(), relation, endpoint, false, judgeEdges);
    await judgeBoundary(storage(), relation, endpoint, true, judgeEdges);
  });
}

test("rationale discards a link when its premise is forgotten during the call", async () => {
  const adapter = () => createMemoryAdapter({ capabilities: { rawArchive: true, rationaleEdges: true, fingerprintKey: true, shingleSuppression: true } });
  await rationaleBoundary(adapter(), false);
  await rationaleBoundary(adapter(), true);
});

test("card classification leaves no placement or catalog entry after source forget", async () => {
  async function inspectStore(adapter, cardId, purged) {
    const [dump] = await adapter.harness.dump();
    const outcomes = dump.topics.flatMap(({ cardOutcomes }) => cardOutcomes).filter(({ id }) => id === cardId);
    assert.equal(outcomes.length, purged ? 0 : 1);
    const card = dump.documentCards.flatMap(({ cards }) => cards).find(([id]) => id === cardId)?.[1];
    assert.equal(Boolean(card?.card), !purged);
    assert.equal(Boolean(card?.embedding), !purged);
  }
  await cardBoundary(storage(), false, inspectStore);
  await cardBoundary(storage(), true, inspectStore);
});

for (const boundary of ["message during extraction", "session during extraction", "message during item embedding"]) {
  test(`capture discards artifacts when it forgets the ${boundary}`, async () => {
    function adapter() {
      return withLedger(createMemoryAdapter({
        capabilities: { rawArchive: true, documentCards: true, documentCardSearch: true, inspect: true, contextRead: true },
      }));
    }
    async function inspectStore(adapter, { expected, cards, lostCardId }) {
      const [dump] = await adapter.harness.dump();
      assert.deepEqual(dump.rows.flatMap(({ row }) => row.text ? [row.text] : []).sort(), [...expected].sort());
      assert.equal(dump.rows.filter(({ row }) => row.embedding).length, expected.length);
      const stored = dump.documentCards.flatMap(({ cards }) => cards);
      assert.equal(stored.filter(([, row]) => row.embedding).length, cards.length);
      if (lostCardId) assert.ok(!stored.some(([id, row]) => id === lostCardId && row.card));
    }
    await captureBoundary(adapter(), boundary, false, inspectStore);
    await captureBoundary(adapter(), boundary, true, inspectStore);
  });
}

const amendmentStorage = () => createMemoryAdapter({
  capabilities: { rawArchive: true, documentCards: true, contextRead: true },
});

async function storedAmendments(adapter, cardId) {
  const [dump] = await adapter.harness.dump();
  const entry = dump.documentCards.flatMap(({ cards }) => cards).find(([id]) => id === cardId)?.[1];
  return (entry?.amendments ?? []).flatMap(([, amendment]) => amendment ? [amendment.sentence] : []);
}

for (const phase of ["detection", "detection with two sources", "dispatch before detection", "verification with two sources"]) {
  test(`capture withholds an amendment when its source is forgotten during ${phase}`, async () => {
    await amendmentBoundary(amendmentStorage(), phase, false, storedAmendments);
    await amendmentBoundary(amendmentStorage(), phase, true, storedAmendments);
  });
}

for (const scenario of amendmentExcerptCases) {
  const { phase, excerpt } = scenario;
  test(`amendment excerpt withholding: ${phase}${excerpt ? `, ${excerpt} cut` : ""}`, async () => {
    await amendmentExcerptBoundary(amendmentStorage(), scenario, storedAmendments);
  });
}

test("amendment planning can screen cards after an unrelated keyed forget", async () => {
  const adapter = createMemoryAdapter({
    capabilities: { rawArchive: true, documentCards: true, contextRead: true, fingerprintKey: true, shingleSuppression: true },
  });
  await amendmentBoundary(adapter, "after unrelated forget", false, storedAmendments);
});

test("amendments-on gate: forgetting a second source removes its restated sentence", {
  todo: "amendments-on gate: amendment lineage records only the quoted message",
}, async () => {
  await amendmentBoundary(amendmentStorage(), "after write with two sources", true, storedAmendments);
});

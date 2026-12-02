import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  amendmentBoundary, amendmentExcerptBoundary, amendmentExcerptCases, captureBoundary, cardBoundary, judgeBoundary, scope,
} from "../../core/test/helpers/purge-output-boundary.mjs";

const imports = new Map([
  ["@cairn-ink/core", new URL("../../core/src/index.mjs", import.meta.url).href],
  ["@cairn-ink/core/routing", new URL("../../core/src/routing/index.mjs", import.meta.url).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(imports.get(specifier) ?? specifier, context);
  },
});
let createSqliteAdapter, openStorage, scratch, testAccess;
try {
  ({ createSqliteAdapter } = await import("../src/adapter.mjs"));
  ({ openStorage } = await import("../src/schema/open.mjs"));
  ({ scratch, testAccess } = await import("./storage-fixtures.mjs"));
} finally {
  resolver.deregister();
}

async function fixture(t, capabilities) {
  const { path, remove } = scratch();
  let opened;
  t.after(async () => {
    try { await opened?.close(); }
    finally { remove(); }
  });
  opened = await openStorage(path);
  const adapter = createSqliteAdapter(opened, { capabilities });
  return { adapter, port: opened.port };
}

for (const [relation, endpoint] of [["contradicts", "candidate"], ["supersedes", "reviewed memory"]]) {
  test(`SQLite judge stores no ${relation} edge when it forgets the ${endpoint}`, async t => {
    for (const purge of [false, true]) {
      const f = await fixture(t, { semanticRetrieval: true, supersession: true, conflictEdges: true });
      const edgeCount = () => testAccess(f, scope, {}, db => (
        relation === "supersedes" ? db.prepare("SELECT * FROM cairn_supersessions").all()
          : db.prepare("SELECT * FROM cairn_conflicts").all()
      ).length);
      await judgeBoundary(f.adapter, relation, endpoint, purge, edgeCount);
    }
  });
}

test("SQLite card classification stores no placement or topic after source forget", async t => {
  for (const purge of [false, true]) {
    const f = await fixture(t, { documentCards: true, placement: true });
    await cardBoundary(f.adapter, purge, (_adapter, cardId) => testAccess(f, scope, {}, db => {
      assert.equal(db.prepare("SELECT * FROM cairn_document_card_outcomes WHERE card_id = ?").all(cardId).length, purge ? 0 : 1);
      assert.equal(db.prepare("SELECT * FROM cairn_document_card_memberships WHERE card_id = ?").all(cardId).length, purge ? 0 : 1);
      assert.deepEqual(db.prepare("SELECT title FROM cairn_topics ORDER BY title").all().map(({ title }) => title),
        ["Outdoors", "Walking routes"]);
      assert.equal(db.prepare("SELECT * FROM cairn_document_card_vectors WHERE card_id = ?").all(cardId).length, purge ? 0 : 1);
      if (purge) {
        const card = db.prepare("SELECT title, body FROM cairn_document_cards WHERE id = ?").get(cardId);
        assert.ok(!card || (card.body === null && card.title === null));
      }
    }));
  }
});

for (const boundary of ["message during extraction", "session during extraction", "message during item embedding"]) {
  test(`SQLite capture stores no artifacts when it forgets the ${boundary}`, async t => {
    for (const purge of [false, true]) {
      const f = await fixture(t, { documentCards: true });
      await captureBoundary(f.adapter, boundary, purge, (_adapter, { expected, cards, lostCardId }) =>
        testAccess(f, scope, {}, db => {
          const retained = db.prepare("SELECT body FROM cairn_memories WHERE body IS NOT NULL").all().map(({ body }) => JSON.parse(body));
          assert.deepEqual(retained.map(({ text }) => text).sort(), [...expected].sort());
          assert.equal(retained.filter(({ embedding }) => embedding).length, expected.length);
          const vectors = db.prepare("SELECT card_id FROM cairn_document_card_vectors ORDER BY card_id").all();
          assert.deepEqual(vectors.map(({ card_id }) => card_id), cards.map(({ id }) => id).sort());
          if (lostCardId) {
            const card = db.prepare("SELECT title, body FROM cairn_document_cards WHERE id = ?").get(lostCardId);
            assert.ok(!card || (card.body === null && card.title === null));
          }
        }));
    }
  });
}

async function amendmentFixture(t) {
  const f = await fixture(t, { documentCards: true, contextRead: true });
  const stored = (_adapter, cardId) => testAccess(f, scope, {}, db =>
    db.prepare("SELECT sentence FROM cairn_document_card_amendments WHERE card_id = ? AND sentence IS NOT NULL")
      .all(cardId).map(({ sentence }) => sentence));
  return { adapter: f.adapter, stored };
}

for (const phase of ["detection", "verification", "detection with two sources", "dispatch before detection", "verification with two sources"]) {
  test(`SQLite stores no amendment when its source is forgotten during ${phase}`, async t => {
    for (const purge of [false, true]) {
      const { adapter, stored } = await amendmentFixture(t);
      await amendmentBoundary(adapter, phase, purge, stored);
    }
  });
}

for (const scenario of amendmentExcerptCases) {
  const { phase, excerpt } = scenario;
  test(`amendment excerpt withholding: ${phase}${excerpt ? `, ${excerpt} cut` : ""}`, async t => {
    const { adapter, stored } = await amendmentFixture(t);
    await amendmentExcerptBoundary(adapter, scenario, stored);
  });
}

test("amendments-on gate: forgetting a second source removes its restated sentence", {
  todo: "amendments-on gate: amendment lineage records only the quoted message",
}, async t => {
  const { adapter, stored } = await amendmentFixture(t);
  await amendmentBoundary(adapter, "after write with two sources", true, stored);
});

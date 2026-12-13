import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import test from "node:test";
import { DOCUMENT_CARD_ALIAS_CASES } from "@cairn-ink/conformance/document-card-alias";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const { title, run } of DOCUMENT_CARD_ALIAS_CASES) {
  test(title, async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true, placement: true } });
    try {
      const scope = { owner: "owner", namespace: null };
      const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
      const { documentCards, placement, contextRead, uow } = storage;
      const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
      const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
      const { readContext } = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
        contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
      const page = { limit: 10, cursor: null };
      const vector = Float32Array.of(1, 0, 0, 0);
      let prepared = false;
      async function extraReads(id, contentHash, visible, failures, reads) {
        if (!prepared) {
          const topic = await topicRegroupFixture({ ...storage, scope, regroup: regroupTopics }).topic("Records");
          const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
          await write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId: id, contentHash }] },
            { items: [{ cardId: id, parentIds: [topic.id] }] }));
          await write(tx => documentCards.putEmbedding(tx, scope, { scope, id, bodyRevision: 1 }, contentHash,
            { model: "fixture", vector, dimensions: vector.length }));
          prepared = true;
        }
        const { assembly } = await readContext(set, { query: "alder", types: ["card"], intent: "current" });
        reads.set("assembly", assembly);
        const backlog = await read(tx => documentCards.embeddingBacklog(tx, set,
          { model: "other", dimensions: vector.length, limit: 10 }));
        reads.set("backlog", backlog.cards);
        const topics = await read(tx => placement.list(tx, scope, page));
        const result = await read(tx => contextRead.cardVector(tx, set, vector, "fixture", 10, {}));
        for (const [key, count] of Object.entries({
          topic: topics.items[0]?.cardCount ?? 0, vector: result.rows.length,
          eligible: result.coverage.eligible, embedded: result.coverage.embedded,
          assembly: assembly.items.length, backlog: backlog.cards.length,
        })) {
          if (count !== Number(visible)) failures.push(key + "=" + count);
        }
      }
      await run(storage, scope.owner, (client, session) => storage.hashSessionKey(scope, client, session), extraReads);
    } finally {
      await storage.close();
    }
  });
}

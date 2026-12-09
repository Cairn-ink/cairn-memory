import assert from "node:assert/strict";
import test from "node:test";
import { fixture, sha256, testAccess } from "./storage-fixtures.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { inspectTopics } from "../src/topics.mjs";

for (const [name, ids, returned] of [
  ["inspect checks only the selected topic's sources as the catalog grows", ["topic-0"], [0]],
  ["inspect checks each returned topic once with duplicate and missing IDs",
    ["topic-1", "topic-0-missing", "topic-0", "topic-1"], [0, 1]],
]) {
  test(name, async t => {
    const store = await fixture();
    t.after(store.close);
    const scope = { owner: "fixture-owner", namespace: null };
    const keys = scopeKey(scope);
    let seeded = 0;
    for (const size of [10, 200]) {
      await testAccess(store, scope, { write: true }, db => {
        const topic = db.prepare("INSERT INTO cairn_topics VALUES (?, ?, ?, 'L1', ?, ?, 1, ?, '[]')");
        const source = db.prepare("INSERT INTO cairn_topic_sources VALUES (?, ?, ?, ?, 1)");
        const proof = db.prepare(`INSERT INTO cairn_topic_title_card_provenance
          (owner_id, namespace_key, topic_id, card_sources) VALUES (?, ?, ?, '[]')`);
        for (; seeded < size; seeded++) {
          const id = `topic-${seeded}`;
          topic.run(...keys, id, id, sha256(id), seeded + 1);
          source.run(...keys, id, `source-${seeded}-a`);
          source.run(...keys, id, `source-${seeded}-b`);
          proof.run(...keys, id);
        }
      });
      const checked = [];
      const finish = await testAccess(store, scope, {}, db => inspectTopics(db, scope, id => {
        checked.push(id);
        return { revision: 1, historical: false };
      }, ids));
      assert.deepEqual(await finish(), returned.map(index => ({
        id: `topic-${index}`, mocRevision: 1, title: `topic-${index}`,
      })));
      assert.deepEqual(checked.sort(), returned.flatMap(index => [`source-${index}-a`, `source-${index}-b`]),
        `Title source checks with ${size} topics`);
    }
  });
}

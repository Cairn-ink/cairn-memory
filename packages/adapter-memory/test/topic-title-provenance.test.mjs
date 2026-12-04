import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { capabilities } from "@cairn-ink/core";
import { verifyCardTitleReaders, verifyRegroupCardEvidence, verifyStaleRegroupAlias } from "../../conformance/src/topic-title-provenance-cases.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
import { createFactMatcher } from "../src/fact-match.mjs";
import { createMemoryStore } from "../src/memory-store.mjs";
import * as topics from "../src/topics.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

const scope = { owner: "owner", namespace: null };
const hash = value => createHash("sha256").update(value).digest("hex");
const flags = { placement: true, documentCards: true, rawArchive: true, rawSpans: true };
function fixture() {
  const hashSessionKey = (client, sessionId) => hash(JSON.stringify([client, sessionId]));
  const adapter = createMemoryAdapter({ capabilities: flags, hashSessionKey });
  return { ...adapter, scope,
    hashSession: (_scope, client, sessionId) => hashSessionKey(client, sessionId),
    hardDelete: cardId => adapter.uow.run(scope.owner, {}, tx =>
      adapter.documentCards.purgeById(tx, scope, cardId, "forget")),
  };
}

for (const kind of ["withdrawal", "span", "tombstone", "alias", "coalesced", "stale-offer", "changed-hash", "hard-delete"]) {
  test("card title readers: " + kind, () => verifyCardTitleReaders(fixture(), kind));
}

for (const kind of ["join", "full", "rename", "alias"]) {
  test("regroup title provenance: " + kind, () => verifyRegroupCardEvidence(fixture(), kind));
}

test("legacy titles are certified at initialization; missing and malformed new proofs mask", async () => {
  const { uow, port } = createUnitOfWork({}, Date.now, true);
  const caps = capabilities(flags);
  const match = createFactMatcher(false);
  const id = () => crypto.randomUUID();
  const { memories } = createMemoryStore(port, caps, id, match);
  const placement = topics.createTopicStore(port, caps, id, Date.now, match, {}, async () => false);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const catalog = () => uow.run(scope.owner, { readOnly: true },
    tx => placement.catalog(tx, scope, { limit: 10, cursor: null }));
  const edit = fn => write(tx => port.write(tx, scope, "conditional", () => (state, dirty) => {
    fn(state().topics);
    dirty();
  }));
  async function create(title) {
    const { id: memoryId, revision } = await write(tx => memories.insert(tx, scope, {
      text: title, textHash: "sha256:" + hash(title), kind: "fact", origin: "explicit", confidence: 1, embedding: null,
      source: { kind: "mcp", client: null, sessionId: null },
    }, [], 1));
    const { indexRevision } = await catalog();
    const { createdTopics: [topic] } = await write(tx => placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId, revision }],
    }, { items: [{ memoryId, parentIds: [], newL1: { title, parentL2Ids: [] } }] }));
    return topic;
  }
  const legacy = await create("Legacy title");
  await edit(state => {
    delete state.get(null).topics.get(legacy.id).cardSources;
    topics.certifyLegacyTopicTitles?.(state);
  });
  const missing = await create("Missing proof");
  const invalid = await create("Malformed proof");
  await edit(state => {
    delete state.get(null).topics.get(missing.id).cardSources;
    state.get(null).topics.get(invalid.id).cardSources = [{ cardId: "missing-hash" }];
  });
  const titles = new Map((await catalog()).items.map(({ id, title }) => [id, title]));
  assert.equal(titles.get(legacy.id), legacy.title);
  assert.equal(titles.get(missing.id), null);
  assert.equal(titles.get(invalid.id), null);
});

test("stale regroup cannot restore a purged card island alias", () => verifyStaleRegroupAlias(fixture()));

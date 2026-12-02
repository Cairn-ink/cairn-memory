import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreError } from '../src/errors.mjs';
import { MODEL_INPUT_TOKENS } from '../src/capture/request-size.mjs';
import { buildDocumentCard } from '../src/routing/index.mjs';
import { placePending, placePendingCards, placePendingCardsBatch } from '../src/topics/index.mjs';

const scope = { owner: 'owner', namespace: 'notes' };
const memory = { id: 'memory', revision: 1, kind: 'fact', text: 'Notes on a footbridge.' };
const source = { id: memory.id, revision: memory.revision };
const liveSource = new Map([[source.id, { status: 'visible', revision: source.revision, correctedRevisions: [] }]]);
const card = {
  id: 'card', scope, origin: 'import', title: 'Footbridges', body: 'A survey of footbridges.',
  contentHash: 'hash', sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
};
const gate = { async assertOpen() {} };
const topic = (id) => ({ id, level: 'L1', title: 'Topic ' + id });

function fixture({ topics, cards = [card], states = new Map(), memberships = new Map(), checkReceipt = false }) {
  const pages = [];
  const reads = [];
  const writes = [];
  const receipts = [];
  const verify = (tx, actualScope, readOnly) => {
    assert.equal(tx.owner, actualScope.owner);
    assert.deepEqual(actualScope, scope);
    assert.equal(tx.readOnly, readOnly);
  };
  const options = {
    scope, gate,
    uow: { async run(owner, { readOnly = false }, fn) { return fn({ owner, readOnly }); } },
    memories: {
      async get() { return memory; },
      async readRevision() { return { revision: memory.revision }; },
    },
    documentCards: {
      async get(_tx, _scope, id) { return cards.find((entry) => entry.id === id); },
      async visibilityInputs(_tx, _scope, refs) {
        return refs.map(({ id }) => {
          const record = cards.find((entry) => entry.id === id);
          return { card: { ...record, canonicalSessionKey: record.sourceMessage?.sessionId }, sourceWithheld: false,
            memoryStates: states, textFacts: [] };
        });
      },
    },
    fence: { async assertVisible(_tx, _scope, refs) { return refs; } },
    placement: {
      async pending() { return [{ memoryId: memory.id, revision: memory.revision }]; },
      async pendingCards() { return cards.map(({ id: cardId, contentHash }) => ({ cardId, contentHash })); },
      async catalog(tx, actualScope, { cursor, limit }) {
        verify(tx, actualScope, checkReceipt ? tx.readOnly : true);
        pages.push({ cursor, limit });
        const offset = Number(cursor);
        const items = topics.slice(offset, offset + limit);
        const end = offset + items.length;
        return { items, nextCursor: end === topics.length ? null : String(end), exhausted: end === topics.length, indexRevision: 7 };
      },
      async forMemory(tx, actualScope, id) {
        verify(tx, actualScope, true);
        reads.push(id);
        return memberships.get(actualScope.owner)?.get(id) ?? [];
      },
      async applyPlacement(tx, actualScope, _basedOn, proposal) {
        verify(tx, actualScope, false);
        writes.push(proposal);
        return { placed: [], createdTopics: [] };
      },
      async applyCardPlacement(tx, actualScope, _basedOn, proposal) {
        verify(tx, actualScope, false);
        writes.push(proposal);
        return { placed: proposal.items.map(({ cardId, parentIds }) => ({ cardId, topicIds: parentIds })), createdTopics: [] };
      },
      async markFailed() {},
      async markCardsFailed(_tx, _scope, ids, code) { receipts.push({ ids, code }); },
    },
  };
  return { options, pages, reads, writes, receipts };
}

const scripted = (call, countTokens = () => 1) => ({ model: 'scripted', contextWindow: 8192, countTokens, call });
const proposal = (memoryId, parentIds, newL1) => ({ items: [{ memoryId, parentIds, ...(newL1 && { newL1 }) }] });

for (const [kind, run, expectedId] of [['memory', placePending, memory.id], ['card', placePendingCards, card.id]]) {
  for (const trimmed of [false, true]) {
    test(`${kind} placement reads past 200 and ${trimmed ? 'rejects creation after trimming' : 'opens a topic on a complete map'}`, async () => {
      const topics = Array.from({ length: 205 }, (_, index) => topic(String(index)));
      const { options, pages, writes } = fixture({ topics, cards: [{ ...card, sourceMemories: [source] }], states: liveSource });
      const newL1 = { title: 'Footbridges', parentL2Ids: [], newL2Title: 'Infrastructure' };
      let request;
      const model = scripted(async (_stage, seen) => {
        request = seen;
        return proposal(seen.input.memories[0].id, [], newL1);
      }, (text) => trimmed && (text.match(/"type":"moc"/g)?.length ?? 0) > 203 ? MODEL_INPUT_TOKENS + 1 : 1);
      const result = await run({ ...options, model, catalogLimit: 200 });
      assert.deepEqual(pages.slice(0, 2), [{ cursor: null, limit: 200 }, { cursor: '200', limit: 200 }]);
      const { input } = request;
      assert.deepEqual(input.map.map(({ moc }) => moc.title), topics.slice(0, trimmed ? 203 : 205).map(({ title }) => title));
      assert.equal(input.mapExhausted, !trimmed);
      if (trimmed) {
        assert.equal(result.status, 'failed');
        assert.equal(result.error.code, 'invalid_model_output');
        assert.deepEqual(writes, []);
      } else {
        assert.equal(result.status, 'applied');
        const idKey = kind === 'memory' ? 'memoryId' : 'cardId';
        assert.deepEqual(writes, [{ items: [{ [idKey]: expectedId, parentIds: [], newL1 }] }]);
      }
    });
  }
}

test('a source-less card disables creation for the entire batch while allowing reuse', async () => {
  const { options, writes } = fixture({
    topics: [topic('existing')], cards: [{ ...card, sourceMemories: [source] }, { ...card, id: 'source-less' }],
    states: liveSource,
  });
  const newL1 = { title: 'Unavailable', parentL2Ids: [] };
  const model = scripted(async (_stage, { input }) => {
    assert.equal(input.mapExhausted, false);
    return { items: input.memories.map(({ id }) => ({ memoryId: id, parentIds: [input.map[0].moc.id], newL1 })) };
  });
  const expected = { items: ['card', 'source-less'].map(cardId => ({ cardId, parentIds: ['existing'] })) };
  assert.equal((await placePendingCards({ ...options, model })).status, 'applied');
  assert.deepEqual(writes, [expected]);

  const batch = await placePendingCardsBatch({
    ...options, async classify({ cards }, catalog) {
      assert.equal(catalog.mapExhausted, false);
      return { items: cards.map(({ cardId }) => ({ cardId, parentIds: ['existing'], newL1 })) };
    },
  });
  assert.equal(batch.status, 'applied');
  assert.deepEqual(writes, [expected, expected]);
});

for (const selected of ['chosen', null]) {
  test(`card hints allow ${selected ? 'a non-hint choice' : 'an unfiled choice'}`, async () => {
    const related = { id: 'related', revision: 1 };
    const { options } = fixture({
      topics: [topic('suggested'), topic('chosen')], cards: [{ ...card, sourceMemories: [related] }],
      states: new Map([[related.id, { status: 'visible', revision: related.revision, correctedRevisions: [] }]]),
      memberships: new Map([[scope.owner, new Map([[related.id, ['suggested']]])]]),
    });
    let input;
    const model = scripted(async (_stage, request) => {
      input = request.input;
      return proposal(input.memories[0].id, selected ? [input.map[1].moc.id] : []);
    });
    const result = await placePendingCards({ ...options, model });
    assert.deepEqual(input.memories[0].topicHints, [input.map[0].moc.id]);
    assert.deepEqual(result.placed, [{ cardId: card.id, topicIds: selected ? [selected] : [] }]);
  });
}

test('card hints rank current in-scope sources and omit out-of-map and packed-away topics', async () => {
  const sources = ['primary', 'secondary', 'stale', 'foreign', 'forgotten'].map((id) => ({ id, revision: 1 }));
  const [primary, secondary, stale, foreign, forgotten] = sources;
  const states = new Map(sources.map(({ id }) => [id, { status: 'visible', revision: id === stale.id ? 2 : 1, correctedRevisions: [] }]));
  states.set(forgotten.id, { status: 'forgotten' });
  const { card: routed } = await buildDocumentCard({ id: 'notes', role: 'user', content: card.title + '\n\n' + card.body },
    { scope, client: 'fixture', canonicalSessionKey: 'conversation' });
  assert.ok(routed);
  const { options, reads, receipts } = fixture({
    topics: ['b', 'a', 'c', 'd', '0-old', '0-forgot', '0-other', 'trimmed'].map(topic),
    cards: [{ ...card, origin: 'router', id: routed.id, sourceMemories: [primary, secondary, stale, foreign],
      sourceMessage: { client: 'fixture', sessionId: 'conversation', messageId: 'notes' } },
      { ...card, id: 'excluded', sourceMemories: [forgotten] }],
    states,
    memberships: new Map([
      [scope.owner, new Map([[primary.id, ['d', 'c', 'b', 'a', '0-out-of-map', 'trimmed']],
        [secondary.id, ['d', '0-out-of-map', 'trimmed']], [stale.id, ['0-old']], [forgotten.id, ['0-forgot']]])],
      ['other', new Map([[foreign.id, ['0-other']]])],
    ]),
  });
  let input;
  const model = scripted(async (_stage, request) => {
    input = request.input;
    return proposal(input.memories[0].id, []);
  }, (text) => text.includes('Topic trimmed') ? MODEL_INPUT_TOKENS + 1 : 1);
  assert.equal((await placePendingCards({ ...options, model })).status, 'applied');
  assert.deepEqual(reads.sort(), [foreign.id, primary.id, secondary.id]);
  assert.deepEqual(receipts, [{ ids: ['excluded'], code: 'source_excluded' }]);
  assert.equal(input.memories.length, 1);
  const ids = new Map(input.map.map(({ moc: { id, title } }) => [title, id]));
  assert.deepEqual(input.memories[0].topicHints, [ids.get('Topic d'), ids.get('Topic a'), ids.get('Topic b')]);
});

test('memory placement omits the topicHints field', async () => {
  const { options } = fixture({ topics: [topic('suggested')] });
  const model = scripted(async (_stage, { input }) => {
    assert.equal(Object.hasOwn(input.memories[0], 'topicHints'), false);
    return proposal(input.memories[0].id, []);
  });
  assert.equal((await placePending({ ...options, model })).status, 'applied');
});

test('an unchanged apply conflict records a terminal batch receipt and reaches the sixth card', async () => {
  const cards = Array.from({ length: 6 }, (_, index) => ({
    ...card, id: 'card-' + index, contentHash: 'hash-' + index,
  }));
  const { options, receipts } = fixture({ topics: [], cards, checkReceipt: true });
  const batches = [];
  options.placement.pendingCards = async (_tx, _scope, { limit, cardIds }) => {
    const terminal = new Set(receipts.flatMap(({ ids }) => ids));
    return cards.filter(({ id }) => !terminal.has(id) && (!cardIds || cardIds.includes(id)))
      .slice(0, limit).map(({ id: cardId, contentHash }) => ({ cardId, contentHash }));
  };
  options.placement.applyCardPlacement = async (_tx, _scope, _basedOn, { items }) => {
    if (items.some(({ cardId }) => cardId !== cards[5].id)) throw new CoreError('revision_conflict');
    return { placed: [{ cardId: cards[5].id, topicIds: [] }], createdTopics: [] };
  };
  const run = () => placePendingCardsBatch({ ...options, async classify({ cards }) {
    batches.push(cards.map(({ cardId }) => cardId));
    return { items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) };
  } });
  assert.deepEqual(await run(), { status: 'failed', error: { code: 'revision_conflict', retryable: false } });
  const next = await run();
  assert.deepEqual(batches, [cards.slice(0, 5).map(({ id }) => id), [cards[5].id]]);
  assert.deepEqual(receipts, [{ ids: batches[0], code: 'revision_conflict' }]);
  assert.deepEqual(next, { status: 'applied', placed: [{ cardId: cards[5].id, topicIds: [] }], createdTopics: [] });
});

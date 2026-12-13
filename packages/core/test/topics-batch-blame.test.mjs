import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoreError, placePending, placePendingBatch, placePendingCards, placePendingCardsBatch } from '../src/index.mjs';

const scope = { owner: 'owner', namespace: null };
const source = { id: 'source', revision: 1 };
const card = { id: 'card', scope, origin: 'import', title: 'Title', body: 'Body', contentHash: 'hash',
  sourceMessage: null, sourceMemories: [source], sentences: [], stale: [] };
const cardGuard = { cardId: card.id, contentHash: card.contentHash, offerState: 1 };
const memoryGuard = { memoryId: source.id, revision: source.revision, offerState: 2 };
const memoryStates = new Map([[source.id, { status: 'visible', revision: source.revision, correctedRevisions: [] }]]);
const classify = () => assert.fail('A pre-model failure must prevent dispatch');

function fault(code = 'internal_error') {
  return () => { throw new CoreError(code); };
}

function failed(code, phase = 'snapshot', details = {}) {
  return { status: 'failed', phase, error: { code, retryable: new CoreError(code).retryable }, ...details };
}

function fixture() {
  const runs = [];
  const receipts = [];
  const writeReceipt = (tx, actualScope, ids, code, guards, options) => {
    assert.equal(tx.readOnly, false);
    assert.deepEqual(actualScope, scope);
    receipts.push({ ids, code, guards, options });
  };
  const options = {
    scope, classify,
    uow: {
      async run(owner, { readOnly = false }, body) {
        assert.equal(owner, scope.owner);
        runs.push(readOnly ? 'read' : 'write');
        return body({ readOnly });
      },
    },
    placement: {
      async pendingCards() { return [cardGuard]; },
      async pending() { return [memoryGuard]; },
      async catalog() { return { items: [], exhausted: true, indexRevision: 0 }; },
      async forMemory() { return []; },
      async markCardsFailed(...args) { writeReceipt(...args); },
      async markFailed(...args) { writeReceipt(...args); },
    },
    documentCards: {
      async get() { return card; },
      async visibilityInputs() { return [{ card, memoryStates, textFacts: [] }]; },
    },
    fence: { async assertVisible(_tx, _scope, refs) { return refs; } },
    memories: {
      get: fault(),
      readRevision: () => assert.fail('A guarded receipt must not read revisions'),
    },
  };
  return { options, runs, receipts };
}

const cardSteps = {
  'documentCards.get': options => { options.documentCards.get = fault(); },
  'fence.assertVisible': options => { options.fence.assertVisible = fault(); },
  'documentCards.visibilityInputs': options => { options.documentCards.visibilityInputs = fault(); },
  documentCardVisible(options) {
    // The visibility check reads origin once inside its own guard; the masked step's
    // second read escapes, so the error reaches core as a failure at the items step.
    let originReads = 0;
    options.documentCards.visibilityInputs = async () => [{
      card: { ...card, get origin() { if (++originReads === 1) return card.origin; throw new CoreError('internal_error'); } },
      memoryStates, textFacts: [],
    }];
  },
  'placement.forMemory': options => { options.placement.forMemory = fault(); },
  sourceEvidence(options) {
    const titleSources = [source];
    titleSources[Symbol.iterator] = fault();
    options.placement.pendingCards = async () => [{ ...cardGuard, titleSources }];
  },
};

for (const [step, inject] of Object.entries(cardSteps)) {
  test(step + ' failure attributes a card and writes one guarded receipt', async () => {
    const { options, runs, receipts } = fixture();
    inject(options);
    assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'snapshot', { receipt: true }));
    assert.deepEqual(runs, ['read', 'write']);
    assert.deepEqual(receipts, [{ ids: [card.id], code: 'internal_error', guards: [cardGuard], options: { guardsOnly: true } }]);
  });
}

test('memories.get failure writes one receipt at the picked revision and offer state', async () => {
  const { options, runs, receipts } = fixture();
  assert.deepEqual(await placePendingBatch(options), failed('internal_error', 'snapshot', { receipt: true }));
  assert.deepEqual(runs, ['read', 'write']);
  assert.deepEqual(receipts, [{
    ids: [source.id], code: 'internal_error', guards: [memoryGuard], options: { guardsOnly: true },
  }]);
});

for (const count of [1, 2]) {
  test(`failure opening the hidden-card write has no item blame with ${count} picked`, async () => {
    const { options, runs, receipts } = fixture();
    const secondCard = { ...card, id: 'second', contentHash: 'second-hash' };
    const secondGuard = { cardId: secondCard.id, contentHash: secondCard.contentHash };
    options.placement.pendingCards = async () => count === 1 ? [cardGuard] : [cardGuard, secondGuard];
    options.documentCards.get = async (_tx, _scope, id) => id === card.id ? card : secondCard;
    options.fence.assertVisible = async () => [];
    const original = options.uow.run;
    let failedOpen = false;
    options.uow.run = async (owner, settings, body) => {
      if (!settings.readOnly && !failedOpen) {
        failedOpen = true;
        runs.push('write');
        throw new CoreError('internal_error');
      }
      return original(owner, settings, body);
    };
    assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'pre_model', { blame: 'none' }));
    assert.deepEqual(runs, ['read', 'write']);
    assert.deepEqual(receipts, []);
  });
}

test('failure closing the hidden-card write has no item blame', async () => {
  const { options, runs, receipts } = fixture();
  options.fence.assertVisible = async () => [];
  const original = options.uow.run;
  options.uow.run = async (owner, settings, body) => {
    const result = await original(owner, settings, body);
    if (!settings.readOnly && receipts.length === 1) throw new CoreError('internal_error');
    return result;
  };
  assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'pre_model', { blame: 'none' }));
  assert.deepEqual(runs, ['read', 'write']);
  assert.deepEqual(receipts, [{ ids: [card.id], code: 'source_excluded', guards: [cardGuard], options: undefined }]);
});

test('hidden-card markFailed failure writes a guarded receipt in a new transaction', async () => {
  const { options, runs, receipts } = fixture();
  options.fence.assertVisible = async () => [];
  const original = options.placement.markCardsFailed;
  options.placement.markCardsFailed = async (tx, scope, ids, code, guards, mode) => {
    if (code === 'source_excluded') {
      assert.equal(mode, undefined);
      throw new CoreError('invalid_input');
    }
    return original(tx, scope, ids, code, guards, mode);
  };
  assert.deepEqual(await placePendingCardsBatch(options), failed('invalid_input', 'pre_model', { receipt: true }));
  assert.deepEqual(runs, ['read', 'write', 'write']);
  assert.deepEqual(receipts, [{ ids: [card.id], code: 'invalid_input', guards: [cardGuard], options: { guardsOnly: true } }]);
});

test('hidden-card failure has no blame when the other picked card is missing', async () => {
  const { options, runs, receipts } = fixture();
  const missing = { cardId: 'absent', contentHash: 'older-hash' };
  options.placement.pendingCards = async () => [missing, cardGuard];
  options.documentCards.get = async (_tx, _scope, id) => id === card.id ? card : null;
  options.fence.assertVisible = async () => [];
  options.placement.markCardsFailed = fault();
  assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'pre_model', { blame: 'none' }));
  assert.deepEqual(runs, ['read', 'write']);
  assert.deepEqual(receipts, []);
});

for (const probe of [true, false, 'throws', 'absent']) {
  test(`card read failure before visibility with hasMaskedCardFacts ${probe}`, async () => {
    const { options, runs, receipts } = fixture();
    const picked = [{ cardId: 'second', contentHash: 'second-hash' }, cardGuard];
    options.placement.pendingCards = async () => picked;
    let failedTx;
    options.documentCards.get = tx => {
      failedTx = tx;
      throw new CoreError('internal_error');
    };
    const checks = [];
    if (probe !== 'absent') {
      options.documentCards.hasMaskedCardFacts = async (tx, target, refs) => {
        checks.push({ fresh: tx !== failedTx, readOnly: tx.readOnly, target, refs });
        if (probe === 'throws') throw new Error('Mask evidence unavailable');
        return probe;
      };
    }
    const blame = probe === false || probe === 'absent' ? { blame: 'batch', cards: picked } : { blame: 'none' };
    assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'snapshot', blame));
    assert.deepEqual(runs, ['read', 'read']);
    assert.deepEqual(checks, probe === 'absent' ? [] : [{ fresh: true, readOnly: true, target: scope,
      refs: picked.map(({ cardId: id }) => ({ type: 'card', id, namespace: scope.namespace })) }]);
    assert.deepEqual(receipts, []);
  });
}

function maskedPick(others) {
  const f = fixture();
  const { placement, documentCards, fence } = f.options;
  const picked = [...others, { cardId: 'masked', contentHash: 'masked-hash', offerState: 2 }];
  const records = new Map(picked.map(({ cardId: id, contentHash }) => [id, { ...card, id, contentHash }]));
  placement.pendingCards = async () => picked;
  documentCards.get = async (_tx, _scope, id) => records.get(id);
  fence.assertVisible = async (_tx, _scope, refs) => refs.filter(({ id }) => id !== 'fenced');
  documentCards.visibilityInputs = async (_tx, _scope, refs) => refs.map(({ id }) => ({
    card: records.get(id), memoryStates, textFacts: [], ...(id === 'masked' && { sourceDisposition: 'masked-only' }),
  }));
  return f;
}

test('a failure midway through visibility still checks the entire pick for masks', async () => {
  const { options, runs, receipts } = maskedPick([cardGuard]);
  options.documentCards.visibilityInputs = async () => [
    { card, memoryStates, textFacts: [] },
    { get card() { throw new CoreError('invalid_input'); } },
  ];
  const probes = [];
  options.documentCards.hasMaskedCardFacts = async (_tx, _scope, refs) => {
    probes.push(refs.map(ref => ref.id));
    return true;
  };
  assert.deepEqual(await placePendingCardsBatch(options), failed('invalid_input', 'snapshot', { blame: 'none' }));
  assert.deepEqual(probes, [[card.id, 'masked']]);
  assert.deepEqual(runs, ['read', 'read']);
  assert.deepEqual(receipts, []);
});

test('forMemory failure blames only the visible pick alongside a masked card', async () => {
  const { options, runs, receipts } = maskedPick([cardGuard]);
  options.placement.forMemory = fault();
  assert.deepEqual(await placePendingCardsBatch(options), failed('internal_error', 'snapshot',
    { blame: 'batch', cards: [cardGuard] }));
  assert.deepEqual(runs, ['read']);
  assert.deepEqual(receipts, []);
});

for (const visible of [[cardGuard], []]) {
  test(`hidden-card write failure alongside a masked card with ${visible.length} visible`, async () => {
    const fenced = { cardId: 'fenced', contentHash: 'fenced-hash' };
    const { options, runs, receipts } = maskedPick([fenced, ...visible]);
    options.placement.markCardsFailed = (_tx, _scope, ids, code, guards) => {
      assert.deepEqual([ids, code, guards], [['fenced'], 'source_excluded', [fenced]]);
      throw new CoreError('invalid_input');
    };
    const blame = visible.length ? { blame: 'batch', cards: visible } : { blame: 'none' };
    assert.deepEqual(await placePendingCardsBatch(options), failed('invalid_input', 'pre_model', blame));
    assert.deepEqual(runs, ['read', 'write']);
    assert.deepEqual(receipts, []);
  });
}

for (const { kind, run, withModel, setReadFault } of [
  { kind: 'card', run: placePendingCardsBatch, withModel: placePendingCards,
    setReadFault(options, read) { options.documentCards.get = read; } },
  { kind: 'memory', run: placePendingBatch, withModel: placePending,
    setReadFault(options, read) { options.memories.get = read; } },
]) {
  test(kind + ' validation still throws before a snapshot fault can return', async () => {
    const { options, runs } = fixture();
    setReadFault(options, fault());
    await assert.rejects(run({ ...options, catalogLimit: 0 }), { code: 'invalid_input' });
    await assert.rejects(withModel(options), { code: 'invalid_input' });
    assert.deepEqual(runs, []);
    assert.deepEqual(await run(options), failed('internal_error', 'snapshot', { receipt: true }));
  });

  test(kind + ' non-CoreError still rethrows while CoreError returns a failure', async () => {
    const { options, runs } = fixture();
    const error = new TypeError('Unexpected fault');
    setReadFault(options, () => { throw error; });
    await assert.rejects(run(options), thrown => thrown === error);
    assert.deepEqual(runs, ['read']);
    setReadFault(options, fault());
    assert.deepEqual(await run(options), failed('internal_error', 'snapshot', { receipt: true }));
  });

  for (const code of ['capture_paused', 'revision_conflict', 'commit_outcome_unknown', 'source_excluded']) {
    test(kind + ' snapshot returns ' + code + ' without a receipt', async () => {
      const { options, runs } = fixture();
      setReadFault(options, fault(code));
      assert.deepEqual(await run(options), failed(code, 'snapshot', code === 'source_excluded' ? { blame: 'none' } : {}));
      assert.deepEqual(runs, ['read']);
    });
  }

  test(kind + ' error closing the read transaction has no item blame', async () => {
    const { options, runs } = fixture();
    setReadFault(options, kind === 'card' ? async () => card : async () =>
      ({ id: source.id, revision: source.revision, kind: 'fact', text: 'Memory' }));
    const original = options.uow.run;
    options.uow.run = async (...args) => {
      await original(...args);
      throw new CoreError('internal_error');
    };
    assert.deepEqual(await run(options), failed('internal_error', 'snapshot', { blame: 'none' }));
    assert.deepEqual(runs, ['read']);
  });
}

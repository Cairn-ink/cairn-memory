import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { CoreError } from '../../packages/core/src/errors.mjs';
import { fetchForAssembly } from '../../packages/core/src/service/context-read-assembly-evidence.mjs';
import { findCandidatesMethod } from '../../packages/core/src/service/context-read-find.mjs';
import { readContextMethod } from '../../packages/core/src/service/context-read.mjs';
import { createMemoryService } from '../../packages/core/src/service/index.mjs';
import { inspectRecallEvidence } from '../../packages/core/src/service/inspect.mjs';
import { createCardVectorSweep } from './card-vector-sweep.mjs';
import tokenizer from './vendor/tiktoken/tiktoken.cjs';
import { createLocalProvider, localClock } from './local-provider.mjs';
import { documentCardsReady } from './provider-config.mjs';
import { compactBlockParts, formatBlock } from './wire-tools.mjs';

export function createRegroupLocalProvider(options) {
  const ports = createLocalProvider(options);
  const { model } = ports;
  return { ...ports, model: { ...model, call(stage, input, callOptions) {
    const { startSend } = callOptions ?? {};
    if (stage !== 'regroup' || !startSend) return model.call(stage, input, callOptions);

    const { request } = options;
    // The provider authorizes each request before invoking its transport. Scope
    // this wrapper to the call so concurrent regroup send fences cannot mix.
    const guarded = createLocalProvider({ ...options, request: (url, init) => startSend(() => {
      init.signal.throwIfAborted();
      return request(url, init);
    }) });
    return guarded.model.call(stage, input, callOptions);
  } } };
}

export async function openStorage(database, localAuthority,
  { model = null, embedder = null, provider, captureMessageMaxUnits, lexicalWarmup, contextReadLinkedCards, contextReadOrder = 'rank',
    contextReadDocumentCards: documentCardBody = 'excerpt' } = {}) {
  if (provider && !documentCardsReady) throw new Error('cutover_model_configured');
  const storageClock = provider?.clock ?? (lexicalWarmup && localClock);
  // Every reader this host builds carries the same linked-card pick and compact order.
  const sessionLinkedCards = contextReadLinkedCards === 'session';
  const storage = await openSqliteAdapter(database, {
    capabilities: { contextRead: true, contextRawRead: true, documentCards: documentCardsReady,
      semanticRetrieval: provider !== undefined }, legacyInspectPlacements: true,
    ...(storageClock && { monotonicMs: () => storageClock.monotonicMs() }),
    ...(localAuthority && { localAuthority }),
  });
  let encoding;
  try {
    encoding = tokenizer.get_encoding('o200k_base');
    const countTokens = text => encoding.encode(text, [], []).length;
    const contextReadCounter = { count: countTokens, compactBlockParts, repeatable: true };
    const ports = provider ? createRegroupLocalProvider({ ...provider, countTokens }) : {
      model, embedder: model ? embedder : null, clock: localClock, tokens: { countTokens },
      gate: { assertOpen() {} },
    };
    const config = {
      ...(ports.model ? { rawCapture: { onModelFailure: true } }
        : localAuthority && storage.capabilities.fingerprintKey !== true ? { rawCapture: { enabled: true } } : {}),
      explicitWindowFence: { enabled: true },
      // Local Cards never send conversation text to a model. Turning amendments
      // on is a new data flow that needs its own notice and consent.
      ...(documentCardsReady && localAuthority && { documentCards: { enabled: true, amendments: false } }),
    };
    const { vector: _vector, ...lexicalStorage } = storage;
    const service = createMemoryService({
      // Use the baseline lexical service for every installed tool except the v2 pair.
      storage: provider ? { ...lexicalStorage, capabilities: { ...storage.capabilities, semanticRetrieval: false } } : storage,
      ...ports, config, captureMessageMaxUnits,
      ...(config.documentCards && { documentCardSessionKey: ({ client, sessionId }) =>
        storage.hashSessionKey(localAuthority.scope, client, sessionId) }),
      contextReadCounter, contextReadFormat: formatBlock, contextReadOrder, documentCardBody,
      ...(sessionLinkedCards && { contextReadLinkedCards }),
    });
    const withSource = provider?.withEmbeddingSource ?? ((_source, work) => work());
    if (provider?.withEmbeddingSource) {
      for (const [method, source] of [['save', 'save'], ['correct', 'correct'], ['importMemories', 'import']]) {
        const call = service[method];
        service[method] = (...args) => withSource(source, () => call(...args));
      }
    }
    let recall;
    if (provider) {
      const { clock, gate, embedQuery } = ports;
      const { findForAssembly, startAssemblyEmbedding } = findCandidatesMethod({ storage, clock, gate, embedQuery });
      const fetch = fetchForAssembly(storage);
      recall = {
        readContext: (readSet, input) => withSource('recall', async () => {
          let embedding, deadlineAtMs;
          const read = readContextMethod({ storage, clock, find: findForAssembly, fetch,
            counter: contextReadCounter, format: formatBlock, includeCompactItemRank: true, sessionLinkedCards, rankCardsFirst: true,
            compactOrder: contextReadOrder, documentCardBody,
            startEmbedding(set, candidate, options) {
              if (deadlineAtMs === undefined) {
                deadlineAtMs = options.deadlineAtMs;
                embedding = startAssemblyEmbedding(set, candidate, options);
              }
              return embedding;
            },
          });
          for (let attempt = 0; attempt < 2; attempt++) {
            try { return await read(readSet, input, { deadlineAtMs }); }
            catch (error) {
              if (error.code !== 'snapshot_stale') throw error;
              if (deadlineAtMs === undefined || clock.monotonicMs() >= deadlineAtMs) break;
            }
          }
          throw new CoreError('evidence_unavailable');
        }),
        inspect: inspectRecallEvidence.bind(null, storage),
      };
    }
    let sweep;
    const warmNow = () => ports.clock.monotonicMs();
    const sweepStorage = {
      uow: storage.uow, contextRead: storage.contextRead, warmNow, authorizeLexical: lexicalWarmup?.authorize,
      cardWarmup: lexicalWarmup?.cardWarmup,
    };
    const hasMemories = scope => async tx =>
      (await storage.memories.exportPage(tx, scope, { cursor: null, limit: 1 })).items.length > 0;
    if (ports.embedV2) {
      const { owner, authorizeV2, sweep: cardSweep } = provider;
      const supportsCardVectors = cardSweep && storage.contextRead?.cardVectorsStoredForTarget && storage.contextRead.cardVector &&
        storage.documentCards?.embeddingBacklog && storage.documentCards.putEmbedding;
      const { clock, gate, embedder: { model, dimensions } } = ports;
      const target = { model, dimensions };
      const checkPause = async ({ signal, deadlineAtMs }) => storage.uow.run(owner,
        { readOnly: true, pauseLock: true }, async tx => {
          signal.throwIfAborted();
          if (clock.monotonicMs() >= deadlineAtMs) throw new CoreError('model_timeout');
          if ((await storage.pause.get(tx, owner)).paused) throw new CoreError('capture_paused');
        });
      const embed = (texts, options) => ports.embedV2(texts, options, checkPause);
      const embedQuery = { async embedQuery(requestOwner, query, options) {
        await gate.assertOpen(requestOwner);
        const [vector] = await embed([query], options);
        return { vector, model };
      } };
      const { findCandidates, findForAssembly, startAssemblyEmbedding } =
        findCandidatesMethod({ storage, clock, gate, embedQuery, memoryQueryTarget: target,
          ...(supportsCardVectors && { cardQueryTarget: target }) });
      const readContext = readContextMethod({ storage, clock, find: findForAssembly,
        startEmbedding: startAssemblyEmbedding, fetch: fetchForAssembly(storage), counter: contextReadCounter, format: formatBlock,
        sessionLinkedCards, rankCardsFirst: true, compactOrder: contextReadOrder, documentCardBody });
      service.findCandidates = (...args) => withSource('find_memory_candidates', () => findCandidates(...args));
      service.readContext = (...args) => withSource('read_memory_context', () => readContext(...args));
      if (supportsCardVectors) {
        sweep = createCardVectorSweep({ ...cardSweep.callbacks(target), scope: cardSweep.scope, target, cards: storage.documentCards,
          ...sweepStorage, pause: storage.pause, authorize: authorizeV2, hasMemories: hasMemories(cardSweep.scope),
          embed: (texts, options) => withSource('sweep', () => embed(texts, options)) });
      }
    }
    if (!sweep && lexicalWarmup) {
      const { scope, schedule } = lexicalWarmup;
      sweep = createCardVectorSweep({ ...sweepStorage, scope, schedule, hasMemories: hasMemories(scope) });
    }
    // Whether a read that found nothing may answer from the saved conversations at once: only while nothing was ever
    // forgotten or corrected here.
    const conversations = { now: () => localClock.monotonicMs(), mayAnswer: ({ owner, ...readSet }) => storage.uow.run(owner,
      { readOnly: true }, async tx => await storage.contextRead.raw.nothingForgotten(tx, owner) &&
        storage.contextRead.raw.hasMessages(tx, { owner, ...readSet })) };
    return { service, storage, recall, sweep, conversations, async close() {
      await sweep?.close();
      try { encoding.free(); } finally { await storage.close(); }
    } };
  } catch (error) {
    try { encoding?.free(); } finally { await storage.close(); }
    throw error;
  }
}

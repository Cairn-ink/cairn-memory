import { createHash, createHmac } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createMemoryAdapter } from '@cairn-ink/adapter-memory';
import { coreDigest } from '@cairn-ink/core';
import { documentCardSearchText } from '@cairn-ink/core/routing';
import { createMemoryService } from '@cairn-ink/core/service';
import { createCounter } from '../context-read-qualification/counter.mjs';
import { buildCorpus, defaultFiller } from './corpus.mjs';

const wallTime = Date.parse('2026-11-12T00:00:00Z');
const counterId = 'o200k_base-v1';
// The raw service token count serializes BigInt fields as decimal strings.
const bigintAsDecimalString = (_key, value) => typeof value === 'bigint' ? value.toString() : value;
const dependencyRoot = fileURLToPath(new URL('.', import.meta.url));
const scope = { owner: 'continuation-case', namespace: null };
const clock = {
  nowMs: () => wallTime,
  monotonicMs: () => 0,
  async sha256Hex(bytes) { return createHash('sha256').update(bytes).digest('hex'); },
  async hmacHex(key, bytes) { return createHmac('sha256', key).update(bytes).digest('hex'); },
};

async function embedTexts(embedder, texts, options = {}) {
  const vectors = await embedder.embed(texts, options);
  if (vectors.length !== texts.length || vectors.some(vector =>
    !(vector instanceof Float32Array) || vector.length !== embedder.dimensions)) {
    throw new Error('embedder returned unexpected vectors');
  }
  return vectors.map(vector => ({ model: embedder.model, vector }));
}

async function corpusEmbeddings(items, embedder) {
  const embeddings = new Map();
  if (embedder === null) return embeddings;
  const batchSize = 64;
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    const texts = batch.map(item => 'title' in item ? documentCardSearchText(item) : item.body);
    const vectors = await embedTexts(embedder, texts);
    for (const [index, item] of batch.entries()) embeddings.set(item.id, vectors[index]);
  }
  return embeddings;
}

async function prepareService({ memories, cards }, embeddings, embedder, counter, queryEmbedding) {
  let nextMemory = 0;
  const storage = createMemoryAdapter({
    now: clock.nowMs,
    newId: () => memories[nextMemory++].id,
    capabilities: { documentCards: true, documentCardSearch: true, semanticRetrieval: embedder !== null },
  });
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const memoryLinks = new Map();
    for (const memory of memories) {
      const digest = await coreDigest(memory.body);
      const { id, revision } = await storage.memories.insert(tx, scope, {
        kind: 'fact', origin: 'explicit', confidence: 1,
        text: memory.body, textHash: `sha256:${digest.value}`, createdAtMs: memory.createdAtMs,
        source: { kind: 'import', client: null, sessionId: null },
        embedding: embeddings.get(memory.id) ?? null,
      }, [], memory.createdAtMs);
      memoryLinks.set(memory.id, { id, revision });
    }
    for (const card of cards) {
      await storage.documentCards.put(tx, scope, {
        id: card.id, scope, origin: 'manual', title: card.title, body: card.body, date: card.date,
        contentHash: await clock.sha256Hex(documentCardSearchText(card)), sourceMessage: null,
        sourceMemories: card.sourceMemories.map(id => memoryLinks.get(id)), sentences: [], stale: [],
      }, embeddings.get(card.id));
    }
  });

  return createMemoryService({
    storage, model: null, embedder, gate: { async assertOpen() {} }, clock, tokens: counter, config: {},
    ...(embedder !== null && { embedQuery: {
      async embedQuery(_owner, text, options) {
        queryEmbedding.requested++;
        const [embedding] = await embedTexts(embedder, [text], options);
        queryEmbedding.returned++;
        return embedding;
      },
    } }),
  });
}

const ratio = (numerator, denominator) => denominator === 0 ? null : numerator / denominator;

export function queryMetrics(returnedIds, relevantIds, factsById) {
  const { memory, card } = returnedIds;
  const relevant = new Set(relevantIds);
  const relevantCount = ids => ids.filter(id => relevant.has(id)).length;
  const precision = ids => ratio(relevantCount(ids), ids.length);
  const atCutoffs = ids => ({ at5: precision(ids.slice(0, 5)), at10: precision(ids.slice(0, 10)) });
  const all = [...memory, ...card];
  const cardFacts = new Set(card.flatMap(id => factsById.get(id)));
  const duplicates = memory.filter(id => factsById.get(id).every(fact => cardFacts.has(fact))).length;
  return {
    returned: { memory: memory.length, card: card.length },
    precision: { memory: atCutoffs(memory), card: atCutoffs(card), all: precision(all) },
    recallAt15: relevantCount(all) / relevant.size,
    crossLayerDuplicateRate: { rate: ratio(duplicates, memory.length), numerator: duplicates, denominator: memory.length },
  };
}

export function clientProjection(findResult) {
  return {
    memories: findResult.memories.map(({ id, text, kind, createdAtMs, updatedAtMs }) => ({
      type: 'memory', id, text, kind, createdAtMs, updatedAtMs,
    })),
    cards: findResult.cards,
  };
}

function summarize(queries) {
  // A query with an empty denominator provides no observation for that mean.
  const mean = select => {
    const values = queries.map(select).filter(value => value !== null);
    return ratio(values.reduce((sum, value) => sum + value, 0), values.length);
  };
  const layerPrecision = layer => ({
    at5: mean(query => query.precision[layer].at5),
    at10: mean(query => query.precision[layer].at10),
  });
  return {
    returned: { memory: mean(query => query.returned.memory), card: mean(query => query.returned.card) },
    precision: { memory: layerPrecision('memory'), card: layerPrecision('card'), all: mean(query => query.precision.all) },
    recallAt15: mean(query => query.recallAt15),
    crossLayerDuplicateRate: {
      rate: mean(query => query.crossLayerDuplicateRate.rate),
      numerator: mean(query => query.crossLayerDuplicateRate.numerator),
      denominator: mean(query => query.crossLayerDuplicateRate.denominator),
    },
    tokens: {
      find: mean(query => query.tokens.find),
      findPlusReadCards: mean(query => query.tokens.findPlusReadCards),
      findRawService: mean(query => query.tokens.findRawService),
    },
  };
}

export async function runContinuationCase({ filler = defaultFiller, embedder = null, counter } = {}) {
  const corpus = buildCorpus(filler);
  const items = [...corpus.memories, ...corpus.cards];
  const factsById = new Map(items.map(item => [item.id, item.factIds]));
  counter ??= await createCounter({ dependencyRoot, counterId });
  const embeddings = await corpusEmbeddings(items, embedder);
  const queryEmbedding = { requested: 0, returned: 0 };
  const service = await prepareService(corpus, embeddings, embedder, counter, queryEmbedding);

  const queries = [];
  for (const { id, query, relevantIds } of corpus.queries) {
    queryEmbedding.requested = 0;
    queryEmbedding.returned = 0;
    const result = await service.find(scope, query, { limit: 15, kinds: ['memory', 'card'] });
    if (embedder !== null && (queryEmbedding.requested === 0 || queryEmbedding.returned !== queryEmbedding.requested)) {
      throw new Error(`${id} semantic search lacked a successful query embedding`);
    }
    for (const layer of ['memory', 'card']) {
      if (result.layers[layer].status !== 'ok') {
        throw new Error(`${id} ${layer} search failed (${result.layers[layer].code ?? result.layers[layer].status})`);
      }
    }
    const returnedIds = { memory: result.memories.map(item => item.id), card: result.cards.map(item => item.id) };
    const find = counter.countTokens(JSON.stringify(clientProjection(result)));
    const findRawService = counter.countTokens(JSON.stringify(result, bigintAsDecimalString));
    let findPlusReadCards = find;
    for (const cardId of returnedIds.card) {
      const read = await service.readCard(scope, cardId);
      findPlusReadCards += counter.countTokens(JSON.stringify(read));
    }
    queries.push({ id, query, returnedIds, ...queryMetrics(returnedIds, relevantIds, factsById),
      tokens: { find, findPlusReadCards, findRawService } });
  }

  const [q1, q2] = queries;
  const intersection = layer => {
    const ids = q1.returnedIds[layer].filter(id => q2.returnedIds[layer].includes(id));
    return { ids, count: ids.length };
  };
  return {
    version: 1, arm: embedder === null ? 'lexical' : 'semantic', embedderModel: embedder?.model ?? null,
    filler, counter: counterId, queries,
    crossQuery: { memory: intersection('memory'), card: intersection('card') },
    summary: { mean: summarize(queries) },
  };
}

async function main() {
  const { values } = parseArgs({ options: { filler: { type: 'string' }, out: { type: 'string' } } });
  const { filler, out } = values;
  if (out !== undefined && !isAbsolute(out)) throw new Error('--out requires an absolute path');
  if (filler !== undefined && !/^\d+$/.test(filler)) throw new Error('--filler requires a nonnegative integer');
  const result = await runContinuationCase({ filler: filler === undefined ? defaultFiller : Number(filler) });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (out === undefined) process.stdout.write(json);
  else await writeFile(out, json);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

import { createHash, createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CoreError } from '../../packages/core/src/index.mjs';
import {
  CAPTURE_EXTRACT_CONTEXT_WINDOW, CAPTURE_EXTRACT_MODEL, CAPTURE_EXTRACT_REASONING_EFFORT,
  CAPTURE_EXTRACT_OUTPUT_RESERVE, ENGINE_DEFAULT_CONTEXT_WINDOW, ENGINE_DEFAULT_MODEL,
  TOPICS_CLASSIFY_CONTEXT_WINDOW, TOPICS_CLASSIFY_MODEL, localProviderProfile,
} from './provider-config.mjs';

const modelInputLimit = 6_000;
const providerInputLimit = 7_024;
const embeddingModel = 'text-embedding-3-small';
const dimensions = 1_536;
const maxEmbeddingTokens = 50_000_000; // $1 at the installed embedding rate.
const encoder = new TextEncoder();

export const localClock = {
  nowMs: Date.now,
  monotonicMs: () => performance.now(),
  sha256Hex: async text => createHash('sha256').update(text).digest('hex'),
  hmacHex: async (key, text) => createHmac('sha256', key).update(text).digest('hex'),
};

async function readJSON(response, maximum) {
  const length = response.headers.get('content-length');
  if ((length !== null && (!/^\d+$/u.test(length) || Number(length) > maximum)) || !response.body) {
    throw new CoreError('provider_error');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '', complete = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) { complete = true; break; }
      bytes += value.byteLength;
      if (bytes > maximum) throw new CoreError('response_too_large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function modelBody(stage, { system, input, schema, schemaName }) {
  const extract = stage === 'extract';
  const model = extract ? CAPTURE_EXTRACT_MODEL : stage === 'classify' ? TOPICS_CLASSIFY_MODEL : ENGINE_DEFAULT_MODEL;
  return { model, instructions: system,
    input: [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify(input) }] }],
    ...(extract && { reasoning: { effort: CAPTURE_EXTRACT_REASONING_EFFORT } }),
    ...(schema && { text: { format: { type: 'json_schema', name: schemaName, strict: true, schema } } }),
    truncation: 'disabled' };
}

function stageContextWindow(stage) {
  return stage === 'extract' ? CAPTURE_EXTRACT_CONTEXT_WINDOW
    : stage === 'classify' ? TOPICS_CLASSIFY_CONTEXT_WINDOW : ENGINE_DEFAULT_CONTEXT_WINDOW;
}

// The port serves every stage, so it advertises the smallest stage window.
const portContextWindow = Math.min(
  CAPTURE_EXTRACT_CONTEXT_WINDOW, TOPICS_CLASSIFY_CONTEXT_WINDOW, ENGINE_DEFAULT_CONTEXT_WINDOW);

function outputTokenLimit(stage, base) {
  return stage === 'extract' ? base + CAPTURE_EXTRACT_OUTPUT_RESERVE : base;
}

function modelOutput(response, model, countTokens, maximum) {
  if (response?.object !== 'response' || response.model !== model || response.status !== 'completed' ||
      !Array.isArray(response.output)) throw new CoreError('invalid_model_output');
  let text = '';
  for (const item of response.output) {
    if (item?.type === 'reasoning') continue;
    if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) {
      throw new CoreError('invalid_model_output');
    }
    for (const content of item.content) {
      if (content?.type !== 'output_text' || typeof content.text !== 'string') throw new CoreError('invalid_model_output');
      text += content.text;
    }
  }
  if (!text || countTokens(text) > maximum) throw new CoreError('invalid_model_output');
  try { return JSON.parse(text); } catch { throw new CoreError('invalid_model_output'); }
}

function orderedVectors(response, count) {
  if (response?.object !== 'list' || response.model !== embeddingModel ||
      !Array.isArray(response.data) || response.data.length !== count) throw new CoreError('embedding_failed');
  const vectors = Array.from({ length: count });
  for (const { index, embedding } of response.data) {
    if (!Number.isInteger(index) || index < 0 || index >= count || vectors[index] ||
        !Array.isArray(embedding) || embedding.length !== dimensions || !embedding.every(Number.isFinite)) {
      throw new CoreError('embedding_failed');
    }
    const norm = Math.sqrt(embedding.reduce((sum, component) => sum + component ** 2, 0));
    if (norm < .9 || norm > 1.1) throw new CoreError('embedding_failed');
    vectors[index] = Float32Array.from(embedding, component => component / norm);
  }
  return vectors;
}

export function createLocalProvider({ key, readKey = () => key, owner, countTokens, request, authorize, authorizeV2,
  recordEmbeddingCall, clock = localClock }) {
  const tokens = { countTokens };
  const gate = { async assertOpen(requestOwner) {
    if (requestOwner !== owner) throw new CoreError('authority_required');
    await authorize();
  } };
  async function post(path, body, maximum, options = {}, beforePost, charge, attempt) {
    const timeout = AbortSignal.timeout(30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    await gate.assertOpen(owner);
    signal.throwIfAborted();
    await beforePost?.(options);
    signal.throwIfAborted();
    let value;
    try {
      if (beforePost && clock.monotonicMs() >= options.deadlineAtMs) throw new CoreError('model_timeout');
      const credential = readKey();
      if (!credential) throw new CoreError('provider_error');
      charge?.();
      const init = {
        method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
        headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      };
      if (attempt) {
        attempt.sent = true;
        recordEmbeddingCall('sent');
      }
      const response = await request(localProviderProfile.endpoint + path, init);
      if (!response.ok) {
        await response.body?.cancel();
        throw new CoreError(response.status === 429 ? 'rate_limited' : 'provider_error');
      }
      value = await readJSON(response, maximum);
      if (attempt) attempt.received = true;
    } catch (error) {
      if (timeout.aborted) throw new CoreError('model_timeout');
      if (options.signal?.aborted) throw new CoreError('model_cancelled');
      if (error instanceof CoreError) throw error;
      throw new CoreError('provider_error');
    }
    await gate.assertOpen(owner);
    if (attempt) attempt.aborted = signal.aborted;
    signal.throwIfAborted();
    return value;
  }
  function fitsModelBody(stage, body, maxOutputTokens) {
    const counted = countTokens(JSON.stringify(body));
    return counted <= modelInputLimit && counted + maxOutputTokens <= stageContextWindow(stage);
  }
  const model = {
    model: ENGINE_DEFAULT_MODEL, contextWindow: portContextWindow, countTokens,
    fits(stage, input) {
      return fitsModelBody(stage, modelBody(stage, input), outputTokenLimit(stage, input.maxOutputTokens));
    },
    async call(stage, input, options) {
      const body = modelBody(stage, input);
      const maxOutputTokens = outputTokenLimit(stage, input.maxOutputTokens);
      if (!fitsModelBody(stage, body, maxOutputTokens)) throw new CoreError('context_budget_exceeded');
      const usage = await post('responses/input_tokens', body, 65_536, options);
      const counted = usage?.input_tokens;
      if (usage?.object !== 'response.input_tokens' || !Number.isSafeInteger(counted) || counted < 0) {
        throw new CoreError('token_count_unavailable');
      }
      if (counted > providerInputLimit || counted + maxOutputTokens > stageContextWindow(stage)) {
        throw new CoreError('context_budget_exceeded');
      }
      const response = await post('responses', {
        ...body, max_output_tokens: maxOutputTokens, store: false, stream: false,
      }, 262_144, options);
      return modelOutput(response, body.model, countTokens, input.maxOutputTokens);
    },
    detectChanges(input, options) { return model.call('detectChanges', input, options); },
    verifyChange(input, options) { return model.call('verifyChange', input, options); },
  };
  let budgetDay = -1, remaining = 0;
  function chargeEmbedding(total) {
    const day = Math.floor(clock.nowMs() / 86_400_000);
    if (day > budgetDay) { budgetDay = day; remaining = maxEmbeddingTokens; }
    if (total > remaining) throw new CoreError('embedding_failed');
    remaining -= total;
  }
  async function embed(texts, options, beforePost) {
    const sizes = texts.map(text => encoder.encode(text).byteLength + 16);
    const total = sizes.reduce((sum, length) => sum + length, 0);
    if (!sizes.length || sizes.length > 64 || sizes.some(size => size > 8192) || total > 300_000) {
      throw new CoreError('context_item_too_large');
    }
    const attempt = recordEmbeddingCall && { sent: false, received: false, validating: false };
    try {
      await gate.assertOpen(owner);
      if (!beforePost) chargeEmbedding(total);
      try {
        const response = await post('embeddings', { model: embeddingModel, input: texts, dimensions,
          encoding_format: 'float' }, texts.length * dimensions * 32 + 65_536, options, beforePost,
          beforePost && (() => chargeEmbedding(total)), attempt);
        if (attempt) attempt.validating = true;
        return orderedVectors(response, texts.length);
      } catch (error) {
        if (['authority_required', 'capture_paused', 'card_vector_dispatch_refused'].includes(error.code)) throw error;
        throw new CoreError('embedding_failed');
      }
    } catch (error) {
      if (attempt && !attempt.sent) recordEmbeddingCall('refused');
      if (attempt?.sent && (!attempt.received || attempt.validating || attempt.aborted)) recordEmbeddingCall('failed');
      throw error;
    }
  }
  const embedder = { model: embeddingModel, dimensions, embed: (texts, options) => embed(texts, options) };
  const embedV2 = authorizeV2 && ((texts, options, beforePost) => embed(texts, options, async call => {
    await beforePost(call);
    await authorizeV2();
  }));
  const embedQuery = { async embedQuery(requestOwner, query, options) {
    await gate.assertOpen(requestOwner);
    const [vector] = await embedder.embed([query], options);
    return { vector, model: embeddingModel };
  } };
  return { model, embedder, gate, clock, tokens, embedQuery, embedV2 };
}

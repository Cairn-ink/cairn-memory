import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { configuration } from '../../local/configuration.mjs';
import { fixture } from '../../local/test/fixtures/workspace.mjs';
import { qualificationPoolWire } from '../../openai/test/qualification-pool-wire.mjs';
import { start } from '../cli.mjs';
import { runCandidate } from '../local-daemon.mjs';
import { createIdentity } from '../local-daemon-identity.mjs';
import { endpointPaths, identityKey, runtimeDirectory } from '../local-daemon-state.mjs';
import { authenticateClient } from '../local-daemon-wire.mjs';
import { until, workspace } from './local-daemon-support.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

const mini = 'gpt-5.4-mini-2026-03-17';
const luna = 'gpt-5.6-luna';
const environment = { OPENAI_API_KEY: 'synthetic' };
const messages = [{ index: 0, role: 'user', content: 'Use diagrams.' }];
const memory = { id: 'source', revision: 1, content: messages[0].content,
  date: '2026-01-01T00:00:00.000Z', currentness: 'current' };
const candidates = { items: [{ itemIndex: 0, kind: 'preference', content: memory.content,
  candidates: [{ candidateIndex: 0, role: 'user', text: memory.content }] }] };
const qualification = { itemIndex: 0, subject: { value: null, evidenceIndices: [] },
  property: { value: null, evidenceIndices: [] }, scope: { value: null, evidenceIndices: [] },
  applies: { value: null, evidenceIndices: [] }, value: { value: memory.content, evidenceIndices: [0] },
  attribution: { value: 'unknown', evidenceIndices: [] }, commitment: { value: 'unknown', evidenceIndices: [] } };
const anchor = { sourceIndex: 0, start: 0, end: memory.content.length };
const interpretation = { type: { value: 'work', anchors: [anchor] }, language: 'en',
  gist: { value: memory.content, anchors: [anchor] }, outcome: null, nextStep: null, disposition: null };
const receipts = { memories: [{ index: 0, receipts: [{ index: 0, role: 'user', excerpt: memory.content }] }] };

const cases = {
  extract: { model: mini, input: { messages }, output: { items: [] } },
  qualify: { model: mini, input: { items: [{ itemIndex: 0, sources: [{ receiptIndex: 0, text: memory.content }] }] },
    output: { qualifications: [{ itemIndex: 0, qualification: { version: 1,
      slot: { subject: null, property: null, scope: null, applies: null }, value: memory.content,
      attribution: 'unknown', commitment: 'unknown', anchors: [{ receiptIndex: 0, start: 0,
        end: memory.content.length, text: memory.content, fields: ['value'] }] } }] } },
  qualifyCandidates: { model: mini, input: candidates, output: { qualifications: [qualification] },
    reply: qualificationPoolWire(candidates, { qualifications: [qualification] }) },
  relate: { model: luna, input: receipts, output: { edges: [] } },
  reviewBasis: { model: luna, input: receipts, output: { units: [], links: [] } },
  classify: { model: luna, effort: 'low', input: { memories: [memory], map: [], mapExhausted: true },
    output: { items: [{ memoryId: memory.id, parentIds: [] }] } },
  consolidate: { model: luna, effort: 'low', input: { memories: [memory], rawSpans: [] },
    output: { currentState: [{ text: memory.content, memoryIds: [memory.id] }], timeline: [], contradictions: [] } },
  select: { model: mini, input: { maps: [], maxRefs: 1 }, output: { refs: [] } },
  selectChecklist: { model: mini, input: { query: 'diagrams', maps: [], maxRefs: 1 }, output: { requests: [] } },
  rank: { model: mini, input: { candidates: [{ namespaceIndex: 0, memory }], limit: 1 }, output: { refs: [] } },
  reconcile: { model: mini, input: { messages, items: [{ index: 0 }], candidates: [{ index: 0 }] }, output: { transitions: [] } },
  interpretEpisode: { model: luna,
    input: { sources: [{ sourceIndex: 0, role: 'user', text: memory.content }], classificationTarget: [0], prior: {} },
    output: interpretation },
};

// Observe the returned port without substituting a constructor or adding a host seam.
const observed = [];
const observer = Symbol.for('cairn.test.legacy-host-models');
globalThis[observer] = port => observed.push(port);
const adapter = new URL('../../openai/index.mjs', import.meta.url).href;
const hook = registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url !== adapter) return result;
  const marker = 'export function createOpenAIModel(';
  assert.ok(String(result.source).includes(marker));
  return { ...result, source: String(result.source).replace(marker, 'function original(') + `
    export function createOpenAIModel(options) {
      const port = original(options);
      globalThis[Symbol.for('cairn.test.legacy-host-models')](port);
      return port;
    }
  ` };
} });
after(() => { hook.deregister(); delete globalThis[observer]; });

function fakeTransport() {
  const calls = [];
  return { calls, fetch: async (url, { body }) => {
    const { model, reasoning, input, text } = JSON.parse(body);
    const method = text.format.name.slice('cairn_'.length);
    calls.push({ url, method, model, reasoning });
    if (url.endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 100 });
    const scenario = cases[method];
    const output = method === 'classify' ? { items: [{ memoryId: JSON.parse(input[0].content[0].text).memories[0].id,
      parentIds: [] }] } : scenario.reply ?? scenario.output;
    const response = [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(output) }] }];
    if (scenario.model === luna) response.unshift({ type: 'reasoning', id: 'rs_synthetic', summary: [] });
    return Response.json({ object: 'response', model, status: 'completed', error: null, incomplete_details: null,
      output: response, usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } });
  } };
}

async function checkSlots(t, port, calls) {
  assert.ok(port);
  assert.deepEqual(calls, [], 'construction must not send any requests');
  for (const [method, { model, effort = 'none', input, output }] of Object.entries(cases)) {
    await t.test(method, async () => {
      try {
        assert.equal(typeof port[method], 'function');
        const system = method === 'interpretEpisode' ? 'Interpret the synthetic episode.' : 'Use synthetic evidence.';
        assert.deepEqual(await port[method]({ system, input, maxOutputTokens: 1024,
          signal: new AbortController().signal }), output);
        assert.deepEqual(calls, ['/responses/input_tokens', '/responses'].map(endpoint => ({
          url: `https://api.openai.com/v1${endpoint}`, method, model, reasoning: { effort },
        })));
      } finally { calls.length = 0; }
    });
  }
}

test('stdio builds the configured legacy slot port', async t => {
  const { path } = createTestWorkspace(t);
  const wire = fakeTransport();
  t.mock.method(globalThis, 'fetch', wire.fetch);
  const count = observed.length;
  const handle = await start(['--db', join(path, 'memory.sqlite'), '--owner', 'synthetic', '--no-context-read', '--no-raw'], environment);
  try {
    assert.equal(observed.length, count + 1);
    await checkSlots(t, observed.at(-1), wire.calls);
  } finally { await handle.close(); }
});

test('authenticated daemon builds the configured legacy slot port', { timeout: 15000 }, async t => {
  // The test runner's flags are not forwarded to real daemon candidates.
  const execArgv = process.execArgv;
  process.execArgv = [];
  t.after(() => { process.execArgv = execArgv; });
  const w = await workspace(t);
  const wire = fakeTransport();
  t.mock.method(globalThis, 'fetch', wire.fetch);
  const root = join(w.root, 'run'), directory = await runtimeDirectory({ root });
  const args = [...w.args, '--no-context-read', '--no-raw'];
  const identity = await createIdentity(args, { key: await identityKey(directory), environment });
  const paths = endpointPaths(directory, identity.digest);
  const count = observed.length;
  const daemon = runCandidate({ args, environment, identity: identity.record, root }, { idleMs: 1000 });
  let startupError, socket;
  daemon.catch(error => { startupError = error; });
  try {
    const descriptor = await until(async () => {
      if (startupError) throw startupError;
      try { return JSON.parse(await readFile(paths.ready, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }, 'daemon ready');
    assert.equal(observed.length, count, 'provider construction follows authentication');
    socket = createConnection(paths.socket);
    await once(socket, 'connect');
    await authenticateClient(socket, descriptor, identity.record, performance.now() + 2000);
    assert.equal(observed.length, count + 1);
    await checkSlots(t, observed.at(-1), wire.calls);
  } finally { socket?.destroy(); await daemon; }
});

test('guarded capture builds matching planning and dispatch ports', async t => {
  const { guardedModel } = await import('../../local/guarded-model.mjs');
  const f = fixture(t);
  const wire = fakeTransport();
  const count = observed.length;
  const guarded = guardedModel(configuration(f.config), { core: () => f.core, signal: new AbortController().signal,
    env: { SYNTHETIC_LOCAL_KEY: 'synthetic' }, fetchImpl: wire.fetch });
  assert.equal(observed.length, count + 1);
  await checkSlots(t, guarded.model, wire.calls);
  await guarded.settled();
  assert.equal(observed.length, count + 2);
  assert.equal(guarded.model.contextWindow, 400000);
  assert.equal(guarded.model.contextWindow, observed[count].contextWindow);
  assert.equal(guarded.model.contextWindow, observed[count + 1].contextWindow);
});

test('configuration check displays every model without dispatching or enabling episode generation', async t => {
  const { path } = createTestWorkspace(t);
  t.mock.method(globalThis, 'fetch', () => assert.fail('configuration check contacted the provider'));
  const log = t.mock.method(console, 'log', () => {});
  const args = ['--check-config', '--db', join(path, 'memory.sqlite'), '--owner', 'synthetic',
    '--no-context-read', '--capture-qualification', 'source-bound-v2',
    '--capture-evidence', 'staged-v1', '--session-episodes', 'episode-v1'];
  await start(args, environment);
  await start(args, {});
  const [configured, absent] = log.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.equal(configured.episodeGenerationEnabled, false);
  assert.equal(configured.providerContacted, false);
  assert.deepEqual(configured.models, { extractionModel: mini, qualifyModel: mini, qualifyCandidatesModel: mini,
    selectModel: mini, rankModel: mini, reconcileModel: mini, classifyModel: luna, rationaleModel: luna,
    basisModel: luna, episodeModel: luna });
  assert.equal(Object.hasOwn(absent, 'models'), false);
});

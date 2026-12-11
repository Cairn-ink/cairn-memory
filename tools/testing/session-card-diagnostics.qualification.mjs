import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { localClock } from '../../packaging/core-local/local-provider.mjs';
import { formatBlock } from '../../packaging/core-local/wire-tools.mjs';
import { CoreError } from '../../packages/core/src/errors.mjs';
import { buildDocumentCard } from '../../packages/core/src/routing/card.mjs';
import { fetchForAssembly } from '../../packages/core/src/service/context-read-assembly-evidence.mjs';
import { findCandidatesMethod } from '../../packages/core/src/service/context-read-find.mjs';
import { readContextMethod } from '../../packages/core/src/service/context-read.mjs';
import { createTestWorkspace } from './workspace.mjs';

async function readerWithoutRankingDiagnostics() {
  const url = new URL('../../packages/core/src/service/context-read.mjs?baseline', import.meta.url);
  const hook = registerHooks({ load(specifier, context, next) {
    const loaded = next(specifier, context);
    if (specifier !== url.href) return loaded;
    const bounded = /diagnostics\(details, budget\.maxTokens[^\n]*?;/u;
    const response = /diagnostics\(packed\.diagnostics, packed\.used[^\n]*? snapshot \}/u;
    const assembly = loaded.source.toString();
    assert.match(assembly, bounded);
    assert.match(assembly, response);
    const source = assembly.replace(bounded, 'diagnostics(details, budget.maxTokens);')
      .replace(response, 'diagnostics(packed.diagnostics, packed.used), snapshot }');
    return { ...loaded, source };
  } });
  try { return (await import(url.href)).readContextMethod; }
  finally { hook.deregister(); }
}

const baselineMethod = await readerWithoutRankingDiagnostics();
const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const request = { query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, raw: false };
const compact = { ...request, representation: 'context-compact-v2', includeCardFetchRefs: true };
const capabilities = { contextRead: true, documentCards: true, rawArchive: true };
const clock = { ...localClock, monotonicMs: () => 0, nowMs: () => 1000 };
const digest = text => createHash('sha256').update(text).digest('hex');

async function seed(storage) {
  const text = 'The west dome holds the telescope.';
  const body = 'The west dome shutters open at dusk.';
  const session = { client: 'fixture', sessionId: crypto.randomUUID() };
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    const archive = async (id, content) => {
      const message = { id, content, role: 'user', occurredAtMs: 1000 };
      const key = { ...session, scope, eventId: id, payloadDigest: digest(content) };
      assert.equal((await storage.raw.archive(tx, key, [message])).archived, 1);
      return message;
    };
    const entry = await archive('entry', text);
    const memory = await storage.memories.insert(tx, scope, {
      text, textHash: 'sha256:' + digest(text), kind: 'fact', origin: 'explicit', confidence: 1,
      embedding: null, source: { kind: 'mcp', client: null, sessionId: null },
    }, [{ ...session, messageId: entry.id, role: entry.role, excerpt: text, occurredAtMs: 1000 }], 1000);
    const message = await archive('card', body);
    const { card: routed } = await buildDocumentCard(message, { scope, client: session.client,
      canonicalSessionKey: storage.hashSessionKey?.(scope, session.client, session.sessionId) ?? session.sessionId });
    assert.ok(routed);
    const card = await storage.documentCards.put(tx, scope, {
      id: routed.id, scope, title: 'West dome', body, date: 1000, contentHash: digest(body),
      origin: 'router', sourceMessage: { ...session, messageId: message.id }, sourceMemories: [{ id: memory.id, revision: memory.revision }],
      sentences: [], stale: [],
    });
    assert.equal(card.status, 'inserted');
  });
}

async function read(method, storage, mode, fault, padding = 0) {
  const port = storage.contextRead;
  const contextRead = {
    ...port,
    async observeIndex(...args) {
      const result = await port.observeIndex(...args);
      if (fault === 'card_index_rebuilding' && args[2].types.includes('card')) return { ...result, cardPending: true };
      return result;
    },
    async lexical(...args) {
      const mixed = args[2].types.includes('card');
      if (mixed && fault === 'unavailable') throw new CoreError('index_unavailable');
      const result = await port.lexical(...args);
      if (mixed && fault === 'timeout') return { ...result, cardTimedOut: true };
      if (mixed && fault === 'card_index_rebuilding') {
        return { ...result, rows: result.rows.filter(row => row.ref.type === 'memory'), matched: null };
      }
      return result;
    },
  };
  const { findForAssembly } = findCandidatesMethod({ storage: { ...storage, contextRead }, clock });
  let ranking, primary;
  const reader = method({
    storage, clock, fetch: fetchForAssembly(storage),
    counter: { count: text => padding ? 1 : Math.ceil(Buffer.byteLength(text) / 8) },
    format: value => formatBlock(value) + (padding && value.items.length ? ' '.repeat(padding) : ''),
    sessionLinkedCards: mode === 'session',
    async find(...args) {
      const result = await findForAssembly(...args);
      if (args[1].types.length === 1) {
        primary = result.result;
        Object.freeze(primary.coverage);
        Object.freeze(primary.channels.lexical.causes);
        Object.freeze(primary.channels.lexical);
        Object.freeze(primary.channels);
      } else {
        ranking = result.result;
      }
      return result;
    },
  });
  const result = await reader(readSet, mode === 'off' ? request : compact);
  return { result, ranking, primary };
}

export function registerSessionCardDiagnostics(open) {
  async function fixture(t) {
    const directory = createTestWorkspace(t, { prefix: 'cd-' });
    const storage = await open(join(directory.path, 'db'), { capabilities, now: clock.nowMs, monotonicMs: clock.monotonicMs });
    directory.defer(() => storage.close?.());
    await seed(storage);
    return storage;
  }

  for (const [label, cause] of [['unavailable', 'unavailable'], ['timeout', 'timeout'], ['pending', 'card_index_rebuilding'],
    ['complete equality', undefined], ['on and off equality', undefined]]) {
    test('session card diagnostics: ' + label, async t => {
      const storage = await fixture(t);
      for (const mode of label === 'on and off equality' ? ['on', 'off'] : ['session']) {
        await read(baselineMethod, storage, mode, cause);
        const baseline = await read(baselineMethod, storage, mode, cause);
        const candidate = await read(readContextMethod, storage, mode, cause);
        const { result, primary, ranking } = candidate;
        assert.ok(result.assembly.items.length > 0);
        assert.equal(JSON.stringify(result.assembly), JSON.stringify(baseline.result.assembly));
        if (cause === undefined) {
          if (mode === 'session') assert.equal(ranking.coverage.status, 'complete');
          if (mode !== 'off') assert.ok(result.assembly.items.some(item => typeof item.ref === 'string'));
          assert.equal(JSON.stringify(result.diagnostics), JSON.stringify(baseline.result.diagnostics));
        } else {
          const { candidates } = result.diagnostics;
          if (cause === 'unavailable') assert.equal(ranking, undefined);
          else {
            assert.equal(ranking.coverage.status, 'partial');
            assert.deepEqual(ranking.channels.lexical.causes, [cause]);
          }
          assert.equal(primary.coverage.status, 'complete');
          assert.deepEqual(primary.channels.lexical.causes, []);
          assert.equal(candidates.coverage.status, 'partial');
          assert.deepEqual(candidates.channels.lexical.causes, [cause]);
          const { candidates: original } = baseline.result.diagnostics;
          assert.equal(JSON.stringify(result.diagnostics), JSON.stringify({ ...baseline.result.diagnostics,
            candidates: { ...original, channels: { ...original.channels, lexical: { ...original.channels.lexical, causes: [cause] } },
              coverage: { ...original.coverage, status: 'partial' } },
          }));
        }
      }
    });
  }

  test('session card diagnostics: the response byte cap leaves room for the mark', async t => {
    const storage = await fixture(t);
    const probe = async (method, padding) => (await read(method, storage, 'session', 'card_index_rebuilding', padding)).result;
    await probe(baselineMethod, 1);
    let fits = 1, exceeds = 65_536;
    while (exceeds - fits > 1) {
      const trial = Math.floor((fits + exceeds) / 2);
      if ((await probe(baselineMethod, trial)).assembly.items.length) fits = trial;
      else exceeds = trial;
    }
    const baseline = await probe(baselineMethod, fits);
    assert.equal(baseline.assembly.items.length, 1);
    assert.ok(baseline.diagnostics.budget.used < baseline.diagnostics.budget.maxTokens);
    assert.equal((await probe(readContextMethod, fits)).assembly.items.length, 0);
    const marked = await probe(readContextMethod, fits - 32);
    assert.equal(JSON.stringify(marked.assembly), JSON.stringify(baseline.assembly));
    assert.deepEqual(marked.diagnostics.candidates.channels.lexical.causes, ['card_index_rebuilding']);
  });
}

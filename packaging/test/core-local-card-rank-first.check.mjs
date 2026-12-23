import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { localClock } from '../core-local/local-provider.mjs';

test('only local session assembly asks for rank-first in both v2 and recall', async t => {
  const scope = { owner: 'synthetic-owner', namespace: null };
  const set = { owner: scope.owner, namespaces: [null], accessGenerations: [0] };
  const provider = {
    owner: scope.owner, clock: { ...localClock, monotonicMs: () => 0 },
    readKey: () => 'synthetic', authorize() {}, authorizeV2() {},
    sweep: { scope, callbacks: () => ({}) },
    async request(url, options) {
      const { model, input, dimensions } = JSON.parse(options.body);
      const embedding = [1, ...Array(dimensions - 1).fill(0)];
      return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding })) });
    },
  };
  const file = join(createTestWorkspace(t).path, 'rank.sqlite');
  const runtime = await openStorage(file, undefined, { provider, contextReadLinkedCards: 'session' });
  t.after(() => runtime.close());
  const { storage, service, recall } = runtime;
  await service.save(scope, 'Petrel sightings near the lighthouse.', { kind: 'mcp', client: null, sessionId: null });
  const calls = [];
  const { cardVector } = storage.contextRead;
  storage.contextRead.cardVector = (...args) => {
    calls.push(args.at(-1).rankFirst);
    return cardVector(...args);
  };
  const query = { query: 'petrel', intent: 'current', types: ['memory', 'card'], semantic: true };
  for (const reader of [service, recall]) {
    await reader.readContext(set, { ...query, representation: 'context-compact-v2', raw: false, includeCardFetchRefs: true });
    assert.deepEqual(calls.splice(0), [true]);
  }
  await service.findCandidates(set, query);
  assert.ok(!calls.includes(true));
});

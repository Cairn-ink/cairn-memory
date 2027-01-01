// Time-based lists: content that must be hidden is absent, and the same call
// finds it when it may be shown. An empty list alone proves nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMemoryCore } from '../index.mjs';
import { openRawCaptureCore } from '../raw-capture.mjs';
import { transaction, STORAGE_BUSY_TIMEOUT_MS } from '../database.mjs';
import { writeContentSuppressionInside } from '../content-suppression-storage.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { cardHost } from '../testing/raw-source-fixtures.mjs';
import { request, splitRaw, localPlainPort, config } from '../testing/raw-capture-fixtures.mjs';
import { interpretation } from '../testing/episode-capture-helpers.mjs';
import { rationaleModel } from '../testing/rationale-model.mjs';
import { safetyFixture, ns as safetyNs, ok } from '../testing/content-safety-s2h-fixture.mjs';
import { fixture as contextFixture, ns as contextNs } from '../testing/context-read-fixture.mjs';

// One fixed window around the moment the test runs, used for both calls.
const windowNow = () => { const now = Date.now();
  return { since: new Date(now - 86400000).toISOString(), until: new Date(now + 86400000).toISOString() }; };

test('an episode listed by receipt time is gone from the same list after its source is erased', async t => {
  const f = safetyFixture(t, 33); await f.migrate();
  const db = f.connect(), marker = 'ProtectedSyntheticEpisode';
  const core = openRawCaptureCore({ path: f.path, ...config('episode'), sessionEpisodes: { mode: 'episode-v1', draftEveryBatches: 2 },
    privateCards: cardHost().options, model: { ...rationaleModel(), extract: () => ({ items: [] }), interpretEpisode(input) {
      const value = interpretation(input); value.gist.value = marker;
      value.nextStep = { value: marker + ' next step', anchors: value.gist.anchors }; return value; } } },
  { mode: 'raw-v1', port: localPlainPort(), sources: true, readPolicy: () => ({ generation: 'synthetic', reason: null }) });
  f.workspace.defer(() => db.close()); f.workspace.defer(() => core.close());
  let raw;
  for (let i = 1; i <= 2; i++) raw = ok(await core.captureRaw(request(splitRaw(marker + ' source ' + i, { id: 'source-' + i, ordinal: i })[0],
    { namespace: safetyNs, client: 'codex', sessionId: 'time-list', eventId: 'event-' + i }, 'episode')));
  const row = db.prepare('SELECT * FROM session_episodes').get();
  const source = db.prepare('SELECT * FROM episode_sources WHERE id=?').get(JSON.parse(row.record).anchors.gist[0].sourceId);
  const list = { namespace: safetyNs, timeBasis: 'receipt', ...windowNow() };

  const before = ok(core.listEpisodes(list));
  assert.deepEqual(before.items.map(item => item.id), [row.id]);
  assert.match(JSON.stringify(before), new RegExp(marker));
  transaction(db, () => writeContentSuppressionInside(db, { namespace: safetyNs, kind: 'raw', key: raw.raw.conversationId, matchMode: 'span',
    messageId: source.message_id, start: 0, end: source.text.length, reason: 'privacy_erase', actionId: 'erase-source' }));
  const after = ok(core.listEpisodes(list));
  assert.deepEqual(after.items, []);
  assert.doesNotMatch(JSON.stringify(after), new RegExp(marker));
});

test('a captured decision enters the time lists only after the person confirms it', async t => {
  const workspace = createTestWorkspace(t, { prefix: 'time-list-' }), content = 'I chose A for the synthetic project.';
  const namespace = { ownerId: 'time-list-test', scope: 'personal', projectId: null };
  const path = join(workspace.path, 'memory.sqlite');
  const core = openMemoryCore({ path, decisionReview: 'required-v1',
    model: { ...rationaleModel(), extract: () => ({ items: [{ content, kind: 'decision', confidence: 0.8, sourceIndices: [0] }] }) } });
  workspace.defer(() => core.close());
  // A reader opened without decision review must agree in both states.
  const plain = openMemoryCore({ path, model: rationaleModel() }); workspace.defer(() => plain.close());
  ok(await core.capture({ namespace, client: 'scripted', sessionId: 's', eventId: 'one', messages: [{ id: 'one', role: 'user', content }] }));
  const [memory] = ok(core.list({ namespace, reviewState: 'awaiting' })).memories, range = windowNow();
  // Receipt time lists one row per receipt, so compare which memories appear.
  const ids = (reader, timeBasis) => [...new Set(ok(reader.listMemoriesByTime({ namespace, timeBasis, ...range })).items.map(item => item.memory.id))];

  const check = (expected, when) => { for (const reader of [core, plain]) for (const timeBasis of ['receipt', 'revision'])
    assert.deepEqual(ids(reader, timeBasis), expected, `${timeBasis} ${when} confirming`); };

  check([], 'before');
  ok(core.confirm({ namespace, memoryId: memory.id, expectedRevision: memory.revision, actionId: 'confirm',
    receipt: { client: 'person', sessionId: 'review', eventId: 'confirmed', role: 'user', excerpt: 'I confirm this decision.' } }));
  check([memory.id], 'after');
});

for (const currentness of ['current', 'historical']) test(`a ${currentness} memory leaves every time list once it awaits review`, t => {
  const f = contextFixture(t, { cards: true, coreOptions: { decisionReview: 'required-v1', model: { countTokens: () => 1 } } });
  const memory = f.admit('Synthetic memory for the time lists'), range = windowNow();
  const db = new DatabaseSync(f.path, { timeout: STORAGE_BUSY_TIMEOUT_MS }); f.workspace.defer(() => db.close());
  db.prepare("UPDATE memories SET currentness=?,kind='instruction' WHERE id=?").run(currentness, memory.id);
  const own = currentness === 'current' ? 'active' : 'historical';
  const check = expected => {
    for (const timeBasis of ['receipt', 'revision']) for (const states of [['active'], ['historical'], ['active', 'historical']]) {
      const ids = ok(f.core.listMemoriesByTime({ namespace: contextNs, timeBasis, states, ...range })).items.map(item => item.memory.id);
      assert.deepEqual(ids, expected && states.includes(own) ? [memory.id] : [], `${timeBasis} ${states}`);
    }
  };
  check(true);
  db.prepare("UPDATE memories SET review_state='awaiting' WHERE id=?").run(memory.id);
  check(false);
});

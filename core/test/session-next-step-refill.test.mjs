import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { assembleSessionContext, contextInput, contextQuery } from '../session-context.mjs';
import { batch, draft, fixture, ns, ok, register } from '../testing/episode-helpers.mjs';

const groups = { nextSteps: true, procedural: false };
const retired = 'Review the retired draft';

// Publish oldest first. Keep an independent newest-first list for the reference.
function seed(f, count, withheld = () => false) {
  const candidates = [];
  for (let i = count - 1; i >= 0; i--) {
    const key = 'step-' + i, text = 'Evidence for ' + key;
    const input = batch(key, text, key), registered = register(f, input);
    const { commit, writer } = draft(f, registered, input);
    commit.result.nextStep.value = withheld(i) ? retired : 'Review ' + key;
    f.runtime.commitEpisodeDraft(ns, commit);
    const { episodeId } = registered;
    f.runtime.releaseEpisodeWriter(ns, { episodeId, token: writer.token });
    const row = f.db.prepare('SELECT revision,record FROM session_episodes WHERE id=?').get(episodeId);
    const { nextStep } = JSON.parse(row.record);
    const [{ sourceId, digest }] = nextStep.anchors;
    candidates.unshift({ episodeId, revision: row.revision, client: input.client, nextStep,
      semanticSupport: 'unassessed', sources: [{ id: sourceId, digest, role: 'user', text, truncated: false }] });
  }
  return candidates;
}

function linkMemory(f, episodeId, state, deleted = false) {
  const { memory } = ok(f.core.admit({ namespace: ns, memory: { kind: 'decision', content: 'Decision ' + episodeId },
    receipts: [{ client: 'synthetic', sessionId: 'review', eventId: episodeId, role: 'user', excerpt: 'Evidence' }] }));
  f.db.prepare('UPDATE memories SET review_state=?,deleted=?,content=CASE WHEN ? THEN NULL ELSE content END WHERE id=?')
    .run(state, +deleted, +deleted, memory.id);
  f.db.prepare('INSERT INTO episode_memory_links VALUES(?,?,?,?,?,?)')
    .run('link-' + episodeId, episodeId, memory.id, episodeId, memory.revision, '[]');
}

test('next-step ancestry matches the hidden view across cycles, branches, deep paths and scopes', t => {
  const f = fixture(t), ids = seed(f, 40).map(item => item.episodeId);
  const project = { ...ns, projectId: 'other' }, personal = { ...ns, scope: 'personal', projectId: '' };
  for (const [scope, i] of [[project, 18], [personal, 20]]) {
    f.db.prepare('UPDATE session_episodes SET scope=?,project_id=? WHERE id IN (?,?)')
      .run(scope.scope, scope.projectId, ids[i], ids[i + 1]);
  }
  const edge = (child, parent) => f.db.prepare(`INSERT INTO episode_sources
    SELECT ?,?,episode_id,event_id,message_id,digest,role,text,truncated,ordinal
    FROM episode_sources WHERE episode_id=? AND origin_episode_id=episode_id`)
    .run('edge-' + child + '-' + parent, ids[child], ids[parent]);
  for (let i = 0; i < 12; i++) edge(i, i + 1);
  edge(12, 11);
  edge(13, 14); edge(14, 13);
  edge(13, 15); edge(14, 16);
  edge(17, 13); edge(17, 0);
  edge(22, 18); edge(23, 20);
  linkMemory(f, ids[12], 'awaiting');
  linkMemory(f, ids[15], 'awaiting', true);
  linkMemory(f, ids[16], 'confirmed');
  linkMemory(f, ids[18], 'awaiting');
  linkMemory(f, ids[20], 'none');

  function compare() {
    const hidden = new Set(f.db.prepare('SELECT id FROM review_hidden_episodes').all().map(row => row.id));
    for (const scope of [ns, project, personal]) {
      const { sql, params } = contextQuery(scope, 'nextSteps');
      const all = f.db.prepare(`SELECT id FROM session_episodes WHERE owner_id=? AND scope=? AND project_id=?
        ORDER BY json_extract(record,'$.nextStep.receiptOrdinal') DESC,id`).all(scope.ownerId, scope.scope, scope.projectId);
      const visible = all.filter(row => !hidden.has(row.id)).map(row => row.id);
      for (let offset = 0; offset <= visible.length; offset += 13) {
        const page = f.db.prepare(sql + ' OFFSET ?').all(...params, offset);
        assert.deepEqual(page.map(row => row.id), visible.slice(offset, offset + 13));
      }
    }
    return ids.flatMap((id, i) => hidden.has(id) ? [i] : []);
  }
  const chain = Array.from({ length: 13 }, (_, i) => i);
  assert.deepEqual(compare(), [...chain, 17, 18, 22]);
  // Join the previously visible cycle to the hidden chain through a second origin.
  edge(14, 11);
  assert.deepEqual(compare(), [...chain, 13, 14, 17, 18, 22]);
});

test('next-step plan probes episode_source_page in the recursive step without the hidden view', t => {
  const f = fixture(t);
  linkMemory(f, seed(f, 2)[0].episodeId, 'awaiting');
  // Omit marker projections so their own source lookups cannot satisfy this check.
  const { sql, params } = contextQuery(ns, 'nextSteps');
  const plan = f.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params);
  assert.doesNotMatch(sql, /review_hidden_episodes/i);
  const recursive = plan.find(row => row.detail === 'RECURSIVE STEP');
  assert.ok(recursive);
  assert.ok(plan.some(row => row.parent === recursive.id && /SEARCH .*episode_source_page \(episode_id=\?\)/.test(row.detail)));
});

function retire(f) {
  const { memory } = ok(f.core.admit({ namespace: ns, memory: { content: retired, kind: 'fact' },
    receipts: [{ client: 'synthetic', sessionId: 'review', eventId: 'draft', role: 'user', excerpt: 'Independent evidence' }] }));
  ok(f.core.forget({ namespace: ns, memoryId: memory.id, expectedRevision: memory.revision }));
}

function check(f, expected, exhausted = false) {
  const snapshot = f.runtime.sessionContextSnapshot(ns, groups);
  assert.deepEqual(snapshot.groups.nextSteps, {
    identities: expected.map(({ episodeId, revision }) => ({ id: episodeId, revision })),
    items: expected.slice(0, 12), ...(exhausted ? { budget_exhausted: true } : {}),
  });
  assert.deepEqual(f.runtime.sessionContextSnapshot(ns, groups, snapshot), snapshot);
  const result = assembleSessionContext({ runtime: f.runtime, model: { countTokens: () => 1 }, ns,
    config: contextInput({ groups }) });
  const items = expected.slice(0, 1);
  assert.deepEqual(result.groups.nextSteps, { enabled: true, returned: items.length, complete: !exhausted,
    budget_exhausted: exhausted, status: exhausted ? 'budget_exhausted' : 'complete', items });
}

test('the intended two-pass bound omits a step after three withheld pages and reports budget exhaustion', t => {
  const f = fixture(t), candidates = seed(f, 40, i => i < 39);
  retire(f);
  assert.deepEqual(candidates.filter(item => item.nextStep.text !== retired), [candidates[39]]);
  const offsets = [], { all } = StatementSync.prototype;
  t.mock.method(StatementSync.prototype, 'all', function (...args) {
    if (this.sourceSQL.includes('episode_open_step_read')) offsets.push(this.sourceSQL.includes('OFFSET') ? args.at(-1) : 0);
    return all.apply(this, args);
  });
  check(f, [], true);
  // Direct read and reread, then both snapshots inside assembly.
  assert.deepEqual(offsets, [0, 13, 0, 13, 0, 13, 0, 13]);
  const partial = fixture(t), mixed = seed(partial, 27, i => i !== 14 && i !== 26);
  retire(partial);
  check(partial, [mixed[14]], true);
});

test('zero or one refill preserves the uncapped identities, items and complete status', t => {
  for (const [count, withheld] of [[15, 0], [26, 13], [16, 13], [13, 13]]) {
    const f = fixture(t), candidates = seed(f, count, i => i < withheld);
    retire(f);
    // The original loop keeps scanning until 13 survivors or end of input.
    const reference = candidates.filter(item => item.nextStep.text !== retired).slice(0, 13);
    check(f, reference);
  }
});

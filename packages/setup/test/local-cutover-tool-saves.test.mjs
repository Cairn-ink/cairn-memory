// Someone who forgot and corrected a memory with the previous engine, and then upgrades, can go on using the
// memory tools: save a memory, correct one, and see where one came from. What they forgot stays refused.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { runDaemonCommand } from '../../../adapters/mcp/local-daemon-liveness.mjs';
import { openMemoryCore } from '../../../core/index.mjs';
import { claude, confirm, launch, legacyFixture, linux, operator, prepare, readJSON, tool } from './local-cutover-fix-support.mjs';

const forgotten = 'The harbour office moves to the third floor in May.';
const corrected = 'The library closes on Mondays.';
const kept = 'The ferry leaves at nine.';

/** What the memory tools of the previous engine did. */
async function previousEngine(f) {
  const namespace = { ownerId: readJSON(join(f.root, 'installation.json')).ownerId, scope: 'personal', projectId: null };
  const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
  const receipt = excerpt => ({ client: 'cairn-local-mcp', sessionId: 'explicit-tool', eventId: randomUUID(), role: 'user', excerpt });
  const core = openMemoryCore({ path: f.database, raw: true, rawSearch: false });
  try {
    const save = content => ok(core.admit({ namespace, memory: { content, kind: 'fact' }, receipts: [receipt(content)] })).memory;
    const ferry = save(kept), office = save(forgotten), library = save(corrected);
    ok(core.forget({ namespace, memoryId: office.id, expectedRevision: office.revision }));
    const content = 'The library closes on Tuesdays.';
    ok(core.correct({ namespace, memoryId: library.id, expectedRevision: library.revision, kind: 'fact', content, receipt: receipt(content) }));
    return { ferry, library };
  } finally {
    await core.close();
  }
}

test('the memory tools keep working after an upgrade that carries a forget and a correction', linux, async t => {
  const f = await legacyFixture(t);
  /** One start of the server that the client would run, and one call. */
  function call(name, args) {
    const { command: node, args: [entry, ...vector] } = claude(f);
    const reply = launch(f, entry, vector, { node, input: tool(name, args) });
    assert.equal(reply.status, 0, reply.stderr);
    return JSON.parse(JSON.parse(reply.stdout.trim()).result.content[0].text);
  }
  const value = (name, args) => {
    const result = call(name, args);
    assert.equal(result.ok, true, name + ' ' + JSON.stringify(result));
    return result.value;
  };
  const save = content => value('remember_memory', { content }).memory;
  const seen = memoryId => value('inspect_memory', { memoryId });
  const receipts = memoryId => seen(memoryId).receipts.map(item => item.excerpt);

  const { ferry, library } = await previousEngine(f);
  operator(f, prepare);
  operator(f, confirm);

  const target = claude(f).args[2];
  assert.notEqual(target, f.database);
  let bakery;
  for (const [opening, content] of [['right after the upgrade', 'The bakery opens at seven.'], ['after a restart', 'My sister lives in Tainan.']]) {
    const saved = save(content);
    assert.deepEqual(receipts(saved.id), [content], opening);
    assert.ok(JSON.stringify(value('read_memory_context', { query: content, types: ['memory'], intent: 'current', deadlineMs: 5000 }).items).includes(content));
    bakery ??= saved;
    for (const content of [forgotten, corrected]) {
      assert.deepEqual(call('remember_memory', { content }).error, { code: 'memory_suppressed', retryable: false }, opening);
      assert.equal(call('correct_memory', { memoryId: saved.id, expectedRevision: saved.revision, content }).error?.code,
        'memory_suppressed', opening);
    }
    assert.equal(await runDaemonCommand(['stop', '--db', target], { write() {} }), 0);
  }
  assert.deepEqual(receipts(ferry.id), [kept]);
  for (const [memoryId, content] of [[bakery.id, 'The bakery opens at eight.'], [ferry.id, 'The ferry leaves at ten.'],
    [library.id, 'The library closes on Fridays.']]) {
    const { memory } = value('correct_memory', { memoryId, expectedRevision: seen(memoryId).memory.revision, content });
    assert.equal(memory.content, content);
    assert.ok(receipts(memoryId).includes(content));
  }
  const { revision } = seen(ferry.id).memory;
  assert.equal(value('forget_memory', { memoryId: ferry.id, expectedRevision: revision }).forgotten, true);
  assert.equal(call('remember_memory', { content: 'The ferry leaves at ten.' }).error?.code, 'memory_suppressed');
  for (const text of ['harbour', 'Mondays', 'ferry']) assert.ok(!JSON.stringify(value('read_memory_context',
    { query: text, types: ['memory'], intent: 'current', deadlineMs: 5000 }).items).includes(text), text);
});

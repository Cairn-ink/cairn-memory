import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { captureDiagnostics, showCapture, captureStatus } from '../lib/local-capture.mjs';
import { messages, translator } from '../lib/messages.mjs';

const warnings = {
  local_capture_consecutive_work_limits: {
    en: 'Capture is stuck at the same point in one conversation ({count} tries in a row); it will keep retrying.',
    zh: '有一段對話的擷取連續 {count} 次卡在同一個地方，會繼續重試。',
  },
  local_capture_blocked_record_limit_sessions: {
    en: 'Capture stopped for {count} conversation(s) that hit data over the size limit; other conversations are not affected.',
    zh: '有 {count} 段對話碰到超過大小上限的資料，已停止記錄這幾段對話；其他對話不受影響。',
  },
};

for (const [key, locales] of Object.entries(warnings)) test('F10 literal translations for ' + key, () => {
  for (const [lang, literal] of Object.entries(locales)) {
    assert.ok(Object.hasOwn(messages, key));
    assert.ok(Object.hasOwn(messages[key], lang));
    assert.equal(messages[key][lang], literal);
    assert.equal(translator(lang)(key, { count: 7 }), literal.replace('{count}', '7'));
  }
});

test('status reports only a repeated work limit at the current private cursor', async t => {
  const root = await mkdtemp(join(tmpdir(), 'synthetic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'capture', 'claude', 'state', 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const save = (name, value) => writeFile(name, JSON.stringify(value), { mode: 0o600 });
  await save(join(root, 'capture-settings.json'), { version: 1, clients: { claude: {
    enabled: true, noticed: true, engineId: '0.6.7-aaaaaaaaaaaa', node: join(root, 'missing'),
  } } });
  const sessionKey = 'b'.repeat(64), sourceIdentity = 'c'.repeat(64);
  const path = join(directory, sessionKey + '.work-limit.json');
  await save(join(directory, sessionKey + '.json'), { version: 'local-raw-cursor-v1', sessionKey,
    source: { identity: sourceIdentity, anchor: { start: 0, end: 0, commitment: 'a'.repeat(64) } }, offset: 0, rearmRevision: 1 });
  const diagnostic = { consecutiveWorkLimits: 3, sourceIdentity, offset: 0, rearmRevision: 1 };
  async function check(count) {
    for (const lang of ['en', 'zh']) {
      const output = [], translate = translator(lang);
      await captureStatus(root, 'claude', { t: translate, write: line => output.push(line) });
      const base = translate('local_capture_status', { client: 'Claude Code', state: 'blocked', reason: 'child_unavailable' });
      assert.deepEqual(output, [base + (count ? ' ' + warnings.local_capture_consecutive_work_limits[lang].replace('{count}', String(count)) : '')]);
    }
  }
  await check();
  for (const changes of [{ consecutiveWorkLimits: 2 }, { offset: 1 }, { rearmRevision: 2 }, { sourceIdentity: 'd'.repeat(64) }]) {
    await save(path, { ...diagnostic, ...changes });
    await check();
  }
  for (const count of [3, 4]) {
    await save(path, { ...diagnostic, consecutiveWorkLimits: count });
    await check(count);
  }
  await chmod(path, 0o644);
  await check();
});

test('F5 only private current session blocks contribute to the active client warning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'synthetic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = join(root, 'capture', 'codex'), directory = join(client, 'state', 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const key = Buffer.alloc(32, 1);
  await writeFile(join(client, 'identity.key'), key.toString('hex') + '\n', { mode: 0o600 });
  const source = { identity: 'a'.repeat(64), anchor: { start: 0, end: 42, commitment: 'b'.repeat(64) } };
  const marker = createHmac('sha256', key).update(JSON.stringify(['local-raw-worker-v1', 'record-limit-block',
    [source.identity, source.anchor.commitment, 42, 1]])).digest('hex');
  async function session(id, changes = {}, mode = 0o600) {
    const sessionKey = id.repeat(64);
    await writeFile(join(directory, sessionKey + '.json'), JSON.stringify({ version: 'local-raw-cursor-v1',
      sessionKey, source, offset: 42, rearmRevision: 1, blockedReason: 'record_limit', ...changes }), { mode: 0o600 });
    await writeFile(join(directory, sessionKey + '.record-limit-block'), marker, { mode });
  }
  await session('1', { offset: 43 });
  await session('2', { blockedReason: null });
  await session('3', { rearmRevision: 2 });
  await session('4', { source: { ...source, identity: 'c'.repeat(64) } });
  await session('5', {}, 0o644);
  await session('6', { source: { ...source, anchor: { ...source.anchor, commitment: 'd'.repeat(64) } } });
  for (const count of [0, 1, 2]) {
    if (count) await session(String(6 + count));
    const diagnostics = await captureDiagnostics(root, 'codex');
    assert.equal(diagnostics[2] ?? 0, count);
    for (const lang of ['en', 'zh']) {
      const lines = [], translate = translator(lang);
      showCapture('codex', { status: 'active', qualification: { status: 'qualified' } },
        { t: translate, write: line => lines.push(line), platform: 'linux' }, ...diagnostics);
      const base = translate('local_capture_status', { client: 'Codex', state: 'on', reason: 'on' });
      assert.equal(lines[0], base + (count ? ' ' + warnings.local_capture_blocked_record_limit_sessions[lang]
        .replace('{count}', String(count)) : ''));
    }
  }
  await chmod(join(client, 'identity.key'), 0o644);
  assert.equal((await captureDiagnostics(root, 'codex'))[2], 0);
});

for (const [name, corrupt] of [
  ['end', cursor => { cursor.source.anchor.end = 1; }],
  ['start', cursor => { cursor.source.anchor.start = 1; }],
  ['revision', cursor => { cursor.rearmRevision = null; }],
]) test('F5 rejects malformed ' + name + ' for both warnings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'synthetic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = join(root, 'capture', 'codex'), directory = join(client, 'state', 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const key = Buffer.alloc(32, 1), sessionKey = 'a'.repeat(64);
  const save = (suffix, text) => writeFile(join(directory, sessionKey + suffix), text, { mode: 0o600 });
  await writeFile(join(client, 'identity.key'), key.toString('hex'), { mode: 0o600 });
  const source = { identity: 'b'.repeat(64), anchor: { start: 0, end: 42, commitment: 'c'.repeat(64) } };
  const cursor = { version: 'local-raw-cursor-v1', sessionKey, source, offset: 42, blockedReason: 'record_limit' };
  await save('.record-limit-block', createHmac('sha256', key).update(JSON.stringify(['local-raw-worker-v1',
    'record-limit-block', [source.identity, source.anchor.commitment, 42, 0]])).digest('hex'));
  await save('.work-limit.json', JSON.stringify({ consecutiveWorkLimits: 3, sourceIdentity: source.identity,
    offset: 42, rearmRevision: 0 }));
  async function warningsForPosition() {
    const values = [];
    for (const blockedReason of ['record_limit', null]) {
      await save('.json', JSON.stringify({ ...cursor, blockedReason }));
      values.push(await captureDiagnostics(root, 'codex'));
    }
    return values;
  }
  assert.deepEqual(await warningsForPosition(), [[0, 0, 1], [0, 3, 0]]);
  corrupt(cursor);
  assert.deepEqual(await warningsForPosition(), [[0, 0, 0], [0, 0, 0]]);
});

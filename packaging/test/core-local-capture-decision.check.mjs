import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withWriteObserver } from '../../integrations/client/private-state.mjs';
import { confirm, legacyFixture, linux, operator, prepare, readJSON } from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { runBoundCapture } from '../core-local/capture-hook.mjs';

const on = { enabled: true }, off = { enabled: false };
const document = (claude, codex = off) => ({ version: 1, clients: { claude, codex } });
const row = text => JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
  timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text }] } }) + '\n';

async function fixture(t) {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const home = join(f.root, 'capture', 'claude');
  const directory = join(home, readdirSync(home).find(name => name.startsWith('core-')));
  const binding = readJSON(join(directory, 'binding.json'));
  assert.equal(binding.phase, 'armed');
  const settings = join(f.root, 'capture-settings.json');
  function decide(value) {
    if (existsSync(settings)) unlinkSync(settings);
    if (value !== undefined) writeFileSync(settings, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  }
  const session = randomUUID(), transcript = join(f.sourceRoot, session + '.jsonl');
  writeFileSync(transcript, '', { mode: 0o600 });
  function fire(event = 'SessionStart', location = directory) {
    return runBoundCapture({ directory: location, executable: binding.executable, event, payload: {
      session_id: session, hook_event_name: event, transcript_path: transcript,
      ...(event === 'SessionStart' ? { source: 'startup' } : {}),
    } }, new AbortController().signal);
  }
  function rows() {
    const db = new DatabaseSync(binding.database, { readOnly: true });
    try { return db.prepare('SELECT content FROM cairn_raw_messages').all().map(r => JSON.parse(r.content)); }
    finally { db.close(); }
  }
  return { ...f, home, directory, decide, settings, fire, rows, transcript, binding };
}

function files(home) {
  return readdirSync(home, { recursive: true }).sort().flatMap(name => {
    const path = join(home, name), stat = lstatSync(path);
    return stat.isDirectory() ? [] : [[name, stat.ino, stat.mtimeMs, createHash('sha256').update(readFileSync(path)).digest('hex')]];
  });
}

test('an armed hook and installed status use the same tool decision', linux, async t => {
  const f = await fixture(t);
  for (const [name, value, expected] of [
    ['absent', undefined, true], ['other off', document(undefined), true],
    ['on', document(on), true], ['off', document(off, on), false],
    ['future fields', { ...document({ ...on, future: 1 }), future: true, clients: { ...document(on).clients, future: {} } }, true],
    ['broken', '{'], ['version', { ...document(on), version: 2 }], ['clients', { version: 1, clients: [] }],
    ['null', { version: 1, clients: null }], ['entry', document(null)], ['array', document([])],
    ['enabled', document({ enabled: 'yes' })], ['missing flag', document({})], ['permissions', document(on)],
    ['link', document(on)], ['large', JSON.stringify(document(on)) + ' '.repeat(65536)],
  ]) {
    f.decide(value);
    if (name === 'permissions') chmodSync(f.settings, 0o644);
    if (name === 'link') {
      const target = join(f.parent, 'link-target');
      writeFileSync(target, JSON.stringify(value), { mode: 0o600 });
      unlinkSync(f.settings);
      symlinkSync(target, f.settings);
    }
    const before = files(f.home);
    const outcome = await f.fire();
    assert.equal(outcome.status, expected ? 'ready' : 'disabled', name + JSON.stringify(outcome));
    if (!expected) assert.deepEqual(files(f.home), before, name);
    const status = operator(f, ['status']).replace(/\s+/gu, ' ');
    assert.equal(status.includes('cannot read ' + f.settings), expected === undefined, name + status);
    assert.equal(status.includes('Claude Code local capture: off'), expected === false, name + status);
  }
  assert.deepEqual(f.rows(), []);
});

test('all events leave files and rows alone when their tool is off', linux, async t => {
  const f = await fixture(t);
  appendFileSync(f.transcript, row('synthetic hidden text'));
  for (const client of ['claude-code', 'codex']) {
    if (client === 'codex') {
      // Use the same private store with a Codex authority. The decision must
      // precede format detection and the first host-specific operation.
      const home = join(f.root, 'capture', 'codex');
      renameSync(f.home, home);
      f.home = home;
      f.directory = join(home, 'core-' + f.binding.generation);
      const path = join(home, 'installation.json');
      const record = readJSON(path);
      record.request.client = client;
      record.request.installationDirectory = home;
      const text = JSON.stringify(record);
      writeFileSync(path, text);
      f.binding.legacyDigest = createHash('sha256').update(text).digest('hex');
      f.binding.authority.client = client;
      writeFileSync(join(f.directory, 'binding.json'), JSON.stringify(f.binding));
    }
    f.decide(client === 'codex' ? document(on, off) : document(off, on));
    const before = files(f.home);
    for (const event of ['SessionStart', 'Stop', 'PreCompact', ...(client === 'codex' ? ['UserPromptSubmit'] : [])]) {
      const result = await f.fire(event, f.directory);
      assert.equal(result.status, 'disabled', client + event + JSON.stringify(result));
      assert.deepEqual(files(f.home), before);
      assert.deepEqual(f.rows(), []);
    }
  }
});

test('turning off after admission finishes only the first record', linux, async t => {
  const f = await fixture(t);
  f.decide(document(on));
  assert.equal((await f.fire()).status, 'ready');
  const first = row('one');
  appendFileSync(f.transcript, first + row('two') + row('three'));
  let cursor, changed = false;
  await withWriteObserver(({ path }) => {
    if (path.endsWith('/used')) { changed = true; f.decide(document(off)); }
    if (/\/sessions\/[a-f0-9]{64}\.json$/u.test(path)) cursor = path;
  }, () => f.fire('Stop'));
  assert.ok(changed);
  assert.deepEqual(f.rows(), ['one']);
  assert.equal(readJSON(cursor).offset, Buffer.byteLength(first));
  assert.equal(readJSON(cursor).pending, null);
});

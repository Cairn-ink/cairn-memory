import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { initLocalRawStore } from '../../integrations/client/raw/local-setup-init.mjs';
import { createLocalRawSetup, setupLocalRaw } from '../../integrations/client/raw/local-setup.mjs';
import { installerFixture } from '../../packages/setup/test/daemon-installer-fixture.mjs';
import { runLocalCutover } from '../../packages/setup/lib/local-cutover.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 90_000 };
const out = join(createTestWorkspace({ after }).path, 'candidate');
let manifest;
before(() => {
  if (process.platform === 'linux') manifest = buildCoreLocalCandidate(out);
});

const lockStore = `
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync(process.argv[1]);
  // An ordinary WAL writer permits the read-only SessionStart probe.
  db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
  process.stdout.write('locked\\n');
  process.stdin.resume();
  process.stdin.once('end', () => {
    db.exec('COMMIT');
    db.close();
  });
`;

async function fixture(t) {
  const { path } = createTestWorkspace(t);
  const f = await installerFixture(t, { db: join(path, 'legacy.sqlite') });
  await f.setEngine("console.log(JSON.stringify(args[1] === 'stop' ? { still_running: 0 } : { daemons: [] }));");
  const app = join(f.root, 'engine', manifest.engineId, 'app', 'node_modules');
  await mkdir(app, { recursive: true, mode: 0o700 });
  execFileSync('tar', ['-xzf', join(out, manifest.archive.filename), '-C', app]);
  const packaged = join(app, manifest.package.name);
  await rename(join(app, 'package'), packaged);
  const executable = join(packaged, 'packaging/core-local/capture-cli.mjs');
  const { runBoundCapture } = await import(pathToFileURL(join(dirname(executable), 'capture-hook.mjs')).href);
  const installationDirectory = join(f.root, 'capture', 'claude');
  const sourceRoot = join(f.home, 'sources'), pluginRoot = join(f.home, 'support');
  const usageRoot = join(f.root, 'usage'), clientConfigPath = join(f.home, 'hooks.json');
  for (const dir of [dirname(installationDirectory), sourceRoot, pluginRoot, usageRoot]) await mkdir(dir, { mode: 0o700 });
  const transcript = join(sourceRoot, 'session.jsonl');
  await writeFile(clientConfigPath, '{}\n', { mode: 0o600 });
  const { ownerId } = JSON.parse(await readFile(join(f.root, 'installation.json')));
  assert.equal((await initLocalRawStore({ databasePath: f.database })).status, 'initialized');
  const prepared = await setupLocalRaw({ version: 'local-raw-setup-request-v1', installationDirectory,
    databasePath: f.database, namespace: { ownerId, scope: 'personal', projectId: null }, client: 'claude-code',
    sourceRoot, clientConfigPath, usageRoot, installation: { pluginRoot }, rawMode: 'local-plain-v1',
    rawCapBytes: 1_000_000, dailyCap: 20, providerApiKeyEnv: 'OPENAI_API_KEY', plaintextRawConsent: true,
    foregroundConsent: true, interpretationConsent: false });
  assert.equal(prepared.status, 'prepared');
  assert.equal((await createLocalRawSetup({ installationDirectory }).activate()).status, 'active');
  const options = { root: f.root, manifest, env: f.env, captureClient: 'claude' };
  await runLocalCutover({ ...options, action: 'prepare' });
  const { targetPath, generation } = await runLocalCutover({ ...options, action: 'activate-capture' });
  const directory = join(installationDirectory, 'core-' + generation);
  const sessionId = randomUUID();
  const { withWriteObserver } = await import(pathToFileURL(join(packaged, 'integrations/client/private-state.mjs')).href);
  const records = new Map();
  function observe({ path }) {
    const match = /\/(starts|sessions)\/[a-f0-9]{64}(\.attempt)?\.json$/u.exec(path);
    if (match) records.set(match[1] + (match[2] ?? ''), path);
  }
  const hook = (event, source, path = transcript) => withWriteObserver(observe, () =>
    runBoundCapture({ directory, event, executable, payload: {
      hook_event_name: event, session_id: sessionId, transcript_path: path,
      ...(source === undefined ? {} : { source }),
    } }, new AbortController().signal));
  function record(name) {
    assert.ok(records.has(name), 'expected a durable write to ' + name);
    return records.get(name);
  }
  const recorded = name => records.get(name);
  const cursor = async () => JSON.parse(await readFile(record('sessions')));
  async function forget() {
    const { openStorage } = await import(pathToFileURL(join(dirname(executable), 'adapter-slot.mjs')).href);
    const { wireSessionId } = await cursor();
    const runtime = await openStorage(targetPath);
    try {
      const { raw, uow } = runtime.storage;
      const result = await uow.run(ownerId, { pauseLock: true }, tx =>
        raw.deleteConversation(tx, { owner: ownerId, namespace: 'personal\0' },
          { client: 'claude-code', sessionId: wireSessionId }));
      assert.equal(result.rawDeleted, 2);
    } finally { await runtime.close(); }
    assert.equal((await hook('Stop')).reason, 'capture_evidence_closed');
  }
  return { hook, targetPath, transcript, sourceRoot, cursor, record, recorded, forget };
}

function conversation() {
  const canary = 'Copied violet observatory ' + randomUUID();
  const later = 'New amber telescope ' + randomUUID();
  const row = (type, uuid, text) => JSON.stringify({
    type, uuid, timestamp: new Date().toISOString(), ...(type === 'user' ? { promptSource: 'typed' } : {}),
    message: { role: type, content: [{ type: 'text', text }] },
  }) + '\n';
  const prefix = row('user', '11111111-1111-4111-8111-111111111111', canary) +
    row('assistant', '22222222-2222-4222-8222-222222222222', 'Recorded ' + canary);
  return { canary, later, prefix, turn: row('user', '33333333-3333-4333-8333-333333333333', later) };
}

function inspectStore(f, phrase) {
  const db = new DatabaseSync(f.targetPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name);
    for (const name of ['cairn_capture_claims', 'cairn_capture_outbox', 'cairn_raw_messages']) assert.ok(tables.includes(name));
    let hits = 0;
    for (const name of tables) {
      const query = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
      query.setReadBigInts(true);
      for (const row of query.iterate()) {
        if (Object.values(row).some(value => typeof value === 'string' ? value.includes(phrase)
          : value instanceof Uint8Array && Buffer.from(value).includes(phrase))) hits++;
      }
    }
    const raw = db.prepare('SELECT content FROM cairn_raw_messages').all().map(row => JSON.parse(row.content));
    const fences = db.prepare('SELECT count(*) AS n FROM cairn_raw_fences').get().n;
    return { hits, raw, fences };
  } finally { db.close(); }
}

async function checkCapture(f, zero, data = conversation()) {
  const { prefix, turn, canary, later } = data;
  await writeFile(f.transcript, prefix, { mode: 0o600 });
  const first = await f.hook('Stop');
  const store = inspectStore(f, canary);
  assert.equal(store.fences, 0);
  if (zero) {
    assert.ok(store.raw.includes(canary), 'the first user turn must be captured');
    assert.ok(store.hits > 0);
  } else {
    assert.equal(store.hits, 0, 'copied canary must be absent from every SQLite table');
    assert.deepEqual(store.raw, []);
  }
  assert.deepEqual(first, { status: zero ? 'progress' : 'ready' });
  const cursor = await f.cursor();
  assert.equal(cursor.offset, Buffer.byteLength(prefix));
  assert.equal(cursor.issuedOrdinal, zero ? 2 : 0);
  assert.deepEqual(cursor.selection, { ownSkillTurn: !zero, awaitingUserBoundary: !zero });
  await appendFile(f.transcript, turn);
  assert.deepEqual(await f.hook('Stop'), { status: 'progress' });
  const after = inspectStore(f, canary);
  assert.ok(after.raw.includes(later));
  if (!zero) assert.equal(after.hits, 0);
}

for (const [name, source, zero] of [
  ['startup', 'startup', true], ['clear', 'clear', true], ['fork', 'fork', false], ['resume', 'resume', false],
  ['missing', undefined, false], ['unknown', 'teleport', false], ['compact', 'compact', false],
  ['null', null, false], ['case mismatch', 'Startup', false],
]) {
  test('absent transcript at SessionStart: ' + name, linux, async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.hook('SessionStart', source), { status: 'ready' });
    await checkCapture(f, zero);
  });
}

test('absent transcript at SessionStart: non-string source is refused', linux, async t => {
  const f = await fixture(t), { prefix, canary } = conversation();
  assert.deepEqual(await f.hook('SessionStart', ['startup']), { status: 'blocked', reason: 'event_refused' });
  await writeFile(f.transcript, prefix, { mode: 0o600 });
  assert.deepEqual(await f.hook('Stop'), { status: 'blocked', reason: 'state_invalid' });
  const store = inspectStore(f, canary);
  assert.equal(store.hits, 0, 'a refused start must not permit reading from the beginning');
  assert.deepEqual(store.raw, []);
});

for (const source of ['fork', undefined]) {
  test('fresh store after forgetting the parent: ' + (source ?? 'missing'), linux, async t => {
    const parent = await fixture(t), data = conversation();
    assert.deepEqual(await parent.hook('SessionStart', 'startup'), { status: 'ready' });
    await writeFile(parent.transcript, data.prefix, { mode: 0o600 });
    assert.deepEqual(await parent.hook('Stop'), { status: 'progress' });
    assert.ok(inspectStore(parent, data.canary).raw.includes(data.canary));
    await parent.forget();
    const forgotten = inspectStore(parent, data.canary);
    assert.equal(forgotten.fences, 1);
    assert.deepEqual(forgotten.raw, []);
    const child = await fixture(t);
    assert.deepEqual(await child.hook('SessionStart', source), { status: 'ready' });
    await checkCapture(child, false, data);
  });
}

async function busyStart(f, source) {
  const writer = spawn(process.execPath, ['--input-type=module', '-e', lockStore, f.targetPath]);
  const closed = once(writer, 'close');
  writer.stdin.on('error', () => {});
  const lines = createInterface({ input: writer.stdout });
  try {
    const [locked] = await Promise.race([once(lines, 'line'), closed]);
    assert.equal(locked, 'locked');
    const result = await f.hook('SessionStart', source);
    assert.equal(result.status, 'blocked');
    assert.ok(['storage_busy', 'ERR_SQLITE_ERROR'].includes(result.reason), JSON.stringify(result));
    // A busy start never earns a zero-start: an end-of-file record exists in one of the two slots.
    const written = await Promise.all(['starts', 'starts.attempt'].map(name => f.recorded(name)).filter(Boolean)
      .map(async path => JSON.parse(await readFile(path))));
    assert.ok(written.some(item => item.kind === 'eof' && /^local-raw-start(-attempt)?-v2$/u.test(item.version)), JSON.stringify(written));
  } finally {
    lines.close();
    writer.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
}

for (const source of ['fork', 'startup']) {
  test('busy SessionStart: ' + source + ' starts at end of file', linux, async t => {
    const f = await fixture(t);
    await busyStart(f, source);
    await checkCapture(f, false);
  });
}

for (const kind of ['marker', 'fresh', 'present', 'fresh in marker slot']) {
  test('legacy start record: ' + kind, linux, async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
    const path = f.record('starts');
    const { authority, source, version } = JSON.parse(await readFile(path));
    assert.equal(version, 'local-raw-start-v2');
    const old = kind === 'marker' ? { version: 'local-raw-start-v1', authority, source }
      : { version: 'local-raw-start-attempt-v1', authority, source, kind: kind === 'present' ? kind : 'fresh' };
    await writeFile(path, JSON.stringify(old));
    if (kind === 'fresh' || kind === 'present') await rename(path, path.replace(/\.json$/u, '.attempt.json'));
    await checkCapture(f, false);
  });
}

for (const slot of ['marker', 'attempt']) {
  test('legacy start record from another authority: ' + slot, linux, async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
    const path = f.record('starts');
    const { source } = JSON.parse(await readFile(path));
    const authority = 'f'.repeat(64);
    if (slot === 'marker') await writeFile(path, JSON.stringify({ version: 'local-raw-start-v1', authority, source }));
    else await writeFile(path.replace(/\.json$/u, '.attempt.json'),
      JSON.stringify({ version: 'local-raw-start-attempt-v1', authority, source, kind: 'fresh' }), { mode: 0o600 });
    assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
    await checkCapture(f, false);
  });
}

test('two transcript paths for one session key never turn an end-of-file start into zero-start', linux, async t => {
  const f = await fixture(t);
  const other = join(f.sourceRoot, 'other.jsonl');
  assert.deepEqual(await f.hook('SessionStart', 'fork'), { status: 'ready' });
  const path = f.record('starts'), before = await readFile(path);
  assert.equal(JSON.parse(before).kind, 'eof');
  assert.deepEqual(await f.hook('Stop', undefined, other), { status: 'ready' });
  assert.deepEqual(await f.hook('SessionStart', 'resume', other), { status: 'ready' });
  assert.deepEqual(await readFile(path), before, 'a record for another path must not replace this one');
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  assert.deepEqual(await readFile(path), before);
  await checkCapture(f, false);
});

for (const event of ['Stop', 'PreCompact']) {
  test(event + ' cannot overwrite a startup marker while absent', linux, async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
    const path = f.record('starts'), before = await readFile(path);
    assert.deepEqual(await f.hook(event), { status: 'ready' });
    assert.deepEqual(await readFile(path), before);
    await checkCapture(f, true);
  });

  test(event + ' while absent establishes EOF without SessionStart', linux, async t => {
    const f = await fixture(t);
    assert.deepEqual(await f.hook(event, 'startup'), { status: 'ready' });
    assert.equal(JSON.parse(await readFile(f.record('starts'))).kind, 'eof');
    await checkCapture(f, false);
  });
}

test('fork replaces startup and clear cannot upgrade EOF', linux, async t => {
  const f = await fixture(t);
  for (const source of ['startup', 'fork', 'clear']) {
    assert.deepEqual(await f.hook('SessionStart', source), { status: 'ready' });
  }
  await checkCapture(f, false);
});

test('a busy fork tightens a startup marker even after another startup', linux, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  await busyStart(f, 'fork');
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  await checkCapture(f, false);
});

test('a present partial transcript revokes zero-start until the complete boundary', linux, async t => {
  const f = await fixture(t), data = conversation();
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  await writeFile(f.transcript, data.prefix.trimEnd(), { mode: 0o600 });
  const waiting = { status: 'waiting', reason: 'partial_record' };
  assert.deepEqual(await f.hook('SessionStart', 'startup'), waiting);
  assert.deepEqual(await f.hook('Stop'), waiting);
  assert.equal(inspectStore(f, data.canary).hits, 0);
  await checkCapture(f, false, data);
});

test('a fork start that cannot open its transcript still records an end-of-file start', linux, async t => {
  const f = await fixture(t), data = conversation();
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  await writeFile(f.transcript, data.prefix, { mode: 0o200 });
  assert.equal((await f.hook('SessionStart', 'fork')).status, 'blocked');
  await chmod(f.transcript, 0o600);
  await checkCapture(f, false, data);
});

test('a missing transcript leaves an existing cursor blocked and unchanged', linux, async t => {
  const f = await fixture(t), { prefix } = conversation();
  assert.deepEqual(await f.hook('SessionStart', 'startup'), { status: 'ready' });
  await writeFile(f.transcript, prefix, { mode: 0o600 });
  assert.deepEqual(await f.hook('Stop'), { status: 'progress' });
  const before = await readFile(f.record('sessions'));
  await unlink(f.transcript);
  for (const event of ['Stop', 'PreCompact']) {
    assert.deepEqual(await f.hook(event), { status: 'blocked', reason: 'ENOENT' });
    assert.deepEqual(await readFile(f.record('sessions')), before);
  }
});

test('fork baselines every complete turn already present at the first Stop', linux, async t => {
  const f = await fixture(t), { prefix, turn, canary, later } = conversation();
  assert.deepEqual(await f.hook('SessionStart', 'fork'), { status: 'ready' });
  await writeFile(f.transcript, prefix + turn, { mode: 0o600 });
  assert.deepEqual(await f.hook('Stop'), { status: 'ready' });
  assert.equal((await f.cursor()).offset, Buffer.byteLength(prefix + turn));
  assert.equal(inspectStore(f, canary).hits, 0);
  assert.equal(inspectStore(f, later).hits, 0);
});

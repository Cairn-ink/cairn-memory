import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { confirm, legacyFixture, linux, operator, prepare, readJSON } from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { runBoundCapture } from '../core-local/capture-hook.mjs';
import { loadIdentity } from '../core-local/capture-state.mjs';
import { cursorSource, openWorkerSource, sourceBudget, verifyCursorSource } from '../core-local/capture-source.mjs';

const row = (type, text) => JSON.stringify({ type, uuid: randomUUID(), ...(type === 'user' && { promptSource: 'typed' }),
  timestamp: new Date().toISOString(), message: { role: type, content: [{ type: 'text', text }] } }) + '\n';
const phrase = name => name + ' ' + randomUUID();
const operation = { signal: new AbortController().signal, check() {}, remaining: () => 155_000 };

async function fixture(t) {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const home = join(f.root, 'capture', 'claude'), sessions = join(home, 'state/sessions'), conversations = [];
  const directory = join(home, readdirSync(home).find(name => name.startsWith('core-'))), bindingPath = join(directory, 'binding.json');
  const { database, executable, authority } = readJSON(bindingPath), settings = join(f.root, 'capture-settings.json');
  let disk = String(lstatSync(f.sourceRoot).dev);

  function conversation(before = '') {
    const sessionId = randomUUID(), sourcePath = join(f.sourceRoot, sessionId + '.jsonl');
    writeFileSync(sourcePath, before, { mode: 0o600 });
    const talk = { sessionId, sourcePath, type: (...texts) => appendFileSync(sourcePath, texts.map(text => row('user', text)).join('')),
      hook: (event = 'Stop', source) => runBoundCapture({ directory, executable, event, payload: { session_id: sessionId,
        hook_event_name: event, transcript_path: sourcePath, ...(source && { source }) } }, operation.signal),
      identity: () => loadIdentity({ authority, stateRoot: join(home, 'state'), identityKeyPath: join(home, 'identity.key') }, { sessionId }, operation) };
    conversations.push(talk);
    return talk;
  }
  // A test cannot change the number of a disk. It changes the records: they look as if they were written under
  // another number, also the position of each conversation, which holds the number only in a digest.
  async function restart(number) {
    const binding = readJSON(bindingPath);
    writeFileSync(bindingPath, JSON.stringify({ ...binding, device: number, sourceIdentity: { ...binding.sourceIdentity, device: number } }));
    for (const { sourcePath, identity } of conversations) {
      const { key, sessionKey } = await identity(), { ino } = lstatSync(sourcePath);
      const digest = device => createHmac('sha256', key).update(JSON.stringify(['local-raw-worker-v1', 'source-file',
        [sessionKey, device, String(ino)]])).digest('hex');
      for (const path of files().filter(path => readFileSync(path, 'utf8').includes(digest(disk)))) {
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(digest(disk), digest(number)));
      }
    }
    disk = number;
  }
  const files = () => readdirSync(join(home, 'state'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  // Every table counts.
  function count(...phrases) {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name);
      return phrases.map(text => tables.reduce((total, name) => total + db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()
        .filter(values => Object.values(values).some(value => typeof value === 'string' ? value.includes(text) :
          value instanceof Uint8Array && Buffer.from(value).includes(text))).length, 0));
    } finally { db.close(); }
  }
  const messages = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare('SELECT content FROM cairn_raw_messages').all().map(({ content }) => JSON.parse(content).toString()); }
    finally { db.close(); }
  };
  async function store(work) {
    const { ownerId, scope, projectId } = authority.namespace, runtime = await openStorage(database);
    try {
      const { uow, raw } = runtime.storage;
      return await uow.run(ownerId, { pauseLock: true }, tx => work(raw, tx, { owner: ownerId, namespace: scope + '\0' + projectId }));
    } finally { await runtime.close(); }
  }
  const forget = async ({ identity }) => {
    const { wireSessionId } = await identity();
    return store((raw, tx, scope) => raw.deleteConversation(tx, scope, { client: authority.client, sessionId: wireSessionId }));
  };
  const decide = enabled => writeFileSync(settings, JSON.stringify({ version: 1, clients: { claude: { enabled } } }), { mode: 0o600 });
  return { ...f, sessions, bindingPath, database, conversation, restart, files, count, messages, forget, decide };
}
const contents = paths => Object.fromEntries(paths.map(path => [path, readFileSync(path, 'utf8')]));

test('conversations go on when the disk has another number after a restart, again and again', linux, async t => {
  const f = await fixture(t), old = phrase('Copper gate');
  const begun = f.conversation(), joined = f.conversation(row('user', old) + row('assistant', 'Seen: ' + old));
  const said = { begun: [], joined: [] };
  assert.equal((await begun.hook('SessionStart', 'startup')).status, 'ready');
  assert.equal((await joined.hook('SessionStart', 'resume')).status, 'ready');
  for (const number of [undefined, '7', '4294967296', '8']) {
    if (number) await f.restart(number);
    for (const [name, talk] of Object.entries({ begun, joined })) {
      if (number) assert.equal((await talk.hook('SessionStart', 'resume')).status, 'ready');
      said[name].push(phrase('Violet harbor'));
      talk.type(said[name].at(-1));
      assert.deepEqual(await talk.hook(), { status: 'progress' }, name + number);
    }
    const fresh = f.conversation(), text = phrase('Silver meadow');
    assert.equal((await fresh.hook('SessionStart', 'startup')).status, 'ready');
    fresh.type(text);
    assert.deepEqual(await fresh.hook(), { status: 'progress' });
    said[text] = [text];
    if (number) assert.equal(readJSON(f.bindingPath).sourceIdentity.device, number);
  }
  // Each message once, and nothing from before the conversation was joined.
  assert.deepEqual(f.messages().sort(), Object.values(said).flat().sort());
  assert.deepEqual(f.count(old), [0]);
});

test('after such a restart, a forgotten conversation and what was typed while saving was off stay out', linux, async t => {
  const f = await fixture(t), [before, off, after] = ['Violet harbor', 'Silver meadow', 'Amber lantern'].map(phrase);
  const kept = f.conversation(), forgotten = f.conversation(), quiet = f.conversation();
  for (const talk of [kept, forgotten, quiet]) {
    await talk.hook('SessionStart', 'startup');
    if (talk !== quiet) talk.type(before);
    if (talk !== quiet) assert.deepEqual(await talk.hook(), { status: 'progress' });
  }
  assert.equal((await f.forget(forgotten)).rawDeleted, 1);
  f.decide(false);
  await f.restart('7');
  quiet.type(off);
  forgotten.type(off);
  for (const talk of [quiet, forgotten]) assert.deepEqual(await talk.hook(), { status: 'disabled' });
  assert.deepEqual(f.count(off), [0]);
  f.decide(true);
  for (const source of ['resume', undefined]) {
    if (source) await forgotten.hook('SessionStart', source);
    forgotten.type(after);
    assert.equal((await forgotten.hook()).reason, 'capture_evidence_closed');
  }
  assert.deepEqual(f.count(off, after), [0, 0]);
  assert.deepEqual(f.messages(), [before]);
  kept.type(after);
  assert.deepEqual(await kept.hook(), { status: 'progress' });
  assert.deepEqual(f.messages().sort(), [before, after].sort());
});

test('a position that does not fit is refused and kept, so nothing is read from the beginning', linux, async t => {
  const f = await fixture(t), talk = f.conversation(), before = phrase('Violet harbor'), after = phrase('Amber lantern');
  await talk.hook('SessionStart', 'startup');
  talk.type(before);
  assert.deepEqual(await talk.hook(), { status: 'progress' });
  // The recorded number is replaced, and the positions are not.
  const binding = readJSON(f.bindingPath);
  writeFileSync(f.bindingPath, JSON.stringify({ ...binding, sourceIdentity: { ...binding.sourceIdentity, device: '7' } }));
  const files = f.files(), records = contents(files);
  talk.type(after);
  for (const event of ['Stop', 'SessionStart', 'Stop']) assert.equal((await talk.hook(event, 'resume')).reason, 'source_changed');
  assert.deepEqual(contents(files), records);
  assert.deepEqual(f.messages(), [before]);
});

test('another folder of conversations and another store are still noticed', linux, async t => {
  const f = await fixture(t), talk = f.conversation();
  await talk.hook('SessionStart', 'startup');
  await f.restart('7');
  renameSync(f.sourceRoot, f.sourceRoot + '.old');
  mkdirSync(f.sourceRoot, { mode: 0o700 });
  // The conversation is still the same file. Only the folder is another one.
  renameSync(join(f.sourceRoot + '.old', talk.sessionId + '.jsonl'), talk.sourcePath);
  talk.type(phrase('Violet harbor'));
  assert.equal((await talk.hook()).reason, 'source_changed');
  const copy = f.database + '.copy';
  copyFileSync(f.database, copy);
  renameSync(copy, f.database);
  assert.equal((await f.conversation(row('user', 'Synthetic')).hook('SessionStart', 'resume')).reason, 'authority_changed');
  assert.deepEqual(f.messages(), []);
});

test('only the disk of the conversations gets its recorded number', linux, async t => {
  const f = await fixture(t), talk = f.conversation(row('user', 'Synthetic')), identity = await talk.identity();
  const now = lstatSync(talk.sourcePath, { bigint: true }).dev;
  const open = disk => openWorkerSource({ sourcePath: talk.sourcePath, disk }, operation, sourceBudget(operation));
  const position = async disk => {
    const opened = await open(disk);
    try { return { offset: 0, pending: null, source: await cursorSource(identity, opened, 0) }; }
    finally { await opened.close(); }
  };
  const plain = await position(undefined);
  assert.deepEqual(await position({ current: now, recorded: String(now) }), plain);
  assert.deepEqual(await position({ current: now + 1n, recorded: '7' }), plain);
  const translated = await position({ current: now, recorded: '7' }), opened = await open({ current: now, recorded: '8' });
  assert.notDeepEqual(translated, plain);
  try { await assert.rejects(verifyCursorSource(identity, opened, translated), { reason: 'source_changed' }); }
  finally { await opened.close(); }
});

test('a disk that changes its number while one event reads the conversation is noticed', linux, async t => {
  const f = await fixture(t), { sourcePath } = f.conversation(row('user', 'Synthetic')), bytes = sourceBudget(operation);
  await (await openWorkerSource({ sourcePath }, operation, bytes)).close();
  await (await openWorkerSource({ sourcePath }, operation, bytes)).close();
  bytes.device += 1n;
  await assert.rejects(openWorkerSource({ sourcePath }, operation, bytes), { reason: 'source_changed' });
});

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { withWriteObserver } from '../../../integrations/client/private-state.mjs';
import { runLocalRawHook } from '../../../integrations/client/raw/local-hook.mjs';
import { keyed } from '../../../integrations/client/raw/local-worker-state.mjs';
import { upgradeLocalCardVectors } from '../lib/local-card-vector-upgrade.mjs';
import { captureTargetFor } from '../lib/local-cutover-journal.mjs';
import { readDescriptor, withLocalLock } from '../lib/local-descriptor.mjs';
import { readBundledCoreLocal } from '../lib/local-engine.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';
import { claude, codex, confirm, installer, launch, legacyFixture, linux, makeCapturePayload, operator, prepare, readJSON, setup, tool } from './local-cutover-fix-support.mjs';

// Linux can give a disk another device number each time the computer starts. A test cannot change the
// number of a disk, so it changes every record: they look as if they were written under the number 7.
const earlier = '7';
const uninstall = ['uninstall', '--local', '--yes'];
const sha = text => createHash('sha256').update(text).digest('hex');

function restart(root) {
  const disk = String(lstatSync(root).dev), changed = [], replaced = new Map();
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => join(entry.parentPath, entry.name)).filter(path => !path.startsWith(join(root, 'engine')));
  for (let more = true; more;) {
    more = false;
    for (const path of files) {
      const text = readFileSync(path, 'utf8');
      let next = text.replaceAll(new RegExp(`(\\\\?"(?:device|rootDevice)\\\\?": ?\\\\?")${disk}(?=\\\\?")`, 'gu'), `$1${earlier}`)
        .replaceAll(new RegExp(`"${disk}(:\\d+(?::\\d+)?")`, 'gu'), `"${earlier}$1`);
      // Some records hold the digest of another one.
      for (const [old, digest] of replaced) next = next.replaceAll(old, digest);
      if (next === text) continue;
      replaced.set(sha(text), sha(next));
      writeFileSync(path, next);
      changed.push(path.slice(root.length + 1));
      more = true;
    }
  }
  return new Set(changed);
}

function active(f) {
  const { migration: { cutover } } = readJSON(join(f.root, 'installation.json'));
  const directory = join(f.root, 'capture/claude');
  const name = existsSync(directory) && readdirSync(directory).find(name => name.startsWith('core-'));
  return { cutover, target: captureTargetFor(cutover.sourcePath, cutover.attemptId), maintenance: join(f.root, '.cutover-' + cutover.id),
    binding: () => readJSON(join(directory, name, 'binding.json')) };
}

function ask({ command: node, args: [entry, ...vector] }, f, name, args) {
  return launch(f, entry, vector, { node, input: tool(name, args) });
}
const save = (server, f, content) => {
  const result = ask(server, f, 'remember_memory', { content });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\\"ok\\":true/u);
};
const has = (server, f, query) => {
  const result = ask(server, f, 'find_memory_candidates', { query, intent: 'current', types: ['memory'] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(JSON.parse(result.stdout).result.content[0].text).value.items.length, 1, result.stdout);
};

test('after a restart with another disk number, both tools, status, setup and removal go on', linux, async t => {
  const f = await legacyFixture(t, { both: true, capture: true });
  operator(f, prepare);
  assert.match(operator(f, confirm), /Local cutover active/u);
  save(claude(f), f, 'The violet harbor opens at nine.');
  operator(f, ['daemon', 'stop', '--local']);
  const changed = restart(f.root), { binding, maintenance } = active(f), id = maintenance.slice(f.root.length + 1);
  for (const name of ['activation.json', 'launcher.json', 'retired-marker.json', 'claude.json']) assert.ok(changed.has(join(id, name)), name);
  assert.equal(binding().sourceIdentity.device, earlier);

  for (const server of [claude(f), await codex(f)]) has(server, f, 'violet harbor');
  save(await codex(f), f, 'The silver meadow closes at five.');
  assert.match(operator(f, ['status']), /Local cutover active/u);
  operator(f, setup);
  has(claude(f), f, 'silver meadow');
  operator(f, uninstall);
  operator(f, setup);
  has(claude(f), f, 'violet harbor');
  operator(f, ['config', '--local-capture', 'off']);
  // The positions of conversations are bound to this number. No command may replace it.
  assert.equal(binding().sourceIdentity.device, earlier);
});

test('a store that was replaced by a copy is still refused after such a restart', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  operator(f, ['daemon', 'stop', '--local']);
  restart(f.root);
  const { target } = active(f), copy = target + '.copy';
  copyFileSync(target, copy);
  renameSync(copy, target);
  const result = ask(claude(f), f, 'find_memory_candidates', { query: 'anything', intent: 'current', types: ['memory'] });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /daemon_active_store/u);
  for (const args of [['status'], setup]) operator(f, args, { code: 2 });
});

test('the previous engine is upgraded after such a restart, also between the two steps', linux, async t => {
  const f = await legacyFixture(t, { both: true, capture: true });
  const directory = join(f.root, 'capture/claude'), sessions = join(directory, 'state/sessions'), preparation = join(directory, 'host-profile.json.prepared.json');
  const saved = () => {
    const db = new DatabaseSync(f.database, { readOnly: true });
    try { return db.prepare('SELECT count(*) AS n FROM raw_messages').get().n; }
    finally { db.close(); }
  };
  const hook = (session, event, payload = JSON.parse(makeCapturePayload(f, session, event))) => runLocalRawHook({ installationDirectory: directory, event, payload });
  const begin = async () => {
    const session = randomUUID();
    assert.equal((await hook(session, 'SessionStart')).status, 'ready');
    assert.equal((await hook(session, 'Stop')).status, 'progress');
    return session;
  };
  const positions = () => readdirSync(sessions).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).map(name => join(sessions, name));
  const place = (path, device) => {
    const position = readJSON(path), key = Buffer.from(readFileSync(join(directory, 'identity.key'), 'utf8').trim(), 'hex');
    const inode = readdirSync(f.sourceRoot).map(name => String(lstatSync(join(f.sourceRoot, name)).ino));
    return [position, inode.map(inode => keyed(key, 'source-file', [position.sessionKey, device, inode]).digest('hex'))];
  };
  const session = await begin(), disk = String(lstatSync(f.sourceRoot).dev);
  assert.ok(restart(f.root).has('capture/claude/installation.json'));
  // A position holds the number in a digest.
  const [opened] = positions(), [position, current] = place(opened, disk);
  position.source.identity = place(opened, earlier)[1][current.indexOf(position.source.identity)];
  writeFileSync(opened, JSON.stringify(position));

  // A record of another shape is still refused.
  const prepared = readFileSync(preparation, 'utf8');
  writeFileSync(preparation, prepared.replace(`"rootDevice":"${earlier}"`, `"rootDevice":${earlier}`));
  assert.notEqual(readFileSync(preparation, 'utf8'), prepared);
  assert.notEqual((await hook(randomUUID(), 'SessionStart')).status, 'ready');
  writeFileSync(preparation, prepared);
  // Until the upgrade, the previous engine goes on with this conversation and with new ones.
  const transcript = join(f.sourceRoot, session + '.jsonl');
  appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(),
    promptSource: 'typed', message: { content: [{ type: 'text', text: 'The copper kettle sings.' }] } }) + '\n');
  const more = await hook(session, 'Stop', { hook_event_name: 'Stop', session_id: session, transcript_path: transcript });
  assert.equal(more.status, 'progress', more.reason);
  await begin();
  assert.equal(saved(), 3);
  // Every position holds the number from setup. The upgraded engine expects that one.
  assert.equal(positions().length, 2);
  for (const path of positions()) {
    const [position, expected] = place(path, earlier);
    assert.ok(expected.includes(position.source.identity));
  }
  assert.match(operator(f, setup), /Local cutover verified/u);
  // An earlier version recorded the disk number in the proof of the backup, too.
  const path = join(f.root, 'installation.json'), descriptor = readJSON(path);
  const { dev, ino, size, ctimeNs, mtimeNs } = lstatSync(f.database, { bigint: true });
  const { backup } = descriptor.migration.cutover;
  assert.equal(backup.sourceIdentity, sha([ino, size, ctimeNs, mtimeNs].join(':')));
  backup.sourceIdentity = sha([dev, ino, size, ctimeNs, mtimeNs].join(':'));
  writeFileSync(path, JSON.stringify(descriptor, null, 2) + '\n');
  assert.match(operator(f, confirm), /Local cutover active/u);
  save(claude(f), f, 'The amber lantern hangs by the door.');
  assert.equal(active(f).binding().sourceIdentity.device, earlier);
});

// As in local-cutover-kill.test.mjs.
const program = `
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { runLocalCutover } from ${JSON.stringify(new URL('../lib/local-cutover.mjs', import.meta.url).href)};
const { point, root, manifest, inspection } = JSON.parse(process.argv[1]);
const runClaude = args => spawnSync(join(process.env.PATH, 'claude'), args,
  { env: process.env, encoding: 'utf8', timeout: 5000 });
await runLocalCutover({ root, manifest, env: process.env, action: 'confirm-activation',
  context: { inspection, runClaude, t: key => key, write: Object.assign(() => {}, { literal() {} }) },
  onCheckpoint(state) { if (state === point) process.kill(process.pid, 'SIGKILL'); } });
`;

// An engine from an earlier setup compares the number itself, so its records have to hold the present one.
test('saving in an engine from an earlier setup is turned off and on again after such a restart', linux, t => {
  const { path } = createTestWorkspace(t, { prefix: 'disk-number-' }), parent = join(path, 'home');
  mkdirSync(parent, { mode: 0o700 });
  const f = fixture(parent, checkout, join(path, 'compile'));
  const run = (command, legacy) => { const { stdout, stderr } = invoke(f, command, legacy); return stdout + stderr; };
  const [off, on] = ['off', 'on'].map(value => 'config --local-capture ' + value), saved = /Claude Code local capture: on \(on\)/u;
  assert.match(run('setup --local', true), saved);
  const home = join(f.root, 'capture/claude'), profile = join(home, 'host-profile.json'), record = profile + '.prepared.json';
  const folder = () => { const { rootDevice, rootInode, keyCommitment } = readJSON(record); return { rootDevice, rootInode, keyCommitment }; }, first = folder();
  const number = path => JSON.parse(readJSON(path).after.preparationText).rootDevice, activation = profile + '.activation.json';

  // The engine of this release does not need it, and nothing is written.
  restart(f.root);
  assert.deepEqual(folder(), { ...first, rootDevice: earlier });
  for (const command of [off, on]) assert.match(run(command), command === on ? saved : /Claude Code local capture: off \(off\)/u);
  assert.equal(folder().rootDevice, earlier);

  const engines = join(f.root, 'engine'), source = readdirSync(engines, { recursive: true }).find(name =>
    name.endsWith('client/raw/local-host-preparation.mjs') && !name.includes('core-local')), text = readFileSync(join(engines, source), 'utf8');
  const compare = text.replace("typeof current.rootDevice !== 'string' || !/^\\d+$/u.test(current.rootDevice)", 'current.rootDevice !== String(root.dev)');
  assert.notEqual(compare, text);
  writeFileSync(join(engines, source), compare);
  // Once off and on again, there is a second record that repeats the first one.
  for (let round = 0; round < 2; round++) {
    restart(f.root);
    assert.deepEqual([folder().rootDevice, number(activation)], [earlier, earlier]);
    run(off);
    assert.match(run(on), saved);
    assert.deepEqual([folder(), number(activation)], [first, first.rootDevice]);
  }
  // Without being turned off first, too.
  restart(f.root);
  assert.match(run(on), saved);

  // A damaged record of one tool stays as it is, and the other tool is still turned on.
  run(off);
  restart(f.root);
  const kept = readFileSync(record, 'utf8');
  writeFileSync(record, '{');
  assert.match(run(on), /Claude Code local capture: blocked \(rearm_required\)[^]*Codex local capture: on \(on\)/u);
  assert.equal(readFileSync(record, 'utf8'), '{');
  // A folder that was replaced by a copy is another one.
  writeFileSync(record, kept);
  const state = join(home, 'state');
  renameSync(state, state + '.old');
  cpSync(state + '.old', state, { recursive: true });
  assert.match(run(on), /Claude Code local capture: blocked/u);
  assert.equal(readFileSync(record, 'utf8'), kept);
});

test('status and setup say that hooks from an earlier setup save nothing after such a restart', linux, t => {
  const { path } = createTestWorkspace(t, { prefix: 'disk-hooks-' }), parent = join(path, 'home');
  mkdirSync(parent, { mode: 0o700 });
  const f = fixture(parent, checkout, join(path, 'compile'));
  const run = (command, legacy) => { const { status, stdout, stderr } = invoke(f, command, legacy); assert.equal(status, 0, stdout + stderr); return stdout.replace(/\s+/gu, ' '); };
  const said = /The disk has got another number .*? confirm the upgrade: npx @cairn-ink\/memory setup --local/u, on = /Claude Code local capture: on \(on\)/u;
  run('setup --local', true);

  // The hooks of this release go on, so nothing is said.
  restart(f.root);
  for (const command of ['setup --local --client claude', 'status']) {
    const output = run(command);
    assert.match(output, on);
    assert.doesNotMatch(output, said);
  }

  const engines = join(f.root, 'engine');
  for (const [file, text, comparing] of [['local-hook.mjs', 'if (identity.inode !==', 'if (identity.device !== record.sourceIdentity.device || identity.inode !=='],
    ['local-host-preparation.mjs', "typeof current.rootDevice !== 'string' || !/^\\d+$/u.test(current.rootDevice)", 'current.rootDevice !== String(root.dev)']]) {
    const path = join(engines, readdirSync(engines, { recursive: true }).find(name => name.endsWith('client/raw/' + file) && !name.includes('core-local')));
    const before = readFileSync(path, 'utf8'), after = before.replace(text, () => comparing);
    assert.notEqual(after, before, file);
    writeFileSync(path, after);
  }
  const saving = output => output.slice(output.indexOf('Claude Code local capture')).split('Codex local capture')[0];
  const folder = join(f.home, '.claude/projects'), replaced = work => {
    renameSync(folder, folder + '.old');
    mkdirSync(folder, { mode: 0o700 });
    try { work(); }
    finally { rmdirSync(folder); renameSync(folder + '.old', folder); }
  };
  restart(f.root);
  // Before setup corrects its records, that engine says itself that something is wrong.
  const stopped = saving(run('status'));
  assert.match(stopped, /^Claude Code local capture: blocked \(authority_changed\)/u);
  assert.match(stopped, said);
  // Another folder is another problem.
  replaced(() => assert.doesNotMatch(saving(run('status')), said));
  for (const command of ['setup --local --client claude', 'status', 'config --local-capture on --client claude']) {
    const output = run(command), claude = saving(output);
    assert.match(claude, /^Claude Code local capture: off \(off\)/u, command);
    assert.match(claude, said, command);
    if (command === 'status') assert.match(output.split('Codex local capture')[1], said);
    assert.doesNotMatch(claude, on);
  }
  // So are changed hooks and a damaged record.
  replaced(() => assert.doesNotMatch(saving(run('status')), said));
  const record = join(f.root, 'capture/claude/installation.json');
  for (const [path, change] of [[f.native.claude, value => { delete value.hooks.Stop; }], [record, value => { delete value.sourceIdentity.device; }]]) {
    const text = readFileSync(path, 'utf8'), value = JSON.parse(text);
    change(value);
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
    const output = saving(run('status'));
    assert.match(output, /^Claude Code local capture: blocked/u);
    assert.doesNotMatch(output, said);
    writeFileSync(path, text);
  }
  // The disk can get its earlier number back.
  const changed = readFileSync(record, 'utf8');
  writeFileSync(record, changed.replace(`"device": "${earlier}"`, `"device": "${lstatSync(folder).dev}"`));
  assert.notEqual(readFileSync(record, 'utf8'), changed);
  assert.doesNotMatch(saving(run('status')), said);
  writeFileSync(record, changed);

  assert.equal(invoke(f, 'setup --local').status, 0);
  assert.equal(invoke(f, 'local-cutover --confirm').status, 0);
  assert.doesNotMatch(run('status'), said);
});

for (const point of ['capture-binding-staged', 'activation-retirement-planned', 'activation-source-exchanged',
  'activation-legacy-sealed', 'activation-source-removed', 'retired-marker-written', 'capture-armed']) {
  test('an upgrade that stopped at ' + point + ' is finished after such a restart', linux, async t => {
    const f = await legacyFixture(t, { both: true, capture: true });
    operator(f, prepare);
    const manifest = await readBundledCoreLocal();
    // The marker is written after the last step that a test can stop at.
    const last = point === 'retired-marker-written' ? 'capture-armed' : point;
    const child = launch(f, '--input-type=module', ['-e', program, JSON.stringify({ point: last, manifest, root: f.root, inspection: f.inspection })]);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    if (last !== point) {
      const { cutover, maintenance } = active(f), { dev, ino } = lstatSync(f.database);
      writeFileSync(join(maintenance, 'retired-marker.json'), JSON.stringify({ attempt: cutover.attemptId, marker: dev + ':' + ino }) + '\n',
        { mode: 0o600, flag: 'wx' });
    }
    assert.ok(restart(f.root).size > 0);
    if (last !== point) {
      // A marker of another shape is not accepted.
      const path = join(active(f).maintenance, 'retired-marker.json'), text = readFileSync(path, 'utf8');
      for (const bad of ['undefined:$1', '$1']) {
        writeFileSync(path, text.replace(/\d+:(\d+)/u, bad));
        operator(f, confirm, { code: 2 });
      }
      writeFileSync(path, text);
    }
    assert.match(operator(f, confirm), /Local cutover active/u);
    save(claude(f), f, 'The green ferry leaves at dawn.');
    // The old store holds the text of memories that are forgotten later. It does not stay.
    const { cutover, maintenance } = active(f);
    assert.ok(!existsSync(join(f.parent, '.cairn-retired-' + cutover.attemptId)));
    assert.ok(!existsSync(join(maintenance, 'backup-' + cutover.attemptId)));
    assert.match(readFileSync(f.database, 'utf8'), /This path is retired/u);
  });
}

test('the configuration is removed after such a restart, and the note about it stays valid', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const { target } = active(f);
  operator(f, ['daemon', 'stop', '--local']);
  restart(f.root);
  operator(f, [...uninstall, '--purge-config']);
  assert.ok(existsSync(target));
  assert.ok(restart(f.root).has('purged.json'));
  const status = operator(f, ['status']);
  assert.ok(status.replace(/\s+/gu, '').includes(target), status);
  operator(f, [...uninstall, '--purge-config']);
  // A replaced file is still noticed.
  const copy = target + '.copy';
  copyFileSync(target, copy);
  unlinkSync(target);
  renameSync(copy, target);
  operator(f, ['status'], { code: 2 });
});

test('an upgrade of the database that stopped is finished after such a restart, and its records stay valid', linux, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const { target, maintenance } = active(f), journal = join(maintenance, 'sqlite-v10-to-v11.json'), fence = join(maintenance, 'repair.json');
  const database = work => {
    const db = new DatabaseSync(target);
    try { return work(db); }
    finally { db.close(); }
  };
  const version = () => database(db => db.prepare('PRAGMA user_version').get().user_version);
  database(db => db.exec('DROP TRIGGER cairn_retire_card_titles; DROP TABLE cairn_topic_title_card_provenance; PRAGMA user_version = 10'));
  await assert.rejects(withWriteObserver(({ path }) => {
    if (path === journal) throw new Error('synthetic interruption after intent');
  }, () => withLocalLock(f.root, async () => upgradeLocalCardVectors(f.root, await readDescriptor(f.root, { allowV2: true }),
    { t: key => key, write: { literal() {} } }))), { key: 'local_sqlite_upgrade_io' });
  assert.equal(readJSON(journal).phase, 'intent');
  const changed = restart(f.root);
  for (const path of [journal, fence]) assert.ok(changed.has(path.slice(f.root.length + 1)), path);
  operator(f, setup);
  assert.equal(version(), 11);
  assert.equal(readJSON(journal).phase, 'complete');
  assert.ok(!existsSync(fence));
  assert.ok(restart(f.root).has(journal.slice(f.root.length + 1)));
  operator(f, setup);
  // The record of another store is still refused.
  const text = readFileSync(journal, 'utf8');
  writeFileSync(journal, text.replace(/("target":"\d+:)\d+"/u, '$11"'));
  assert.notEqual(readFileSync(journal, 'utf8'), text);
  operator(f, setup, { code: 2 });
});

test('the note about removed configurations knows the disk of every file, and a store that is gone', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  const { target, cutover, maintenance } = active(f), marker = join(maintenance, 'retired-marker.json'), text = readFileSync(marker, 'utf8');
  for (const bad of ['bad:$1:12', '$1']) {
    writeFileSync(marker, text.replace(/\d+:(\d+)/u, bad));
    operator(f, [...uninstall, '--purge-config'], { code: 2 });
  }
  writeFileSync(marker, text);
  // This name looks like a disk number and a file number.
  writeFileSync(join(f.root, earlier + ':123'), '', { mode: 0o600 });
  mkdirSync(join(f.root, 'backups/copy'), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.root, 'backups/copy/store.sqlite'), 'a copy', { mode: 0o600 });
  operator(f, [...uninstall, '--purge-config']);
  assert.ok(restart(f.root).has('purged.json'));
  assert.match(operator(f, ['status']), /not installed/u);
  // The database, the backups and an earlier database can be on other disks than the installation.
  const path = join(f.root, 'purged.json'), record = readJSON(path);
  writeFileSync(cutover.sourcePath, 'an earlier database', { mode: 0o600 });
  const { ino } = lstatSync(cutover.sourcePath);
  const other = (files, disk) => files.map(file => ({ ...file, identity: file.identity.replace(/^\d+/u, disk) }));
  record.stores[0].files = other(record.stores[0].files, '8');
  record.legacy = [{ path: cutover.sourcePath, identity: '9:' + ino }];
  const listed = record.entries.find(([name]) => name === 'backups')[2].find(([name]) => name === 'copy');
  const backup = record.backups.find(({ path }) => path.endsWith('copy')), [content] = backup.contents;
  backup.identity = listed[1] = listed[1].replace(/^\d+/u, '10');
  content[1] = content[1].replace(/^\d+/u, '11');
  writeFileSync(path, JSON.stringify(record) + '\n');
  assert.match(operator(f, ['status']), /not installed/u);
  record.legacy[0].identity = '9:1';
  writeFileSync(path, JSON.stringify(record) + '\n');
  operator(f, ['status'], { code: 2 });
  record.legacy = [];
  unlinkSync(cutover.sourcePath);
  writeFileSync(path, JSON.stringify(record) + '\n');
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(target + suffix)) unlinkSync(target + suffix);
  assert.match(operator(f, ['status']), /not installed/u);
});

const purge = [...uninstall, '--purge-config'];
const everything = (folder, ...files) => [...readdirSync(folder, { recursive: true }).filter(name => name !== '.setup.lock').map(name => join(folder, name)), ...files].map(path => { const { ino, size, mtimeMs } = lstatSync(path); return [path, ino, size, mtimeMs]; });

test('an interrupted removal takes the right files after two disks exchanged their numbers', linux, async t => {
  const f = await legacyFixture(t, { capture: true }), here = lstatSync(f.root).dev;
  const place = ['/dev/shm', '/tmp', '/var/tmp'].find(path => existsSync(path) && lstatSync(path).dev !== here);
  if (!place) return t.skip('this computer has one disk');
  const other = mkdtempSync(join(place, 'cairn-disk-number-'));
  t.after(() => rmSync(other, { recursive: true }));
  operator(f, prepare);
  operator(f, confirm);
  const { target, cutover, maintenance } = active(f), path = join(f.root, 'purged.json'), preload = join(f.parent, 'stop.mjs');
  const store = lstatSync(target).ino, kept = join(other, 'earlier.sqlite');
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => { await rename(from, to); if (to === ${JSON.stringify(path)}) process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
  `);
  assert.equal(launch(f, installer, purge, { preload }).signal, 'SIGKILL');
  assert.ok(existsSync(maintenance));
  // An earlier database lies on the other disk. Each disk has the number that the other one had.
  writeFileSync(kept, 'an earlier database', { mode: 0o600 });
  const { dev: there, ino } = lstatSync(kept), record = JSON.parse(readFileSync(path, 'utf8').replaceAll(`"${here}:`, `"${there}:`));
  assert.ok(record.pending);
  record.legacy = [{ path: kept, identity: here + ':' + ino }];
  // The person deleted the database of a removal before this one.
  record.stores.unshift({ source: join(f.parent, 'deleted.sqlite'), attempt: randomUUID(), files: [], retained: null });
  writeFileSync(path, JSON.stringify(record) + '\n');

  assert.match(operator(f, purge), /Local memory detached/u);
  for (const gone of [maintenance, cutover.sourcePath, join(f.root, 'installation.json'), join(f.root, 'core-local.mjs')]) assert.ok(!existsSync(gone), gone);
  assert.equal(lstatSync(target).ino, store);
  assert.equal(readFileSync(kept, 'utf8'), 'an earlier database');
  assert.match(operator(f, ['status']), /not installed/u);
  // A copy on the wrong disk is not the kept file.
  copyFileSync(kept, kept + '.copy');
  renameSync(kept + '.copy', kept);
  operator(f, ['status'], { code: 2 });
});

test('a damaged note about removed configurations is refused, and nothing is removed', linux, async t => {
  const f = await legacyFixture(t, { capture: true });
  operator(f, prepare);
  operator(f, confirm);
  operator(f, purge);
  const path = join(f.root, 'purged.json'), record = readJSON(path), [store] = record.stores, files = store.files.map(({ path }) => path);
  for (const damage of [{ stores: [null] }, { stores: [{ ...store, files: undefined }] }, { stores: [{ ...store, files: [] }] },
    { stores: [{ ...store, files: [{}] }] }, { stores: [{ ...store, files: 'none' }] }, { backups: [null] }, { entries: [null] },
    { entries: undefined }, { legacy: [{ path: 7, identity: '7:7' }] }, { root: 7 }, { root: undefined }]) {
    writeFileSync(path, JSON.stringify({ ...record, ...damage }) + '\n');
    const before = everything(f.root, ...files);
    for (const command of [['status'], setup, purge]) {
      const output = operator(f, command, { code: 2 });
      assert.match(output, /local_recovery_required/u);
    }
    assert.deepEqual(everything(f.root, ...files), before);
  }
  writeFileSync(path, JSON.stringify(record) + '\n');
  assert.match(operator(f, ['status']), /not installed/u);
});

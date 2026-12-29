import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { finishCaptureSetup, replacedFolder, showCapture } from '../lib/local-capture.mjs';
import { translator } from '../lib/messages.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';
import { claude, confirm, installer, launch, legacyFixture, linux, makeCapturePayload, operator, prepare, readJSON, setup } from './local-cutover-fix-support.mjs';

// Hooks save only the conversations in the folder that setup found. The person has to hear when it is another one.
const status = ['status'], explicit = [...setup, '--capture', '--client', 'claude'], sentence = {
  en: 'The folder where Claude Code keeps its conversations was deleted or replaced after setup, so new conversations are not saved:',
  zh: '設定完成以後，Claude Code 放對話的資料夾被刪掉或換掉了，所以新的對話沒有存下來：',
};
const flat = text => text.replace(/\s+/gu, '');
const says = (output, lang = 'en') => flat(output).includes(flat(sentence[lang]));

function folder(f) {
  const kept = f.sourceRoot + '.old';
  return { remove: () => renameSync(f.sourceRoot, kept), create: () => mkdirSync(f.sourceRoot, { mode: 0o700 }),
    putBack: () => { renameSync(f.sourceRoot, f.sourceRoot + '.new'); renameSync(kept, f.sourceRoot); } };
}
// One sentence, typed and saved by the hooks that are installed now.
function talk(f) {
  const session = randomUUID(), { hooks } = readJSON(join(f.home, '.claude/settings.json'));
  for (const event of ['SessionStart', 'Stop']) {
    const input = makeCapturePayload(f, session, event);
    for (const { command } of hooks[event].flatMap(group => group.hooks)) launch(f, '-c', [command], { node: '/bin/sh', input });
  }
  const db = new DatabaseSync(claude(f).args[2], { readOnly: true });
  try { return db.prepare('SELECT count(*) AS n FROM cairn_raw_messages').get().n; }
  finally { db.close(); }
}

test('status and setup say that nothing is saved when the folder of conversations is gone or another one', linux, async t => {
  const f = await legacyFixture(t, { capture: true }), { remove, create, putBack } = folder(f);
  operator(f, prepare);
  assert.ok(!says(operator(f, confirm)));
  assert.equal(talk(f), 1);
  const quiet = [status, setup, explicit].map(command => operator(f, command));
  assert.doesNotMatch(quiet.join(''), /capture: off|deleted or replaced/u);

  remove();
  for (const command of [status, setup, explicit]) assert.ok(says(operator(f, command)), 'gone: ' + command);
  create();
  assert.equal(talk(f), 1);
  for (const [index, command] of [status, setup, explicit].entries()) {
    const output = operator(f, command);
    assert.ok(says(output) && output.split('\n').includes(f.sourceRoot), output);
    assert.match(output, /Claude Code local capture: off/u);
    assert.doesNotMatch(output, /capture: on|cannot be turned back on/u);
    // Everything else that setup says stays. The memory tools do not need this folder.
    for (const line of ['Local memory setup complete', 'Next: reopen Claude Code']) assert.equal(output.includes(line), quiet[index].includes(line), line);
    const other = launch(f, installer, [...command, '--lang', 'zh']);
    assert.equal(other.status, 0);
    assert.ok(says(other.stdout, 'zh'), other.stdout);
  }

  putBack();
  assert.deepEqual([status, setup, explicit].map(command => operator(f, command)), quiet);
  assert.equal(talk(f), 2);

  // Without the right to look, nothing is known about the folder.
  const above = dirname(f.sourceRoot);
  if (process.getuid() !== 0) {
    chmodSync(above, 0o000);
    try { assert.equal(operator(f, status), quiet[0]); }
    finally { chmodSync(above, 0o700); }
  }
  // The same for a damaged record.
  remove();
  create();
  const home = join(f.root, 'capture/claude'), binding = readdirSync(home).find(name => name.startsWith('core-')) + '/binding.json';
  const damages = [record => { delete record.sourceIdentity.inode; }, record => { record.sourceIdentity.inode = Number(record.sourceIdentity.inode); },
    record => { record.sourceIdentity.inode = {}; }, record => { delete record.sourceIdentity; }];
  for (const [name, damage] of [...damages.flatMap(damage => [['installation.json', damage], [binding, damage]]),
    ['installation.json', record => { delete record.request; }], ['installation.json', record => { record.request.sourceRoot = {}; }],
    ['installation.json', record => { record.request.sourceRoot += '-absent'; }], [binding, record => { record.sourceRoot += '-absent'; }]]) {
    const path = join(home, name), text = readFileSync(path, 'utf8'), record = JSON.parse(text);
    damage(record);
    writeFileSync(path, JSON.stringify(record));
    assert.equal(operator(f, status), quiet[0], name + damage);
    writeFileSync(path, text);
  }
  assert.ok(says(operator(f, status)));
  // Saving that the person turned off is not a problem to report.
  operator(f, ['config', '--local-capture', 'off']);
  for (const command of [status, setup]) assert.ok(!says(operator(f, command)), command);
});

test('an upgrade that finishes says it, too', linux, async t => {
  const f = await legacyFixture(t, { capture: true }), { remove, create } = folder(f);
  remove();
  create();
  operator(f, prepare);
  const output = operator(f, confirm);
  assert.match(output, /Local cutover active/u);
  assert.ok(says(output), output);
  assert.ok(says(operator(f, status)));
});

test('a record without a folder number that can be compared says nothing about the folder', linux, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'folder-record-' }), home = join(path, 'capture/claude');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const found = async sourceIdentity => {
    writeFileSync(join(home, 'installation.json'), JSON.stringify({ version: 'local-raw-installation-v1',
      request: { installationDirectory: home, client: 'claude-code', sourceRoot: path }, sourceIdentity }), { mode: 0o600 });
    return replacedFolder(path, 'claude');
  };
  const inode = String(lstatSync(path).ino);
  assert.equal(await found({ inode }), undefined);
  assert.equal(await found({ inode: '1' }), path);
  for (const damaged of [Number(inode), [inode], {}, '', '01', 'x', undefined]) assert.equal(await found({ inode: damaged }), undefined);
  assert.equal(await found(undefined), undefined);
});

test('only the words change: the outcome of a tool stays the same, and nothing promises that it will be saved', () => {
  const folder = '/a  folder', promise = /saved as usual|resumes|starts automatically|approve the new entries|Last observed|catch up|from the update on/u;
  const report = (client, outcome, folder, unsupported) => {
    const lines = [], exact = [], advice = [], write = Object.assign(line => { lines.push(line); }, { literal: line => { lines.push(line); exact.push(line); } });
    const { folder: named, ...result } = showCapture(client, outcome, { t: translator('en'), write, advice, folder, unsupported });
    const code = finishCaptureSetup([{ client, requested: true, advice, folder: named, ...result }], { t: translator('en'), write });
    return { result, lines, exact, code };
  };
  for (const [client, status, state] of [['claude', undefined, 'off (off)'], ['codex', 'qualified', 'off (off)'], ['codex', 'unchecked', 'off (off)'],
    ...['changed', 'pending', 'failed'].map(status => ['codex', status, 'blocked (qualification_required)'])]) {
    const outcome = { status: 'active', ...(status && { qualification: { status } }) };
    const before = report(client, outcome), after = report(client, outcome, folder), text = after.lines.join('\n');
    assert.deepEqual([after.result, after.code], [before.result, before.code]);
    assert.ok(after.lines[0].includes('capture: ' + state), text);
    assert.match(text, /deleted or replaced after setup/u);
    // Wrapped text would lose the spaces of a path.
    assert.deepEqual(after.exact, [folder]);
    assert.doesNotMatch(text, promise);
    // What keeps Codex from saving, apart from the folder, is still named.
    if (state.startsWith('blocked')) assert.ok(text.includes(`Codex format qualification: ${status} (`), text);
    assert.ok(text.includes('put the old one back, run setup --local again') && text.includes('config --local-capture off --client ' + client), text);
  }
  const mac = report('codex', { status: 'active' }, folder, true).lines;
  assert.ok(mac.findIndex(line => line.includes("doesn't save Codex conversations on macOS")) < mac.indexOf(folder), mac.join('\n'));
  assert.ok(mac.some(line => line.includes("doesn't save Codex conversations on macOS")));
});

const codexSentence = 'The folder where Codex keeps its conversations was deleted or replaced after setup, so new conversations are not saved:';
function installation(t) {
  const { path } = createTestWorkspace(t, { prefix: 'folder-' }), home = join(path, 'home');
  mkdirSync(home, { mode: 0o700 });
  const f = fixture(home, checkout, join(path, 'compile')), sessions = join(f.home, '.codex/sessions');
  return { ...f, sessions,
    replace() { renameSync(sessions, sessions + '.old'); mkdirSync(sessions, { mode: 0o700 }); },
    run(command, { legacy, code = 0 } = {}) {
      const { status, stdout, stderr } = invoke(f, command, legacy);
      assert.equal(status, code, stdout + stderr);
      return stdout.replace(/\s+/gu, ' ');
    } };
}

test('a stopped Codex conversation does not bring back the promise that new ones are saved', linux, t => {
  const f = installation(t), stopped = /1 conversations stopped/u;
  f.run('setup --local');
  // A conversation that this version cannot read any further.
  const home = join(f.root, 'capture/codex'), sessions = join(home, 'state/sessions'), sessionKey = 'a'.repeat(64), key = join(home, 'identity.key');
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  if (!existsSync(key)) writeFileSync(key, 'b'.repeat(64) + '\n', { mode: 0o600 });
  writeFileSync(join(sessions, sessionKey + '.json'), JSON.stringify({ sessionKey, blockedReason: 'capture_refused', offset: 0,
    source: { identity: 'c'.repeat(64) } }), { mode: 0o600 });
  assert.match(f.run('status'), stopped);
  f.replace();
  const output = f.run('status');
  assert.ok(output.includes(codexSentence), output);
  assert.doesNotMatch(output, /saved as usual/u);
});

test('the end of an upgrade names the folder of a tool that saves, and of no other', linux, t => {
  // The preference can be missing. The hooks save then, too.
  for (const [detached, forget] of [[true, false], [false, true]]) {
    const f = installation(t);
    f.run('setup --local', { legacy: true });
    if (detached) f.run('uninstall --local --yes --client codex');
    f.replace();
    f.run('local-cutover --activate');
    const settings = join(f.root, 'capture-settings.json');
    if (forget) {
      const { clients, ...rest } = readJSON(settings);
      delete clients.codex;
      writeFileSync(settings, JSON.stringify({ ...rest, clients }), { mode: 0o600 });
    }
    assert.equal(f.run('local-cutover --confirm').includes(codexSentence), !detached);
  }
});

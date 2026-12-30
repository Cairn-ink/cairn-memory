// Private files on Windows: the person's own folder protects them, because there are no owner-only modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import promises, { mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import * as state from '../private-state.mjs';
import { stateLock } from '../state-lock.mjs';
import { openSource, readBytes, withSourceOpenCheckpoint } from '../../codex/source.mjs';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';

test('elsewhere nothing changes: owner-only modes stay the rule', { skip: process.platform === 'win32' && 'the other systems' }, async t => {
  assert.equal(state.trustPersonalFolder(), undefined);
  assert.equal(state.trustsPersonalFolder(), false);
  const { path } = createTestWorkspace(t), file = join(path, 'open.json');
  assert.equal(state.inPersonalFolder(file), false);
  await writeFile(file, '{}', { mode: 0o644 });
  await assert.rejects(state.privateRead(file), /state_permissions/u);
});

const windows = { skip: process.platform !== 'win32' && 'needs Windows' };
// A folder in the person's own folder: a test that is stopped leaves nothing else behind.
async function folder(t, name = "王 O'Brien $x") {
  const root = await mkdtemp(join(userInfo().homedir, 'cairn-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const path = join(root, name); await mkdir(path);
  return { root, path };
}

test('without the call every private file is refused, as before', windows, async t => {
  const { path } = await folder(t), file = join(path, 'a.json');
  await writeFile(file, '{}');
  await assert.rejects(state.privateRead(file), /state_permissions/u);
  await assert.rejects(stateLock(join(path, 'x.lock'), async () => 1), /pid_namespace_unverified/u);
});

test('with it, files in the person\'s folder are read, written, listed and locked', windows, async t => {
  assert.ok(state.trustPersonalFolder()); assert.ok(state.trustsPersonalFolder());
  const { path } = await folder(t), inside = join(path, 'cairn'), file = join(inside, 'a.json');
  await state.privateWrite(file, 'one'); assert.equal(await state.privateRead(file), 'one');
  await state.privateWrite(file, 'two'); assert.equal(state.privateReadSync(file), 'two');
  assert.deepEqual(await state.privateList(inside), ['a.json']); assert.deepEqual(state.privateListSync(inside), ['a.json']);
  assert.equal(await state.hostDirectory(inside), inside);
  assert.equal(await stateLock(join(inside, 'x.lock'), async () => 7), 7);
  await state.privateRemove(file); assert.equal(await state.privateRead(file, { missing: true }), undefined);
});

// The folder goes away between the look at the file and its opening.
test('a file whose folder disappears while it is read is missing, not an error', async t => {
  if (process.platform === 'win32') state.trustPersonalFolder();
  const place = process.platform === 'win32' ? (await folder(t)).path : createTestWorkspace(t).path, { realpath } = promises;
  for (const missing of [true, false]) {
    const inside = join(place, 'cairn'), file = join(inside, 'a.json'); await state.privateWrite(file, 'one');
    let looks = 0;
    promises.realpath = async (path, ...rest) => { if (path === inside && ++looks === 2) await rm(inside, { recursive: true }); return realpath(path, ...rest); };
    syncBuiltinESMExports();
    try {
      if (missing) assert.equal(await state.privateRead(file, { missing }), undefined);
      else await assert.rejects(state.privateRead(file), { code: 'ENOENT' });
      assert.equal(looks, 2);
    } finally { promises.realpath = realpath; syncBuiltinESMExports(); }
  }
});

test('a place outside that folder is refused, also behind a junction or a link', windows, async t => {
  const { path } = await folder(t), outside = await mkdtemp('C:\\cairn-test-');
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(outside, 'a.json'), '{}');
  for (const read of [state.privateRead, async file => state.privateReadSync(file)]) await assert.rejects(read(join(outside, 'a.json')), /state_permissions/u);
  await assert.rejects(state.privateWrite(join(outside, 'b.json'), '{}'), /state_permissions/u);
  await symlink(outside, join(path, 'junction'), 'junction');
  for (const read of [state.privateRead, async file => state.privateReadSync(file)]) await assert.rejects(read(join(path, 'junction', 'a.json')), /state_permissions/u);
  await assert.rejects(state.privateRead(join(path, 'junction')), /state_symlink/u);
  await symlink(join(outside, 'a.json'), join(path, 'link.json'), 'file').then(() => assert.rejects(state.privateRead(join(path, 'link.json')), /state_symlink/u),
    error => assert.equal(error.code, 'EPERM')); // an account may not make links
  // A folder whose name only begins like the person's own is another one.
  assert.equal(state.inPersonalFolder(state.trustPersonalFolder() + '2\\a.json'), false);
});

test('a file that somebody reads at this moment is replaced a little later', windows, async t => {
  const { path } = await folder(t), file = join(path, 'a.json');
  await state.privateWrite(file, 'one');
  const reader = await open(file, 'r'); setTimeout(() => reader.close(), 300);
  await state.privateWrite(file, 'two'); assert.equal(await state.privateRead(file), 'two');
});

test('many programs take turns with one lock', windows, async t => {
  const { path } = await folder(t), file = join(path, 'count.json'), here = name => JSON.stringify(new URL('../' + name, import.meta.url).href);
  await state.privateWrite(file, '0');
  const program = `import { trustPersonalFolder, privateRead, privateWrite } from ${here('private-state.mjs')}; import { stateLock } from ${here('state-lock.mjs')};
trustPersonalFolder(); const [file] = process.argv.slice(1);
for (let i = 0; i < 25; i++) await stateLock(file + '.lock', async () => privateWrite(file, String(Number(await privateRead(file)) + 1)), { timeoutMs: 60000 });`;
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise(done => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); let text = '';
    child.stderr.on('data', part => { text += part; }); child.on('close', code => done(code === 0 ? 0 : text));
  })));
  assert.deepEqual(codes, [0, 0, 0, 0]); assert.equal(await state.privateRead(file), '100');
});

test('a conversation is opened only as itself', windows, async t => {
  const { root, path } = await folder(t), file = join(path, 'rollout.jsonl');
  await writeFile(file, 'words');
  const opened = await openSource(file, stat => assert.equal(stat.size, 5)); assert.equal((await readBytes(opened, 0, 5)).toString(), 'words'); await opened.close();
  await symlink(path, join(root, 'junction'), 'junction');
  await assert.rejects(openSource(join(root, 'junction', 'rollout.jsonl')), /source_changed/u);
  const { link } = await import('node:fs/promises');
  await link(file, join(path, 'second.jsonl')); await assert.rejects(openSource(file), /invalid_source_file/u); await rm(join(path, 'second.jsonl'));
  for (const other of ['\\\\?\\' + file, '\\\\localhost\\C$' + file.slice(2), 'C:\\Windows\\win.ini', file + ':stream']) await assert.rejects(openSource(other), undefined, other);
  // Somebody puts a junction, or another file, in its place between the looks.
  for (const [at, swap] of [['ancestor', async () => { await rename(path, path + ' old'); await symlink(path + ' old', path, 'junction'); }],
    ['ancestor', async () => { await rename(file, file + '.old'); await writeFile(file, 'other'); }]]) {
    let done; await assert.rejects(withSourceOpenCheckpoint(async kind => { if (kind === at && !done) { done = true; await swap(); } }, () => openSource(file)), /source_changed/u);
    assert.equal(done, true);
    if (await readFile(file, 'utf8') === 'other') await rm(file), await rename(file + '.old', file); else await rm(path), await rename(path + ' old', path);
  }
  await (await openSource(file)).close();
});

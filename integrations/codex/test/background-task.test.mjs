// What a hook on Windows leaves for the program that its shell starts next.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { backgroundStuck, leaveTask, takeTask, validTask } from '../installed-state.mjs';
import { trustPersonalFolder } from '../../client/private-state.mjs';

async function place(t) {
  trustPersonalFolder();
  const { path } = createTestWorkspace(t, { prefix: 'codex-task-' }), folder = join(path, 'cairn');
  await mkdir(folder, { mode: 0o700 }); await chmod(folder, 0o700);
  return { configPath: join(folder, 'installation.json'), background: join(folder, 'background') };
}

test('work is taken once, by the program that it is for', async t => {
  const { configPath, background } = await place(t), id = randomUUID();
  assert.equal(await takeTask(configPath, id, 'worker'), undefined);
  await leaveTask(configPath, id, 'worker', '{"byteEnd":7}');
  assert.equal(await takeTask(configPath, id, 'qualify'), undefined);
  assert.equal(await takeTask(configPath, randomUUID(), 'worker'), undefined);
  assert.equal(await takeTask(configPath, id, 'worker'), '{"byteEnd":7}');
  assert.equal(await takeTask(configPath, id, 'worker'), undefined);
  assert.deepEqual(await readdir(background), []);
});

test('work whose program never started goes away later, and nothing else does', async t => {
  const { configPath, background } = await place(t), [old, young, now] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [old, young, now]) await leaveTask(configPath, id, 'worker', '{}');
  await writeFile(join(background, 'other.txt'), '', { mode: 0o600 });
  const before = new Date(Date.now() - 3600000);
  await utimes(join(background, `${old}.worker`), before, before); await utimes(join(background, 'other.txt'), before, before);
  assert.equal(await takeTask(configPath, now, 'worker'), '{}');
  assert.deepEqual((await readdir(background)).sort(), [`${young}.worker`, 'other.txt'].sort());
});

test('programs that never start do not pile up work, and it shows', async t => {
  const { configPath, background } = await place(t), age = async (id, minutes) => { const at = new Date(Date.now() - minutes * 60000); await utimes(join(background, `${id}.worker`), at, at); };
  assert.equal(await backgroundStuck(configPath), false);
  const ids = Array.from({ length: 4 }, () => randomUUID());
  for (const id of ids) { await leaveTask(configPath, id, 'worker', '{}'); assert.equal(await backgroundStuck(configPath), false); await age(id, 60); assert.equal(await backgroundStuck(configPath), true); }
  assert.deepEqual(await readdir(background), [`${ids[3]}.worker`]);
  const next = randomUUID(); await leaveTask(configPath, next, 'worker', '{}'); await takeTask(configPath, next, 'worker');
  assert.equal(await backgroundStuck(configPath), false); assert.deepEqual(await readdir(background), []);
});

test('once saving starts again, nothing is called stuck any more', async t => {
  const { configPath, background } = await place(t), [missed, next, check] = [randomUUID(), randomUUID(), randomUUID()], before = new Date(Date.now() - 180000);
  await leaveTask(configPath, missed, 'worker', '{}'); await utimes(join(background, `${missed}.worker`), before, before);
  // A program that checks Codex says nothing about saving.
  await leaveTask(configPath, check, 'qualify', '{}'); assert.equal(await takeTask(configPath, check, 'qualify'), '{}');
  assert.equal(await backgroundStuck(configPath), true);
  await leaveTask(configPath, next, 'worker', '{}'); assert.equal(await takeTask(configPath, next, 'worker'), '{}');
  assert.equal(await backgroundStuck(configPath), false); assert.deepEqual(await readdir(background), []);
});

test('a check of Codex that never started is not called missing saving', async t => {
  const { configPath, background } = await place(t), id = randomUUID(), before = new Date(Date.now() - 3600000);
  await leaveTask(configPath, id, 'qualify', '{}'); await utimes(join(background, `${id}.qualify`), before, before);
  assert.equal(await backgroundStuck(configPath), false);
});

test('only a name that the shell makes counts', () => {
  assert.equal(validTask(randomUUID(), 'worker'), true); assert.equal(validTask(randomUUID(), 'qualify'), true);
  for (const [id, task] of [['../installation', 'worker'], ['', 'worker'], [undefined, 'worker'], [randomUUID(), 'json'], [`${randomUUID()}/..`, 'worker']])
    assert.equal(validTask(id, task), false);
});

test('the background program keeps nothing of the environment that the shell gave it', t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-task-' }), state = pathToFileURL(fileURLToPath(new URL('../installed-state.mjs', import.meta.url))).href;
  const script = `const { onlyEnvironment, windowsEnvironment } = await import(${JSON.stringify(state)}); onlyEnvironment({ HOME: 'here', ...windowsEnvironment('here'), PATH: 'there' }, ${JSON.stringify(path)});
    const { spawnSync } = await import('node:child_process'), next = spawnSync(process.execPath, ['-p', 'String(process.env.SEE_MASK_NOZONECHECKS)'], { encoding: 'utf8' }).stdout.trim();
    console.log(JSON.stringify([process.env.HOME, process.env.PATH, process.env.SYNTHETIC_SECRET ?? process.env.SEE_MASK_NOZONECHECKS ?? null, next, process.cwd() === ${JSON.stringify(path)}]));`;
  const { stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, SYNTHETIC_SECRET: 'x', SEE_MASK_NOZONECHECKS: '1' } });
  assert.deepEqual(JSON.parse(stdout).slice(0, 4), ['here', 'there', null, 'undefined']);
  if (process.platform !== 'win32') assert.equal(JSON.parse(stdout)[4], true);
});

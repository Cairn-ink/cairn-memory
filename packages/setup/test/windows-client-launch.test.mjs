// npm installs Claude Code and Codex on Windows as .cmd files, which only cmd.exe can start.
// CI runs this file on native Windows too; it uses fake clients, no network and no real home.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import files, { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { closeSync, fstatSync, lstatSync, openSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectCodexServers, snapshot, spawnClient } from '../lib/codex.mjs';
import { boundedJSON } from '../lib/local-descriptor.mjs';

const windows = process.platform === 'win32';
// Node 22.12 to 22.16 and 24.0 to 24.1 on new Windows versions, CI's oldest Node among them.
const program = windows ? join(process.env.SystemRoot, 'System32/cmd.exe') : process.execPath;
const opened = openSync(program, 'r');
const noDevice = windows && lstatSync(program).dev === 0 && fstatSync(opened).dev !== 0;
closeSync(opened);
const setup = new URL('../lib/setup.mjs', import.meta.url).href;
const token = 'synthetic-windows-token';

// A folder name that cmd.exe would take apart if a path were ever part of the command line.
async function computer(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cairn-windows-client-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const bin = join(root, 'A & B (npm)'), home = join(root, 'home'), work = join(root, 'work');
  // Where Windows keeps temporary files: inside the user's own folder.
  const temporary = join(home, 'AppData/Local/Temp');
  for (const folder of [bin, work, join(home, '.codex'), temporary]) await mkdir(folder, { recursive: true });
  const { PATH, NoDefaultCurrentDirectoryInExePath: search } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    if (search !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = search;
  });
  process.env.PATH = bin;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  return { root, bin, home, work, temporary };
}
// The way npm does it: a .cmd file on Windows, an executable elsewhere.
async function install(folder, name, source) {
  const program = join(folder, `${name}.mjs`);
  if (source instanceof URL) await copyFile(source, program); else await writeFile(program, source);
  const file = join(folder, windows ? `${name}.cmd` : name);
  await writeFile(file, windows ? `@ECHO off\r\n"${process.execPath}" "%~dp0${name}.mjs" %*\r\n` :
    `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
  await chmod(file, 0o755);
}
const finished = child => new Promise(resolve => {
  let stdout = '', stderr = '', error;
  child.stdout?.on('data', data => { stdout += data; }); child.stderr?.on('data', data => { stderr += data; });
  child.on('error', value => { error = value; });
  child.on('close', code => resolve({ code, stdout, stderr, error }));
});
const echo = `let input = ''; for await (const part of process.stdin) input += part;
  console.log(JSON.stringify({ args: process.argv.slice(2), input })); process.exitCode = 3;`;
const options = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
// A client that says its process number and never ends by itself.
async function running(t) {
  const pc = await computer(t);
  await install(pc.bin, 'claude', 'console.log(process.pid); setInterval(() => {}, 1000);');
  const child = spawnClient('claude', ['plugin', 'list'], options), end = finished(child);
  t.after(() => child.kill('SIGKILL'));
  const pid = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data)))); end.then(result => reject(new Error(JSON.stringify(result))));
  });
  t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  assert.equal(alive(pid), true);
  return { child, pid, end };
}
// A builtin function that the installer's own modules use too.
function replace(t, module, name, value) {
  const original = module[name];
  const restore = () => { module[name] = original; syncBuiltinESMExports(); };
  module[name] = value(original); syncBuiltinESMExports();
  t.after(restore);
  return restore;
}

const cloud = ['setup', '--cloud', '--manual-token', '--no-browser', '--endpoint', 'http://127.0.0.1:9'];
async function runSetup(pc, { imitate = '', language = 'en', args = cloud } = {}) {
  const calls = join(pc.root, 'calls.jsonl'), state = join(pc.root, 'state.json'), harness = join(pc.root, 'harness.mjs');
  await writeFile(calls, ''); await writeFile(state, '{}');
  await writeFile(join(pc.home, '.claude.json'), '{"numStartups":1}');
  // The credential check answers 404, so setup saves the token unverified without a network request.
  await writeFile(harness, `${imitate}
    const { main } = await import(${JSON.stringify(setup)});
    process.exitCode = await main(process.argv.slice(2), { interactive: true,
      authOptions: { request: async () => ({ status: 404 }) },
      prompt: async (question, options) => options?.secret ? ${JSON.stringify(token)} : '',
      browse: async () => { throw new Error('no browser in this test'); } });`);
  const env = { ...process.env, LANG: 'en_US.UTF-8', HOME: pc.home, USERPROFILE: pc.home, FAKE_CALLS: calls, FAKE_STATE: state,
    ...(windows && { TEMP: pc.temporary, TMP: pc.temporary }) };
  for (const name of ['CODEX_HOME', 'NODE_OPTIONS']) delete env[name];
  const result = await finished(spawn(process.execPath, [harness, ...args, '--lang', language],
    { cwd: pc.work, env, stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal((result.stdout + result.stderr + await readFile(calls, 'utf8')).includes(token), false,
    'the token is on no screen, in no command and in no environment');
  assert.equal(result.stderr, '', 'nothing extra on the screen');
  return { ...result, state: JSON.parse(await readFile(state, 'utf8')), calls: await readFile(calls, 'utf8') };
}

test('setup works with the Claude Code that npm installs', { skip: noDevice }, async t => {
  const pc = await computer(t);
  await install(pc.bin, 'claude', new URL('./fake-claude.mjs', import.meta.url));
  const result = await runSetup(pc);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.state.configured, true);
  assert.equal(result.state.tokenReceived, true);
});

test('an ordinary Codex settings file does not stop setup on Windows', { skip: !windows || noDevice }, async t => {
  const pc = await computer(t);
  await install(pc.bin, 'claude', new URL('./fake-claude.mjs', import.meta.url));
  await install(pc.bin, 'codex', `console.log(process.argv.slice(2).join(' ') === 'mcp list --json' ? '[]' : 'codex-cli 0.179.0');`);
  await writeFile(join(pc.home, '.codex/config.toml'), 'model = "synthetic"\n');
  const result = await runSetup(pc);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.state.tokenReceived, true);
  assert.match(result.stdout, /This Codex version does not support automatic memory/u);
});

test('the MCP list of an npm-installed Codex can be read', async t => {
  const pc = await computer(t);
  await install(pc.bin, 'codex', `if (process.argv.slice(2).join(' ') !== 'mcp list --json') process.exit(9);
    console.log(JSON.stringify([{ name: 'cairn', enabled: true, transport: { type: 'streamable_http' } }]));`);
  await writeFile(join(pc.home, '.codex/config.toml'), 'model = "synthetic"\n', { mode: 0o600 });
  const entries = await inspectCodexServers({ home: join(pc.home, '.codex'), managedPaths: [] });
  assert.deepEqual(entries.map(entry => entry.name), ['cairn']);
});

test('on Windows the settings file above the temporary folder is the one being inspected, not a project', async t => {
  const pc = await computer(t), home = join(pc.home, '.codex');
  await install(pc.bin, 'codex', `console.log(JSON.stringify([{ name: 'cairn', enabled: true, transport: { type: 'streamable_http' } }]));`);
  await writeFile(join(home, 'config.toml'), 'model = "synthetic"\n', { mode: 0o600 });
  const inspect = platform => inspectCodexServers({ home, platform, managedPaths: [], fallbackParent: pc.temporary,
    env: { ...process.env, TMPDIR: pc.temporary } });
  assert.deepEqual((await inspect('win32')).map(entry => entry.name), ['cairn']);
  await assert.rejects(inspect('linux'), /codex_tmpdir/u, 'elsewhere this stays as it was');
  await mkdir(join(pc.home, 'AppData/.codex'));
  await writeFile(join(pc.home, 'AppData/.codex/config.toml'), 'model = "project"\n', { mode: 0o600 });
  await assert.rejects(inspect('win32'), /codex_tmpdir/u, 'the settings of a real project still count');
});

test('the settings file is recognized however the folder name is written', { skip: !windows }, async t => {
  const pc = await computer(t), home = join(pc.home, '.codex');
  await rm(home, { recursive: true }); await mkdir(join(pc.home, '.CODEX'));
  await install(pc.bin, 'codex', "console.log('[]');");
  await writeFile(join(home, 'config.toml'), 'model = "synthetic"\n');
  assert.deepEqual(await inspectCodexServers({ home, managedPaths: [], env: { ...process.env, TMPDIR: pc.temporary } }), []);
});

test('words, input and exit code arrive unchanged', async t => {
  const pc = await computer(t);
  await install(pc.bin, 'claude', echo);
  const args = ['plugin', 'configure', 'cairn-memory@cairn-memory', '--values-stdin'];
  const child = spawnClient('claude', args, options);
  child.stdin.end('{"api_token":"a & b %PATH% ^"}');
  const { code, stdout, stderr } = await finished(child);
  assert.deepEqual(JSON.parse(stdout), { args, input: '{"api_token":"a & b %PATH% ^"}' });
  assert.equal(code, 3);
  assert.equal(stderr, '');
});

test('cmd.exe is only given plain words; elsewhere there is no shell', async t => {
  const pc = await computer(t);
  await install(pc.bin, 'claude', echo);
  const args = ['a & b', '%PATH%', '$HOME'];
  if (windows) {
    for (const word of args) assert.throws(() => spawnClient('claude', [word], options), /unsupported_argument/u);
    return;
  }
  const child = spawnClient('claude', args, options);
  child.stdin.end();
  assert.deepEqual(JSON.parse((await finished(child)).stdout).args, args);
});

test('stopping a client stops the program itself', { timeout: 60000 }, async t => {
  const { child, pid, end } = await running(t);
  child.kill();
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(alive(pid), false);
  await end;
  assert.equal(child.kill(), false, 'a client that has ended is left alone');
});

// taskkill missing, refused, ended by someone else, and one that does not answer in time.
for (const [what, script, expected] of [
  ['cannot be started', undefined, { status: null, code: 'ENOENT' }],
  ['fails', 'process.exit(1)', { status: 1, code: undefined }],
  ['is ended itself', 'process.kill(process.pid)', { status: 1, code: undefined }],
  ['takes too long', 'setTimeout(() => {}, 20000)', { status: null, code: 'ETIMEDOUT' }],
]) test(`setup goes on when the Windows program that stops others ${what}`, { skip: !windows, timeout: 60000 }, async t => {
  const { child, pid, end } = await running(t), results = [];
  const restore = replace(t, childProcess, 'spawnSync', original => (file, args, options) => {
    assert.match(file, /System32\\taskkill\.exe$/iu);
    results.push(script === undefined ? original(join(tmpdir(), 'nothing-here.exe'), args, options) :
      original(process.execPath, ['-e', script], options));
    return results.at(-1);
  });
  assert.equal(child.kill(), true);
  restore();
  await end;
  assert.deepEqual(results.map(result => ({ status: result.status, code: result.error?.code })), [expected]);
  assert.equal(alive(pid), true, 'the program that could not be stopped');
});

test('a client that is not installed is still reported as missing', async t => {
  await computer(t);
  const { error } = await finished(spawnClient('claude', ['--version'], options));
  assert.equal(error.code, 'ENOENT');
  assert.equal(process.env.NoDefaultCurrentDirectoryInExePath, undefined, 'and nothing is left behind for other programs');
});

test('a file with that name in the current folder is not started on Windows', { skip: !windows }, async t => {
  const pc = await computer(t), here = { ...options, cwd: pc.work };
  await copyFile(join(process.env.SystemRoot, 'System32/hostname.exe'), join(pc.work, 'claude.exe'));
  assert.equal((await finished(spawnClient('claude', ['--version'], here))).error?.code, 'ENOENT');
  await install(pc.bin, 'claude', `console.log('installed');`);
  const child = spawnClient('claude', ['--version'], here);
  child.stdin.end();
  assert.equal((await finished(child)).stdout.trim(), 'installed');
});

// Such a computer, on any system. Setup's own file is on a disk whose number really is 0, so only the other file tells.
const imitate = noDevice ? '' : `import files from 'node:fs/promises';
  import { syncBuiltinESMExports } from 'node:module';
  const { lstat, open } = files, system = path => /cmd\\.exe$/u.test(path);
  const existing = path => system(path) ? ${JSON.stringify(fileURLToPath(import.meta.url))} : path;
  files.lstat = async (path, ...rest) => Object.assign(await lstat(existing(path), ...rest), { dev: 0 });
  files.open = async (path, ...rest) => {
    const file = await open(existing(path), ...rest), stat = file.stat.bind(file);
    file.stat = async () => Object.assign(await stat(), { dev: system(path) ? 7 : 0 });
    return file;
  };
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'win32' });`;
for (const [language, args] of [['en', cloud], ['zh', cloud], ['en', ['status']]])
  test(`${args[0]} stops and says why where Node gives every path device 0 (${language})`, async t => {
    const pc = await computer(t), plain = text => text.replace(/\s+/gu, '');
    await install(pc.bin, 'claude', new URL('./fake-claude.mjs', import.meta.url));
    const result = await runSetup(pc, { imitate, language, args });
    assert.equal(result.code, 2, result.stdout);
    assert.match(plain(result.stdout), language === 'zh' ? /^這個Node版本在你的Windows上有問題，Cairn會存不了。請更新Node.*22\.17以上.*24\.2以上/u :
      /^ThisNode\.jsversionhasaproblemonyourWindows.*22\.17orlater.*24\.2orlater/u);
    assert.deepEqual([result.state, result.calls], [{}, ''], 'nothing was started or changed');
  });

test('only a path without a device number is told apart; any other difference is a replaced file', async t => {
  const pc = await computer(t), path = join(pc.home, 'settings.json');
  await writeFile(path, '{"synthetic":1}');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  let named, opened;
  replace(t, files, 'lstat', original => async (...args) => Object.assign(await original(...args), { dev: named }));
  replace(t, files, 'open', original => async (...args) => {
    const file = await original(...args), stat = file.stat.bind(file);
    file.stat = async () => Object.assign(await stat(), { dev: opened });
    return file;
  });
  const read = (system, ...numbers) => {
    Object.defineProperty(process, 'platform', { ...platform, value: system }); [named, opened] = numbers;
    return boundedJSON(path, 1024);
  };
  await assert.rejects(read('win32', 0, 7), { key: 'node_windows', code: 2 });
  for (const [system, ...numbers] of [['win32', 1, 7], ['win32', 7, 0], ['linux', 0, 7], ['darwin', 0, 7]])
    await assert.rejects(read(system, ...numbers), { message: 'changed' });
  for (const number of [0, 7]) assert.equal((await read('win32', number, number)).synthetic, 1);
});

test('a settings file that others can change is refused where the system has such permissions', { skip: windows }, async t => {
  const pc = await computer(t);
  const path = join(pc.home, '.codex/config.toml');
  await writeFile(path, 'model = "synthetic"\n');
  await chmod(path, 0o666);
  await assert.rejects(snapshot(path), /unsafe_config/u);
  await chmod(path, 0o600);
  assert.equal((await snapshot(path)).text, 'model = "synthetic"\n');
});

test('CI runs this file on native Windows', async () => {
  const workflow = (await readFile(join(dirname(fileURLToPath(import.meta.url)), '../../../.github/workflows/ci.yml'), 'utf8')).replaceAll('\r', '');
  assert.match(workflow.split('windows-preview:')[1].split('\n\n')[0], /^ +- run: node --test packages\/setup\/test\/windows-client-launch\.test\.mjs$/mu);
});

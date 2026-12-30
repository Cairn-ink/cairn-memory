// What setup does for Codex on Windows, as far as another system can show it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { withCodexInspectionEnvironment } from '../lib/codex.mjs';
import { hookCommand } from '../lib/codex-runtime.mjs';

test('temporary files of Windows lie below the settings that setup writes, and that does not stop it', async t => {
  const path = await realpath(createTestWorkspace(t, { prefix: 'codex-windows-' }).path), home = join(path, '.codex'), temporary = join(path, 'AppData/Local/Temp');
  await mkdir(home, { recursive: true, mode: 0o700 }); await mkdir(temporary, { recursive: true, mode: 0o700 });
  const inspect = platform => withCodexInspectionEnvironment({ env: { TMPDIR: temporary }, home, platform, managedPaths: [], fallbackParent: temporary,
    plannedConfigPath: join(home, 'config.toml') }, async neutral => dirname(neutral));
  // Before the first start of Codex there is no such file yet.
  assert.equal(await inspect('win32'), temporary);
  await assert.rejects(inspect('linux'), { key: 'codex_tmpdir' });
  await writeFile(join(home, 'config.toml'), 'model = "synthetic"\n', { mode: 0o600 });
  assert.equal(await inspect('win32'), temporary);
  // The settings of a real project still count.
  await mkdir(join(path, 'AppData/.codex')); await writeFile(join(path, 'AppData/.codex/config.toml'), '');
  await assert.rejects(inspect('win32'), { key: 'codex_tmpdir' });
});

const powershells = () => [join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe')].filter(shell => existsSync(shell));
// Codex starts a hook through PowerShell. PowerShell must not read and write the text itself, as a pipe would make it do:
// in the code page of a Chinese or Japanese Windows that loses letters.
test('what a hook says arrives letter by letter on a Chinese Windows', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-windows-' }), runtime = join(path, "王 O'Brien & co"), entry = join(runtime, 'integrations/codex/entry.mjs');
  const said = JSON.stringify({ text: '喝咖啡不加糖「提醒」— café 🍊 許功蓋' });
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, `console.error('not for Codex'); process.stdout.write(${JSON.stringify(said)} + '\\n' + JSON.stringify([process.argv.slice(2, 4), process.env.NODE_OPTIONS ?? null]));`);
  const command = hookCommand({ node: process.execPath, runtime }, join(runtime, 'installation.json'), 'UserPromptSubmit'), system32 = join(process.env.SystemRoot, 'System32');
  const start = (shell, line) => spawnSync(join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"chcp 950 >nul & "${shell}" -NoProfile -NonInteractive -Command "${line}""`],
    { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, env: { ...process.env, NODE_OPTIONS: '--no-such-option' } });
  const shells = powershells();
  assert.ok(shells.length);
  for (const shell of shells) {
    const { status, stdout, stderr } = start(shell, command);
    assert.deepEqual({ status, stderr, lines: stdout.split('\n') }, { status: 0, stderr: '', lines: [said, JSON.stringify([[join(runtime, 'installation.json'), 'UserPromptSubmit'], null])] });
    // The same line with a pipe: this is what the test above would see.
    const pipe = "& '" + process.execPath.replaceAll("'", "''") + "' '" + entry.replaceAll("'", "''") + "' | ForEach-Object { $_ }";
    assert.notEqual(start(shell, '$env:NODE_OPTIONS=$null; ' + pipe).stdout.split(/\r?\n/u)[0], said);
  }
});

// Codex waits until the output and the errors of a hook are closed, by everybody who has them.
test('a hook on Windows ends without waiting for the program that saves in the background', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-windows-' }), runtime = join(path, "王 O'Brien & co"), entry = join(runtime, 'integrations/codex/entry.mjs');
  const configPath = join(runtime, 'installation.json'), background = join(runtime, 'background'), log = join(path, 'log.txt'), plain = join(path, 'plain.mjs');
  await mkdir(dirname(entry), { recursive: true }); await mkdir(background);
  const read = "let input = ''; for await (const part of process.stdin.setEncoding('utf8')) input += part;";
  // The hook leaves work, as installed.mjs does. The program that gets it says so, and goes on for eight seconds.
  await writeFile(entry, `import { appendFileSync, writeFileSync } from 'node:fs'; const [config, event, task] = process.argv.slice(2);
    if (event === 'Stop') { ${read} writeFileSync(${JSON.stringify(background + '\\')} + task + '.worker', ''); process.stdout.write(input); }
    else { appendFileSync(${JSON.stringify(log)}, JSON.stringify([config, event, task.length, process.pid]) + '\\n'); setTimeout(() => {}, 8000); }`);
  // A node.exe from a downloaded zip carries this mark.
  const node = join(path, 'downloaded node.exe'); await copyFile(process.execPath, node); await writeFile(node + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
  const quoted = text => "'" + text.replaceAll("'", "''") + "'";
  // Only the start of the background program goes without the question about programs from the internet: the hook does not see
  // it, nothing outside this PowerShell keeps it, and the program is the node that has just run the hook, by its full path.
  const text = hookCommand({ node, runtime }, configPath, 'Stop'), question = '$env:SEE_MASK_NOZONECHECKS=1;';
  assert.equal(text.split('SEE_MASK_NOZONECHECKS').length, 2); assert.ok(text.indexOf(question) > text.indexOf('& $n $m $c Stop')); assert.doesNotMatch(text, /setx|SetEnvironmentVariable|HK(?:CU|LM)|Registry/iu);
  assert.ok(isAbsolute(node) && text.includes(`$n=${quoted(node)};`) && text.includes('$i.FileName=$n;')); assert.equal(text.split('$n=').length, 2);
  // The plain way: the hook starts the program itself.
  await writeFile(plain, `import { spawn } from 'node:child_process'; ${read}
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
    child.once('spawn', () => { child.unref(); process.stdout.write(input, () => process.exit(0)); });`);
  const asked = JSON.stringify({ word: '喝咖啡「提醒」', long: 'x'.repeat(200000) });
  const run = (shell, line) => new Promise((done, fail) => {
    const child = spawn(shell, ['-NoProfile', '-Command', line], { windowsHide: true }); let out = '', ended;
    child.stdout.setEncoding('utf8').on('data', part => { out += part; }); child.stderr.resume(); child.once('error', fail);
    child.once('exit', () => { ended = performance.now(); }); child.once('close', code => done({ code, whole: out === asked, after: performance.now() - ended }));
    child.stdin.end(asked);
  });
  for (const shell of powershells()) {
    await rm(log, { force: true });
    const { code, whole, after } = await run(shell, hookCommand({ node, runtime }, configPath, 'Stop'));
    assert.deepEqual({ code, whole }, { code: 0, whole: true });
    assert.ok(after < 2000, `${shell}: closed ${Math.round(after)} ms after its end`);
    for (let tries = 0; !existsSync(log) && tries < 100; tries++) await new Promise(done => setTimeout(done, 100));
    const started = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(started.map(line => line.slice(0, 3)), [[configPath, 'worker', 36]]);
    process.kill(started[0][3], 0); process.kill(started[0][3]); await new Promise(done => setTimeout(done, 500)); // it goes on by itself
    const held = await run(shell, `& ${quoted(process.execPath)} ${quoted(plain)} 2>$null; exit 0`);
    assert.ok(held.whole && held.after > 3000, `${shell}: the plain way closed ${Math.round(held.after)} ms after its end`);
  }
});

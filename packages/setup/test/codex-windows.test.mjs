// What setup does for Codex on Windows, as far as another system can show it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

// Codex starts a hook through PowerShell. PowerShell must not read and write the text itself, as a pipe would make it do:
// in the code page of a Chinese or Japanese Windows that loses letters.
test('what a hook says arrives letter by letter on a Chinese Windows', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-windows-' }), runtime = join(path, "王 O'Brien & co"), entry = join(runtime, 'integrations/codex/entry.mjs');
  const said = JSON.stringify({ text: '喝咖啡不加糖「提醒」— café 🍊 許功蓋' });
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, `console.error('not for Codex'); process.stdout.write(${JSON.stringify(said)} + '\\n' + JSON.stringify([process.argv.slice(2), process.env.NODE_OPTIONS ?? null]));`);
  const command = hookCommand({ node: process.execPath, runtime }, join(runtime, 'installation.json'), 'UserPromptSubmit'), system32 = join(process.env.SystemRoot, 'System32');
  const start = (shell, line) => spawnSync(join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"chcp 950 >nul & "${shell}" -NoProfile -NonInteractive -Command "${line}""`],
    { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, env: { ...process.env, NODE_OPTIONS: '--no-such-option' } });
  const shells = [join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe')].filter(shell => existsSync(shell));
  assert.ok(shells.length);
  for (const shell of shells) {
    const { status, stdout, stderr } = start(shell, command);
    assert.deepEqual({ status, stderr, lines: stdout.split('\n') }, { status: 0, stderr: '', lines: [said, JSON.stringify([[join(runtime, 'installation.json'), 'UserPromptSubmit'], null])] });
    // The same line with a pipe: this is what the test above would see.
    assert.notEqual(start(shell, command.replace(' 2>$null', ' 2>$null | ForEach-Object { $_ }')).stdout.split(/\r?\n/u)[0], said);
  }
});

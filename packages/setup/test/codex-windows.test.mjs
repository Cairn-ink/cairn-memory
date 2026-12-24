// What setup does for Codex on Windows, as far as another system can show it.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { withCodexInspectionEnvironment } from '../lib/codex.mjs';

test('temporary files of Windows lie below the settings that setup writes, and that does not stop it', async t => {
  const { path } = createTestWorkspace(t, { prefix: 'codex-windows-' }), home = join(path, '.codex'), temporary = join(path, 'AppData/Local/Temp');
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

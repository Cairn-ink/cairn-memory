// status says when the program that saves in the background did not start.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { hookCommand, installedStatus } from '../lib/codex-runtime.mjs';
import { messages, translator } from '../lib/messages.mjs';
import { policyPath } from '../runtime/integrations/client/automatic-policy.mjs';
import { privateWrite, trustPersonalFolder } from '../runtime/integrations/client/private-state.mjs';
import { leaveTask, takeTask, writeCredential } from '../runtime/integrations/codex/installed-state.mjs';

test('status says that saving did not start, until it does', async t => {
  trustPersonalFolder(); t.mock.method(globalThis, 'fetch', () => assert.fail('status must remain local'));
  const { path } = createTestWorkspace(t, { prefix: 'codex-background-status-' }), home = join(path, 'home'), directory = join(home, 'cairn'), root = join(path, 'root');
  await mkdir(directory, { recursive: true, mode: 0o700 }); await mkdir(root, { mode: 0o700 });
  const installation = join(directory, 'installation.json');
  const config = { version: 1, enabled: true, hostVersion: '0.166.0', codex: join(path, 'codex'), node: process.execPath,
    home, root, pairingRecord: null, usesClaude: false, endpoint: 'https://example.invalid', runtime: path, dailyCap: 200, captureExec: false };
  await privateWrite(installation, JSON.stringify(config)); await writeCredential(installation, config.endpoint, 'synthetic');
  await mkdir(join(path, 'integrations/codex'), { recursive: true }); await writeFile(join(path, 'integrations/codex/running-host-darwin.mjs'), '');
  await privateWrite(policyPath(root, config.endpoint), JSON.stringify({ version: 1, dailyCap: 200, concurrency: 2 }));
  const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact'].map(event => [event, [{ hooks: [{ command: hookCommand(config, installation, event) }] }]]));
  const says = async () => { const found = []; for (const language of ['en', 'zh']) { const lines = [], line = '  ' + messages.codex_background_stuck[language];
    await installedStatus({ home, hostVersion: '0.166.0', hostVerdict: { status: 'qualified' }, cliHost: { identity: 'a'.repeat(64), kind: 'cli' },
      write: text => lines.push(text), t: translator(language), snapshot: async () => ({ text: JSON.stringify({ hooks }) }) }); found.push(lines.includes(line)); } return found; };
  assert.deepEqual(await says(), [false, false]);
  const id = randomUUID(); await leaveTask(installation, id, 'worker', '{}');
  assert.deepEqual(await says(), [false, false]);
  const before = new Date(Date.now() - 300000); await utimes(join(directory, 'background', `${id}.worker`), before, before);
  assert.deepEqual(await says(), [true, true]);
  assert.equal(await takeTask(installation, id, 'worker'), '{}');
  assert.deepEqual(await says(), [false, false]);
});

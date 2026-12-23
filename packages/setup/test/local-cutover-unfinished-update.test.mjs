// Hooks and memory tools refuse everything until an interrupted setup is finished.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { confirm, legacyFixture, linux, operator, prepare, readJSON, setup } from './local-cutover-fix-support.mjs';

test('status says that local memory is stopped until an interrupted setup is finished', linux, async t => {
  const f = await legacyFixture(t);
  operator(f, prepare);
  operator(f, confirm);
  const record = () => readJSON(join(f.root, 'installation.json'));
  const active = /^Local cutover active\./mu;
  const stopped = () => {
    const output = operator(f, ['status'], { code: 2 });
    assert.match(output.replaceAll(/\s+/gu, ' '), /The last setup did not finish\. Until it does, local memory is stopped: new messages are not saved, and nothing is recalled\. Run the same command again, usually: npx @cairn-ink\/memory setup --local /u);
    assert.doesNotMatch(output, active);
  };
  assert.match(operator(f, ['status']), active);

  // A change of the engine that stopped half way.
  const { cutover, targetEngineId } = record().migration;
  writeFileSync(join(f.root, '.cutover-' + cutover.id, 'repair.json'),
    JSON.stringify({ version: 1, from: targetEngineId, to: targetEngineId }) + '\n', { mode: 0o600 });
  stopped();
  operator(f, setup);
  assert.match(operator(f, ['status']), active);

  // Connecting a tool again that stopped half way.
  operator(f, ['uninstall', '--local', '--yes']);
  const client = join(f.parent, 'claude-state.json');
  writeFileSync(client, JSON.stringify({ noMcp: true }));
  operator(f, setup, { code: 1 });
  writeFileSync(client, '{}');
  assert.equal(record().state, 'pending');
  stopped();
  operator(f, setup);
  assert.match(operator(f, ['status']), active);
});

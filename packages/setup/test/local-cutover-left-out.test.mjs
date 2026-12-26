import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { messages } from '../lib/messages.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';

const flat = text => text.replace(/\s+/gu, ' ');
const note = name => messages.local_cutover_left_out.en.replace('{client}', name);
const next = 'npx @cairn-ink/memory local-cutover --confirm';

test('before the upgrade, setup and status name a tool that would be left out, and the printed commands take it along',
  { skip: process.platform !== 'linux', timeout: 300000 }, t => {
    const { path } = createTestWorkspace(t, { prefix: 'left-out-' });
    for (const [first, name, later, other] of [['claude', 'Claude Code', 'codex', 'Codex'], ['codex', 'Codex', 'claude', 'Claude Code']]) {
      mkdirSync(join(path, first), { mode: 0o700 });
      const f = fixture(join(path, first), checkout, join(path, 'compile'));
      const run = command => {
        const { status, stdout, stderr } = invoke(f, command);
        assert.equal(status, 0, command + '\n' + stdout + stderr);
        return stdout;
      };
      run('setup --local --client ' + first);
      const steps = ['local-cutover --abort', 'setup --local --client ' + later, 'setup --local'];
      for (const command of ['setup --local', 'status']) {
        const output = run(command), lines = output.split('\n');
        assert.ok(flat(output).includes(note(other)) && !flat(output).includes(note(name)), output);
        const start = lines.indexOf('npx @cairn-ink/memory ' + steps[0]);
        assert.deepEqual(lines.slice(start, start + 3), steps.map(step => 'npx @cairn-ink/memory ' + step), output);
        assert.ok(start < lines.indexOf(next), output);
      }
      let output;
      for (const step of steps) output = run(step);
      assert.ok(output.split('\n').includes(next) && !/is not connected to local memory/u.test(flat(output)), output);
      run('local-cutover --confirm');
      assert.doesNotMatch(flat(run('status')), /is not connected to local memory|cannot turn on saving/u);
      const root = join(f.home, '.cairn-memory'), maintenance = readdirSync(root).filter(entry => entry.startsWith('.cutover-'));
      const journal = maintenance.map(entry => join(root, entry, `capture-${later}.json`)).find(existsSync);
      assert.ok(journal, maintenance.join());
      const { generation } = JSON.parse(readFileSync(journal));
      assert.equal(JSON.parse(readFileSync(join(root, 'capture', later, 'core-' + generation, 'binding.json'))).phase, 'armed');
      // The hooks do not read the journal. When only that file is lost, they still save, and status must not say off.
      renameSync(journal, journal + '.lost');
      const lost = invoke(f, 'status');
      assert.doesNotMatch(flat(lost.stdout), new RegExp(other + ' local capture: off', 'u'));
    }
  });

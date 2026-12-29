import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { messages } from '../lib/messages.mjs';
import { checkout, fixture, invoke } from './capture-decision-model.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const nothingToSay = `Cairn.ink Memory ${version} Local cutover active. Restart your MCP clients.`;
const cannotSave = name => messages.local_capture_client_added.en.replace('{client}', name);

test('status says when a tool that was added later is not saved, and nothing when every tool is',
  { skip: process.platform !== 'linux', timeout: 300000 }, t => {
    const { path } = createTestWorkspace(t, { prefix: 'late-tool-' });
    function home(name) {
      mkdirSync(join(path, name), { mode: 0o700 });
      const f = fixture(join(path, name), checkout, join(path, 'compile'));
      return { ...f, run(command) {
        const { status, stdout, stderr } = invoke(f, command);
        assert.equal(status, 0, stdout + stderr);
        return stdout.trim().replace(/\s+/gu, ' ');
      } };
    }
    const both = home('both');
    both.run('setup --local');
    assert.equal(both.run('status'), nothingToSay);
    for (const [later, name, first] of [['codex', 'Codex', 'Claude Code'], ['claude', 'Claude Code', 'Codex']]) {
      const f = home(later), binary = join(f.bin, later);
      renameSync(binary, binary + '.away');
      f.run('setup --local');
      assert.equal(f.run('status'), nothingToSay);
      renameSync(binary + '.away', binary);
      const setup = f.run('setup --local');
      assert.ok(setup.includes(`${name} local capture: off (off).`) && setup.includes(cannotSave(name)), setup);
      assert.equal(f.run('status'), `${nothingToSay} ${name} local capture: off (off). ${cannotSave(name)}`);
      // A person who turned saving off does not need the reason.
      f.run('config --local-capture off');
      const off = f.run('status');
      for (const tool of [name, first]) assert.ok(off.includes(`${tool} local capture: off (off).`), off);
      assert.ok(!off.includes(cannotSave(name)), off);
    }
  });

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { claude, confirm, installer, launch, legacyFixture, operator, prepare, setup, tool } from './local-cutover-fix-support.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 180000 };

// The shared program of the old version can need more than the five seconds that setup waits, for example
// while it forgets a large memory. Running setup again finishes the upgrade, so setup must say that.
test('an upgrade that cannot stop the old program yet says to retry, and the retry finishes', linux, async t => {
  const f = await legacyFixture(t, { both: true });
  operator(f, prepare);
  operator(f, confirm);
  const database = claude(f).args[2];
  const lookup = () => {
    const { command: node, args: [entry, ...args] } = claude(f);
    const input = tool('find_memory_candidates', { query: 'synthetic', intent: 'current', types: ['memory'] });
    const answer = launch(f, entry, args, { node, input });
    return [answer.status, answer.stdout.includes('"result"')];
  };
  assert.deepEqual(lookup(), [0, true]);
  const programs = () => execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .filter(line => line.includes('daemon-worker.mjs') && line.includes(database)).map(line => Number.parseInt(line, 10));
  const running = programs();
  assert.equal(running.length, 1);
  process.kill(running[0], 'SIGSTOP');
  let first;
  try { first = launch(f, installer, [...setup, '--lang', 'en']); }
  finally { process.kill(running[0], 'SIGCONT'); }
  assert.equal(first.status, 2, first.stdout + first.stderr);
  const said = (first.stdout + first.stderr).replace(/\s+/gu, ' ');
  assert.match(said, /The legacy daemon is still running\. Close local Cairn sessions, then retry\./u);
  assert.match(said, /Rerun to continue: npx @cairn-ink\/memory setup --local/u);
  assert.doesNotMatch(said, /local_recovery_required|Open an issue/u);
  assert.match(operator(f, setup), /Claude Code/u);
  assert.deepEqual(lookup(), [0, true]);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { claude, confirm, legacyFixture, linux, operator, setup, tool } from './local-cutover-fix-support.mjs';

function client(t, f, env = {}) {
  const { command, args } = claude(f);
  const child = spawn(command, args, { env: { ...f.env, ...env }, cwd: f.parent, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let stderr = '', id = 0;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async call(name, args) {
      child.stdin.write(tool(name, args, ++id));
      const { value, done } = await lines.next();
      assert.equal(done, false, stderr);
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      return JSON.parse(reply.result.content[0].text);
    },
    async close() {
      child.stdin.end();
      assert.deepEqual(await exited, [0, null], stderr);
      return stderr;
    },
  };
}

test('direct reads succeed right after a daemon forget and during the warm-up that follows', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  operator(f, ['daemon', 'stop', '--local']);
  const daemon = client(t, f);
  const direct = client(t, f, { NODE_OPTIONS: '--max-old-space-size=4096' });
  const errors = [];
  let directReads = 0, busyReads = 0;

  function checkRead(result, marker, label, visible) {
    directReads++;
    if (result.error?.code === 'storage_busy') busyReads++;
    if (result.ok !== true || JSON.stringify(result).includes(marker) !== visible) {
      errors.push(`${label}: ${JSON.stringify(result)}`);
    }
  }

  // The failure seen in CI came from a read right after the daemon acknowledged
  // a forget, so most cycles read at once; the rest cover the warm-up after it.
  const delays = [...Array(16).fill(0), 100, 250, 500, 1000, 1500, 1750, 2000];
  for (const delay of delays) {
    // Letters only: nine or more digits in a row are saved masked, as a phone number.
    const marker = 'Synthetic-forget-marker-' + randomBytes(8).toString('hex').replace(/\d/gu, digit => 'ghijklmnop'[digit]);
    const saved = await daemon.call('remember_memory', { content: marker + ' is a synthetic note.' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const read = () => direct.call('read_memory_context', { query: marker, types: ['memory'], intent: 'current' });
    checkRead(await read(), marker, `${delay} ms before forget`, true);
    const { id: memoryId, revision: expectedRevision } = saved.value.memory;
    const forgotten = await daemon.call('forget_memory', { memoryId, expectedRevision });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    await setTimeout(delay);
    checkRead(await read(), marker, `${delay} ms after forget`, false);
  }

  const running = JSON.parse(operator(f, ['daemon', 'status', '--local'])).daemons.filter(row => row.running);
  assert.deepEqual(running.map(row => row.attached_sessions), [1]);
  assert.match(await direct.close(), /daemon_node_injection/u);
  await daemon.close();
  t.diagnostic(`${directReads} direct reads, ${busyReads} storage_busy`);
  assert.deepEqual(errors, []);
});

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { claude, confirm, installer, launch, legacyFixture, linux, operator, rpc, setup, tool } from './local-cutover-fix-support.mjs';

// An active local cutover must keep serving MCP when the client starts with
// injected Node or loader settings. The shared daemon never inherits them: the
// client is served in-process, as installer 0.6.12 did.
const fallback = 'cairn_daemon_fallback:daemon_node_injection';
const daemons = f => JSON.parse(operator(f, ['daemon', 'status', '--local'])).daemons.filter(row => row.running);

function serve(f, { env = {}, preload } = {}) {
  const { command: node, args: [entry, ...vector] } = claude(f);
  const input = rpc('tools/list', {}, 1) +
    tool('remember_memory', { content: 'Synthetic injection-fallback garnet.' }, 2) +
    tool('read_memory_context', { query: 'garnet', types: ['memory'], intent: 'current' }, 3);
  const result = launch(f, entry, vector, { env, preload, input, node });
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { status: result.status, stderr: result.stderr, replies };
}

function assertServed(reply, label) {
  assert.equal(reply.status, 0, label + '\n' + reply.stderr);
  const byId = new Map(reply.replies.map(row => [row.id, row]));
  assert.ok(byId.get(1)?.result?.tools?.some(entry => entry.name === 'read_memory_context'), label + ' tools/list');
  assert.equal(JSON.parse(byId.get(2).result.content[0].text).ok, true, label + ' remember_memory');
  assert.match(byId.get(3).result.content[0].text, /garnet/u, label + ' read_memory_context');
}

test('injected Node or loader settings are served in-process and never reach the daemon', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  operator(f, ['daemon', 'stop', '--local']);
  assert.deepEqual(daemons(f), []);
  const preload = join(f.parent, 'synthetic-preload.mjs');
  writeFileSync(preload, '// Synthetic client preload.\n', { mode: 0o600 });
  for (const [label, options] of [
    ['NODE_OPTIONS', { env: { NODE_OPTIONS: '--max-old-space-size=4096' } }],
    ['LD_LIBRARY_PATH', { env: { LD_LIBRARY_PATH: join(f.parent, 'synthetic-lib') } }],
    ['--import preload', { preload }],
  ]) {
    const reply = serve(f, options);
    assertServed(reply, label);
    assert.ok(reply.stderr.includes(fallback), label + '\n' + reply.stderr);
    // No daemon was started from, or attached to, the injected client.
    assert.deepEqual(daemons(f), [], label);
  }
  const clean = serve(f);
  assertServed(clean, 'clean');
  assert.ok(!clean.stderr.includes('cairn_daemon_fallback'), clean.stderr);
  assert.equal(daemons(f).length, 1, 'a clean client still uses the daemon');
  // With the daemon running, an injected client still does not attach to it.
  const injected = serve(f, { env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  assertServed(injected, 'injected with daemon');
  assert.ok(injected.stderr.includes(fallback), injected.stderr);
});

test('status says MCP serves in-process when injected settings are present', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  assert.doesNotMatch(operator(f, ['status']), /daemon skipped/u);
  const result = launch(f, installer, ['status', '--lang', 'en'], { env: { LD_LIBRARY_PATH: join(f.parent, 'synthetic-lib') } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /MCP serves in-process \(daemon skipped: daemon_node_injection\)/u);
});

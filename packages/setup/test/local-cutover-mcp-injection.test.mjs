import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';
import { claude, confirm, installer, launch, legacyFixture, linux, operator, rpc, setup, tool } from './local-cutover-fix-support.mjs';

// An active local cutover must keep serving MCP when the client starts with
// injected Node or loader settings. The shared daemon never inherits them: the
// client is served in-process, as installer 0.6.12 did.
const fallback = 'cairn_daemon_fallback:daemon_node_injection';
const running = f => JSON.parse(operator(f, ['daemon', 'status', '--local'])).daemons.filter(row => row.running);

// A long-lived MCP client, so daemon attachment is observed while it serves.
const children = new Set();
// Every client is killed at test teardown, so a failed assertion cannot leave
// one running with its stdin open.
afterEach(() => { for (const child of children) child.kill('SIGKILL'); children.clear(); });

function client(f, { env = {}, preload } = {}) {
  const { command: node, args: [entry, ...vector] } = claude(f);
  const child = spawn(node, [...(preload ? ['--import', preload] : []), entry, ...vector],
    { env: { ...f.env, ...env }, cwd: f.parent, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', stderr = '';
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const reply = JSON.parse(buffer.slice(0, end));
      waiting.get(reply.id)?.(reply);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  children.add(child);
  const exited = new Promise(resolve => child.once('exit', code => { children.delete(child); resolve(code); }));
  let id = 0;
  const send = line => new Promise((resolve, reject) => {
    const current = JSON.parse(line).id;
    const timer = setTimeout(() => reject(new Error('no reply to ' + line + '\n' + stderr)), 45000);
    waiting.set(current, reply => { clearTimeout(timer); resolve(reply); });
    child.stdin.write(line);
  });
  return {
    list: () => send(rpc('tools/list', {}, ++id)),
    call: async (name, args) => JSON.parse((await send(tool(name, args, ++id))).result.content[0].text),
    async close() { child.stdin.end(); return { code: await exited, stderr }; },
  };
}

// A post-forget read must succeed; a refused read would hide nothing.
async function readsWithout(c, text, label) {
  const read = await c.call('read_memory_context', { query: text, types: ['memory'], intent: 'current' });
  assert.equal(read.ok, true, label + ': ' + JSON.stringify(read));
  assert.doesNotMatch(JSON.stringify(read), new RegExp(text, 'u'), label);
}

async function assertServes(c, label) {
  assert.ok((await c.list()).result.tools.some(entry => entry.name === 'read_memory_context'), label + ' tools/list');
  assert.equal((await c.call('remember_memory', { content: 'Synthetic injection-fallback garnet.' })).ok, true, label);
  assert.match(JSON.stringify(await c.call('read_memory_context', { query: 'garnet', types: ['memory'], intent: 'current' })),
    /garnet/u, label + ' read_memory_context');
}

async function activeFixture(t) {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  operator(f, ['daemon', 'stop', '--local']);
  assert.deepEqual(running(f), []);
  return f;
}

test('injected Node or loader settings are served in-process and never reach the daemon', linux, async t => {
  const f = await activeFixture(t);
  const preload = join(f.parent, 'synthetic-preload.mjs');
  writeFileSync(preload, '// Synthetic client preload.\n', { mode: 0o600 });
  for (const [label, options] of [
    ['NODE_OPTIONS', { env: { NODE_OPTIONS: '--max-old-space-size=4096' } }],
    ['LD_LIBRARY_PATH', { env: { LD_LIBRARY_PATH: join(f.parent, 'synthetic-lib') } }],
    ['--import preload', { preload }],
  ]) {
    const injected = client(f, options);
    await assertServes(injected, label);
    // While it serves, no daemon was started from, or attached to, this client.
    assert.deepEqual(running(f), [], label);
    const { code, stderr } = await injected.close();
    assert.equal(code, 0, label + '\n' + stderr);
    assert.ok(stderr.includes(fallback), label + '\n' + stderr);
  }
  const clean = client(f);
  await assertServes(clean, 'clean');
  const [daemon] = running(f);
  assert.equal(daemon?.attached_sessions, 1, 'a clean client is attached to the daemon');
  // With the daemon running, an injected client still does not attach to it.
  const injected = client(f, { env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  await assertServes(injected, 'injected with daemon');
  assert.equal(running(f)[0]?.attached_sessions, 1, 'only the clean client is attached');
  const closedInjected = await injected.close();
  assert.ok(closedInjected.stderr.includes(fallback), closedInjected.stderr);
  const closedClean = await clean.close();
  assert.equal(closedClean.code, 0, closedClean.stderr);
  assert.ok(!closedClean.stderr.includes('cairn_daemon_fallback'), closedClean.stderr);
});

test('a forget in either session leaves no forgotten text on disk and is hidden in the other', linux, async t => {
  const f = await activeFixture(t);
  const { args } = claude(f);
  const store = args[args.indexOf('--db') + 1];
  const marker = 'Synthetic-forget-marker-' + randomBytes(8).toString('hex');
  const onDisk = () => ['', '-wal', '-shm', '-journal'].map(suffix => store + suffix).filter(existsSync)
    .filter(path => readFileSync(path).includes(marker));
  const clean = client(f), injected = client(f, { env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
  try {
    const saved = await clean.call('remember_memory', { content: marker + ' is a synthetic note.' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    // The in-process session reads the store and keeps it open.
    assert.match(JSON.stringify(await injected.call('read_memory_context', { query: marker, types: ['memory'], intent: 'current' })),
      new RegExp(marker, 'u'));
    assert.equal(running(f)[0]?.attached_sessions, 1);
    const { id: memoryId, revision: expectedRevision } = saved.value.memory;
    const forgotten = await clean.call('forget_memory', { memoryId, expectedRevision });
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.deepEqual(onDisk(), [], 'forgotten text stayed on disk after the daemon acknowledged the forget');
    await readsWithout(injected, marker, 'direct session after daemon forget');
    // The reverse: the in-process session forgets, the daemon session no longer sees it.
    const second = marker + '-direct';
    const kept = await injected.call('remember_memory', { content: second + ' is a synthetic note.' });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    assert.match(JSON.stringify(await clean.call('read_memory_context', { query: second, types: ['memory'], intent: 'current' })),
      new RegExp(second, 'u'));
    const dropped = await injected.call('forget_memory', { memoryId: kept.value.memory.id, expectedRevision: kept.value.memory.revision });
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.deepEqual(onDisk().filter(path => readFileSync(path).includes(second)), [], 'direct forget left text on disk');
    await readsWithout(clean, second, 'daemon session after direct forget');
  } finally {
    await injected.close();
    await clean.close();
  }
});

test('status says MCP serves in-process when injected settings are present', linux, async t => {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  assert.doesNotMatch(operator(f, ['status']), /daemon skipped/u);
  const result = launch(f, installer, ['status', '--lang', 'en'], { env: { LD_LIBRARY_PATH: join(f.parent, 'synthetic-lib') } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout.replace(/\s+/gu, ' '),
    /MCP clients started with this environment are served in-process \(daemon skipped: daemon_node_injection\)/u);
});

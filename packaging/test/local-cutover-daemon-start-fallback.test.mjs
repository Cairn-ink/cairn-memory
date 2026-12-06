import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { afterEach } from 'node:test';
import { claude, confirm, launch, legacyFixture, linux, operator, rpc, setup, tool } from '../../packages/setup/test/local-cutover-fix-support.mjs';

const timeoutFallback = 'cairn_daemon_fallback:daemon_connect_timeout';
const children = new Set();
afterEach(async () => {
  for (const { child, closed } of children) {
    child.kill('SIGKILL');
    await closed;
  }
});

function client(f, env = {}) {
  const { command, args } = claude(f);
  const child = spawn(command, args, { env: { ...f.env, ...env }, cwd: f.parent, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const replies = [], waiting = new Map();
  const fallback = Promise.withResolvers();
  child.stdin.on('error', () => {}); // The close result also reports a refused startup.
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    replies.push(reply);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr += chunk;
    if (stderr.includes(timeoutFallback)) fallback.resolve();
  });
  const closed = new Promise(resolve => child.once('close', code => {
    children.delete(session);
    resolve({ code, stderr });
  }));
  const session = { child, closed };
  children.add(session);
  const beforeClose = (pending, label) => Promise.race([pending, closed.then(result => {
    assert.fail(label + ' missing before exit ' + result.code + '\n' + result.stderr);
  })]);
  const reply = id => beforeClose(new Promise(resolve => {
    const received = replies.find(row => row.id === id);
    if (received) resolve(received);
    else waiting.set(id, resolve);
  }), 'reply ' + id);
  let id = 0;
  return {
    replies,
    reply,
    write: bytes => child.stdin.write(bytes),
    fallback: () => beforeClose(fallback.promise, timeoutFallback),
    async call(name, args) {
      const requestId = ++id;
      child.stdin.write(tool(name, args, requestId));
      return toolResult(await reply(requestId));
    },
    close() { child.stdin.end(); return closed; },
  };
}

const toolResult = reply => {
  assert.ok(reply.result?.content?.[0], JSON.stringify(reply));
  return JSON.parse(reply.result.content[0].text);
};
const readArgs = query => ({ query, types: ['memory'], intent: 'current' });

async function activeFixture(t) {
  const f = await legacyFixture(t);
  assert.match(operator(f, setup), /Local cutover verified/u);
  operator(f, confirm);
  operator(f, ['daemon', 'stop', '--local']);
  return f;
}

function failDaemonStart(f) {
  const [entry] = claude(f).args;
  const worker = join(dirname(entry), 'daemon-worker.mjs');
  assert.ok(existsSync(worker), worker);
  writeFileSync(worker, 'process.exit(1);\n');
}

test('daemon startup timeout replays requests in order and continues through a split frame', linux, async t => {
  const f = await activeFixture(t);
  failDaemonStart(f);
  const c = client(f);
  const marker = 'Synthetic fallback garnet 礦石';
  const request = Buffer.from(tool('read_memory_context', readArgs('garnet 礦石'), 4));
  const split = request.indexOf('礦') + 1;
  c.write(rpc('initialize', { protocolVersion: '2025-03-26' }, 1) +
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' +
    rpc('tools/list', {}, 2) + tool('remember_memory', { content: marker }, 3));
  c.write(request.subarray(0, split));
  await c.fallback();
  c.write(request.subarray(split));
  assert.equal((await c.reply(1)).result.protocolVersion, '2025-03-26');
  assert.ok((await c.reply(2)).result.tools.some(row => row.name === 'remember_memory'));
  assert.equal(toolResult(await c.reply(3)).ok, true);
  assert.ok(JSON.stringify(toolResult(await c.reply(4))).includes(marker));
  const { code, stderr } = await c.close();
  assert.equal(code, 0, stderr);
  assert.deepEqual(c.replies.map(reply => reply.id), [1, 2, 3, 4]);
});

test('daemon startup timeout replays requests after stdin has closed', linux, async t => {
  const f = await activeFixture(t);
  failDaemonStart(f);
  const c = client(f);
  c.write(rpc('initialize', { protocolVersion: '2025-03-26' }, 1) + rpc('tools/list', {}, 2));
  const { code, stderr } = await c.close();
  assert.equal(code, 0, stderr);
  assert.ok(stderr.includes(timeoutFallback), stderr);
  assert.deepEqual(c.replies.map(reply => reply.id), [1, 2]);
  assert.ok(c.replies[1].result.tools.some(row => row.name === 'read_memory_context'));
});

test('an inactive store is refused without serving MCP tools', linux, async t => {
  const f = await activeFixture(t);
  const { command: node, args: [entry, ...vector] } = claude(f);
  vector[vector.indexOf('--db') + 1] = f.database;
  const result = launch(f, entry, vector, { node, input: rpc('tools/list', {}) });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'daemon_active_store');
});

test('forget in a startup fallback clears the store files while a second client holds them open', linux, async t => {
  const f = await activeFixture(t);
  failDaemonStart(f);
  const { args } = claude(f);
  const store = args[args.indexOf('--db') + 1];
  const marker = 'Synthetic-timeout-forget-' + randomBytes(8).toString('hex');
  const onDisk = () => ['', '-wal', '-shm'].map(suffix => store + suffix).filter(existsSync)
    .filter(path => readFileSync(path).includes(marker));
  const c = client(f);
  const saved = await c.call('remember_memory', { content: marker + ' is a synthetic note.' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  await c.fallback();
  const holder = client(f, { NODE_OPTIONS: '--max-old-space-size=4096' });
  assert.ok(JSON.stringify(await holder.call('read_memory_context', readArgs(marker))).includes(marker));
  assert.ok(onDisk().length, 'the remembered marker is present before forget');
  const { id: memoryId, revision: expectedRevision } = saved.value.memory;
  const forgotten = await c.call('forget_memory', { memoryId, expectedRevision });
  assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
  assert.deepEqual(onDisk(), []);
  const read = await holder.call('read_memory_context', readArgs(marker));
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.ok(!JSON.stringify(read).includes(marker));
  const results = await Promise.all([c.close(), holder.close()]);
  for (const { code, stderr } of results) assert.equal(code, 0, stderr);
});

test('daemon startup timeout replays every request sent under stdin backpressure', linux, async t => {
  const f = await activeFixture(t);
  failDaemonStart(f);
  const c = client(f);
  // About 300 KB of complete frames before the refusal fills the forwarder's
  // stream buffers, so stdin is paused when the daemon path refuses.
  const pad = 'p'.repeat(60_000);
  const ids = [1, 2, 3, 4, 5];
  for (const id of ids) c.write(rpc('tools/list', { cursor: pad + id }, id));
  await c.fallback();
  for (const id of ids) assert.ok(await c.reply(id), 'reply ' + id);
  const { code, stderr } = await c.close();
  assert.equal(code, 0, stderr);
  assert.deepEqual(c.replies.map(reply => reply.id), ids);
});

test('a daemon_active_store refusal from connect never falls back to in-process serving', linux, async t => {
  const f = await activeFixture(t);
  // Make connect() refuse with daemon_active_store while the store's authority
  // is still active, so only the fallback's exclusion can stop serving.
  const [entry] = claude(f).args;
  const source = readFileSync(entry.replace(/cli\.mjs$/u, 'daemon-entry.mjs'), 'utf8');
  const guard = "if (!identity.eligible || canonical(identity.record.store) !== canonical(store)) throw refuse('daemon_active_store');";
  assert.ok(source.includes(guard), 'the installed connect() guard is present');
  writeFileSync(entry.replace(/cli\.mjs$/u, 'daemon-entry.mjs'), source.replace(guard, "throw refuse('daemon_active_store');"));
  const { command: node, args: [cli, ...vector] } = claude(f);
  const result = launch(f, cli, vector, { node, input: rpc('tools/list', {}, 1) });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(!result.stderr.includes('cairn_daemon_fallback'), result.stderr);
  assert.equal(result.stderr.trim(), 'daemon_active_store');
});

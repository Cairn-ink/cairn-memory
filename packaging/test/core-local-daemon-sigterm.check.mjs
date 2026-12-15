import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test, { after, before, describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createIdentity } from '../../adapters/mcp/local-daemon-identity.mjs';
import { verifiedOwner } from '../../adapters/mcp/local-daemon-liveness.mjs';
import { endpointPaths, identityKey, readPrivate } from '../../adapters/mcp/local-daemon-state.mjs';
import { authenticateClient } from '../../adapters/mcp/local-daemon-wire.mjs';
import { readEntry } from '../../packages/adapter-sqlite/src/memory-rows.mjs';
import { activeCutoverTarget } from '../../packages/setup/lib/local-cutover-command.mjs';
import { readDescriptor, vectorArguments } from '../../packages/setup/lib/local-descriptor.mjs';
import { confirm, legacyFixture, linux, operator, prepare, readJSON, tool } from '../../packages/setup/test/local-cutover-fix-support.mjs';
import { managedGeneration } from '../core-local/daemon-authority.mjs';
import { identityPrefix, installedDaemonRuntime, ownedRuntimeFiles } from './fixtures/installed-daemon-runtime.mjs';
import { isolatedEnv, withStdio } from './fixtures/local-host-wire-replay.mjs';

async function until(check, message) {
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(message);
}

function value(reply) {
  assert.ok(reply.result?.content?.[0], JSON.stringify(reply.error));
  const body = JSON.parse(reply.result.content[0].text);
  assert.equal(body.ok, true, JSON.stringify(body.error));
  return body.value;
}

// Keep the transport open until the worker drops it. A forwarder would
// immediately reconnect and could replace the endpoint under inspection.
async function attach(t, paths, descriptor) {
  const socket = createConnection(paths.socket);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await authenticateClient(socket, descriptor, descriptor.identity, performance.now() + 2000);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  let id = 0;
  return { socket, async save(content) {
    socket.write(tool('remember_memory', { content }, ++id));
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done, false, 'session closed before save reply');
      const reply = JSON.parse(line.value);
      if (reply.id === undefined) continue;
      assert.equal(reply.id, id);
      return { id: value(reply).memory.id, content };
    }
  } };
}

describe('installed local worker shutdown', linux, () => {
  let f, runtime, cleanup, paths, entry, worker, args, database, scope, firstOwner;
  const saved = [];
  const stopCommand = () => JSON.parse(operator(f, ['daemon', 'stop', '--local']));
  before(async () => {
    runtime = await installedDaemonRuntime();
    f = await legacyFixture({ after: fn => { cleanup = fn; } });
    operator(f, prepare);
    operator(f, confirm);
    const installation = await readDescriptor(f.root, { allowV2: true });
    database = await activeCutoverTarget(f.root, installation);
    [entry, ...args] = vectorArguments(f.root, { ...installation,
      engineId: installation.migration.targetEngineId, databasePath: database });
    scope = { owner: installation.ownerId, namespace: 'personal\0' };
    worker = join(dirname(entry), 'daemon-worker.mjs');
    const root = dirname(dirname(dirname(entry)));
    const { digest } = await createIdentity(args, {
      root, build: managedGeneration(root).build, key: await identityKey(runtime.directory),
      environment: isolatedEnv(f.home), node: { executable: process.execPath, version: process.version, execArgv: [] },
      // The worker binds its linked-card mode into its identity.
      allowLinkedCards: true,
    });
    paths = endpointPaths(runtime.directory, digest);
  });

  after(async () => {
    try {
      await cleanup?.();
      if (!paths) return;
      // A failed drain can also leave the lock's owner and reaper files.
      const prefix = identityPrefix(paths.ready.split('/').at(-1));
      const mutate = ownedRuntimeFiles(runtime.directory, { prefixes: new Set([prefix]) });
      for (const name of readdirSync(runtime.directory.path)) {
        if (identityPrefix(name) === prefix) await mutate('remove', name);
      }
    } finally { await runtime?.finish(); }
  });

  function verifiedDescriptor(pid) {
    const descriptor = readJSON(paths.ready);
    const { owner } = descriptor;
    if (pid !== undefined) assert.equal(owner.pid, pid);
    assert.equal(verifiedOwner(owner), true);
    const argv = readFileSync(`/proc/${owner.pid}/cmdline`, 'utf8').split('\0');
    assert.equal(argv[0], process.execPath);
    assert.deepEqual(argv.slice(-args.length - 2), [worker, ...args, '']);
    return descriptor;
  }

  function primaryText(id) {
    const copy = join(f.parent, 'primary.sqlite');
    copyFileSync(database, copy);
    const db = new DatabaseSync(pathToFileURL(copy).href + '?immutable=1', { readOnly: true });
    try { return readEntry(db, scope, id)?.row.text; }
    finally { db.close(); }
  }

  async function drain(t, { cli = false, detach = false } = {}) {
    // Own the installed worker directly so its actual exit is observable.
    const child = spawn(process.execPath, [worker, ...args], { cwd: f.home, env: isolatedEnv(f.home), stdio: 'inherit' });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(verifiedDescriptor(child.pid).owner.pid, 'SIGTERM');
        await exit;
      }
    });
    await until(() => existsSync(paths.ready) && readJSON(paths.ready).owner.pid === child.pid, 'worker ready');
    const descriptor = verifiedDescriptor(child.pid);
    const session = await attach(t, paths, descriptor);
    if (!cli && !detach) {
      firstOwner = descriptor.owner;
      saved.push(await session.save('A lapis heron landed by the river.'));
      saved.push(await session.save('A lapis feather floated downstream.'));
    }
    const marker = await session.save('The lapis marker is ' + randomUUID());
    saved.push(marker);
    assert.equal(primaryText(marker.id), undefined, 'new memory is still in the WAL');
    if (cli) await attach(t, paths, descriptor);
    if (detach) {
      session.socket.end();
      await until(() => readJSON(paths.stamp).attachedSessions === 0, 'session detached');
    }
    assert.equal(readJSON(paths.stamp).attachedSessions, detach ? 0 : cli ? 2 : 1);
    assert.equal(readJSON(paths.lock).pid, child.pid);
    const { owner } = verifiedDescriptor(child.pid);
    const start = performance.now();
    const result = cli ? stopCommand() : process.kill(owner.pid, 'SIGTERM');
    const [code, signal] = await exit;
    const elapsed = performance.now() - start;
    const log = await readPrivate(runtime.directory, paths.log, { fileClass: 'log' });
    const codes = log.trim().split('\n').slice(-3);
    t.diagnostic(JSON.stringify({ code, signal, elapsedMs: Math.round(elapsed), result, codes }));
    assert.equal(signal, null);
    assert.equal(code, 0, 'worker exit code');
    assert.ok(elapsed < 4000, 'drained before watchdog');
    if (cli) assert.deepEqual(result, { stopped: 1, still_running: 0 });
    assert.deepEqual(codes, ['daemon_ready', 'daemon_draining', 'daemon_exit']);
    for (const key of ['ready', 'stamp', 'socket', 'lock']) assert.equal(existsSync(paths[key]), false, key + ' removed');
    assert.equal(primaryText(marker.id), marker.content, 'WAL checkpointed into the primary file');
  }

  test('SIGTERM drains an attached session', t => drain(t));

  test('the next session finds and reads every saved memory on its first requests', async () => {
    await withStdio(entry, args, f.home, async request => {
      const query = { query: 'lapis', types: ['memory'], intent: 'current', semantic: false };
      const call = async name => value(await request('tools/call', { name, arguments: query }));
      const found = await call('find_memory_candidates');
      const read = await call('read_memory_context');
      assert.notDeepEqual(verifiedDescriptor().owner, firstOwner);
      assert.equal(saved.length, 3);
      assert.deepEqual(found.items.map(item => item.ref.memoryId).sort(), saved.map(item => item.id).sort());
      assert.deepEqual(read.items.map(item => item.body).sort(), saved.map(item => item.content).sort());
    });
    verifiedDescriptor();
    assert.equal(stopCommand().stopped, 1);
  });

  test('daemon stop drains attached sessions', t => drain(t, { cli: true }));
  test('SIGTERM drains after the last session detaches', t => drain(t, { detach: true }));
});

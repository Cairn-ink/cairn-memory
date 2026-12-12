import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { serveStdio } from '../core-local/host.mjs';
import { sharedStorage } from '../core-local/shared-storage.mjs';
import { truncateWal } from '../core-local/wal-checkpoint.mjs';

async function fixture(t, { authorize = () => {}, truncate, closing, serve = serveStdio } = {}) {
  const file = scratch();
  const shared = sharedStorage(authorize, file.path, { truncate: truncate && (() => truncate(file.path)), closing });
  const input = new PassThrough(), output = new PassThrough();
  let id = 0, runtime, opened = 0, reopening;
  Object.defineProperty(shared, 'runtime', {
    get: () => runtime,
    set(value) { runtime = value; if (value) opened++; },
  });
  const afterForget = shared.afterForget;
  if (afterForget) t.mock.method(shared, 'afterForget', () => { reopening = afterForget(); });
  const serving = serve(input, output, { database: file.path, owner: 'owner', warmSchedule: () => () => {} }, { shared });
  t.after(async () => {
    input.end();
    try { await serving; }
    finally {
      try { await shared.close(); }
      finally { output.end(); file.remove(); }
    }
  });

  async function call(name, args, onReply) {
    const reply = new Promise(resolve => output.once('data', frame => {
      onReply?.();
      resolve(JSON.parse(frame));
    }));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const { result, error } = await reply;
    assert.ok(result, JSON.stringify(error));
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.value;
  }
  const remember = async content => (await call('remember_memory', { content })).memory;
  const forget = ({ id, revision }, onReply) => call('forget_memory', { memoryId: id, expectedRevision: revision }, onReply);
  const memories = [await remember('A petrel watches the inlet.'), await remember('A swift flies over the cliffs.')];
  assert.equal(opened, 1);
  return { shared, memories, forget, database: file.path, get opened() { return opened; },
    get reopening() { return reopening; } };
}

test('two forgets reopen only after each checkpoint and leave a single live writer', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let checkpoints = 0;
  const host = await fixture(t, { async truncate(database) {
    checkpoints++;
    assert.equal(host.shared.runtime, undefined);
    if (checkpoints === 1) {
      entered.resolve();
      await finish.promise;
    }
    await truncateWal(database);
  } });
  let replied = false;
  const forgetting = host.forget(host.memories[0], () => { replied = true; });
  try {
    const checkpointStarted = await Promise.race([entered.promise.then(() => true), forgetting.then(() => false)]);
    assert.equal(checkpointStarted, true);
    assert.equal(replied, false);
    assert.equal(host.opened, 1);
  } finally { finish.resolve(); }
  assert.equal((await forgetting).forgotten, true);
  assert.ok(host.reopening, 'the forget reply starts a reopen');
  await host.reopening;
  const second = await host.shared.runtime;
  assert.equal(host.opened, 2);
  assert.ok(second);
  assert.equal((await host.forget(host.memories[1])).forgotten, true);
  await host.reopening;
  assert.equal(checkpoints, 2);
  assert.equal(host.opened, 3);
  const third = await host.shared.runtime;
  assert.ok(third);
  assert.notEqual(third, second);
  await assert.rejects(async () => {
    await (await openSqliteAdapter(host.database)).close();
  }, { code: 'storage_busy' });
});

test('a stop during storage_busy back-off prevents another open attempt', async t => {
  const adapter = new URL('../core-local/adapter-slot.mjs', import.meta.url);
  const hostEntry = new URL('../core-local/host.mjs?observe-open', import.meta.url);
  const opener = 'data:text/javascript,' + encodeURIComponent(`
    import { openStorage as open } from ${JSON.stringify(adapter.href)};
    export let attempts = 0;
    export const busy = Promise.withResolvers();
    export async function openStorage(...args) {
      attempts++;
      try { return await open(...args); }
      catch (error) {
        if (error.code === 'storage_busy') setImmediate(() => busy.resolve(attempts));
        throw error;
      }
    }
  `);
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === hostEntry.href && specifier === './adapter-slot.mjs') return next(opener, context);
    return next(specifier, context);
  } });
  let writer;
  try {
    const { serveStdio: serve } = await import(hostEntry.href);
    const observer = await import(opener);
    const host = await fixture(t, { serve, async truncate(database) {
      await truncateWal(database);
      writer = await openSqliteAdapter(database);
    } });
    assert.equal(observer.attempts, 1);
    assert.equal((await host.forget(host.memories[0])).forgotten, true);
    assert.equal(await Promise.race([observer.busy.promise, host.reopening.then(() => undefined)]), 2,
      'the competing writer made the first reopen attempt busy');
    const stopping = host.shared.close();
    await writer.close();
    writer = undefined;
    await stopping;
    assert.equal(observer.attempts, 2, 'stop prevents a second reopen attempt');
    assert.equal(host.shared.runtime, undefined);
  } finally {
    hook.deregister();
    await writer?.close();
  }
});

test('authority withdrawn before or after the reopen leaves no writer', async t => {
  for (const allowed of [0, 1]) {
    await t.test(allowed ? 'refused after opening' : 'refused before opening', async t => {
      let withdrawn, checks = 0;
      const host = await fixture(t, { authorize() {
        if (withdrawn && checks++ >= allowed) throw new Error('authority withdrawn');
      } });
      await host.forget(host.memories[0], () => { withdrawn = true; });
      await host.reopening;
      assert.equal(checks, allowed + 1);
      assert.equal(host.opened, 1 + allowed);
      assert.equal(host.shared.runtime, undefined);
      const probe = await openSqliteAdapter(host.database);
      await probe.close();
    });
  }
});

test('a stop during pre-open authority skips the reopen and a stop during open closes it', async t => {
  for (const stopDuringOpen of [false, true]) {
    await t.test(stopDuringOpen ? 'stop during open' : 'stop before open', async t => {
      let afterReply = false, stopping = false;
      const checking = Promise.withResolvers();
      const preOpen = Promise.withResolvers();
      const host = await fixture(t, {
        closing: () => stopping,
        authorize() {
          if (afterReply) { checking.resolve(); return preOpen.promise; }
        },
      });
      await host.forget(host.memories[0], () => { afterReply = true; });
      try {
        assert.equal(await Promise.race([checking.promise.then(() => true), turn(false)]), true);
        if (stopDuringOpen) {
          preOpen.resolve();
          for (let step = 0; host.opened === 1 && step < 10; step++) await Promise.resolve();
          assert.equal(host.opened, 2);
          assert.ok(host.shared.runtime instanceof Promise);
        }
        stopping = true;
      } finally {
        preOpen.resolve();
      }
      await host.reopening;
      assert.equal(host.opened, stopDuringOpen ? 2 : 1);
      assert.equal(host.shared.runtime, undefined);
      const probe = await openSqliteAdapter(host.database);
      await probe.close();
    });
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch, sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { serveStdio } from '../core-local/host.mjs';
import { createLocalProvider, localClock } from '../core-local/local-provider.mjs';

const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const selection = { types: ['memory', 'card'], intent: 'current' };
const { embedder: { model, dimensions } } = createLocalProvider({});
const coordinates = [1, ...Array(dimensions - 1).fill(0)];
const offsets = [0, 100, 250, 500];
const quietMs = 650;
const now = () => performance.timeOrigin + performance.now();

const writerSource = `
  const { DatabaseSync } = require('node:sqlite');
  const { setTimeout: delay } = require('node:timers/promises');
  const now = () => performance.timeOrigin + performance.now();
  let writer;
  process.on('message', async ({ path, replyAt, offsets }) => {
    if (path) {
      writer = new DatabaseSync(path);
      process.send('ready');
      return;
    }
    const results = [];
    for (const offset of offsets) {
      const remaining = replyAt + offset - now();
      if (remaining > 0) await delay(Math.ceil(remaining));
      try {
        writer.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS external_writer (offset_ms INTEGER); ' +
          'INSERT INTO external_writer VALUES (' + offset + '); COMMIT');
        results.push(0);
      } catch (error) {
        if ((error.errcode & 0xff) !== 5) throw error;
        results.push(5);
        if (writer.isTransaction) writer.exec('ROLLBACK');
      }
    }
    writer.close();
    if (process.connected) process.send(results);
  });
`;

async function seed(path) {
  const storage = await openSqliteAdapter(path, { capabilities: { contextRead: true, documentCards: true } });
  try {
    const body = 'Synthetic evidence for a card projection.';
    await storage.uow.run(scope.owner, {}, tx => storage.documentCards.put(tx, scope, {
      id: 'card', scope, origin: 'manual', title: 'Card', body, contentHash: sha256(body),
      date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
    }, { model, vector: Float32Array.from(coordinates) }));
    await storage.contextRead.prepareLexical(readSet, selection, {});
    const index = await storage.uow.run(scope.owner, { readOnly: true }, tx => storage.contextRead.observeIndex(tx, readSet, selection));
    assert.equal(index.ready && !index.cardPending, true);
  } finally { await storage.close(); }
}

test('the host gives external writers a quiet interval after a reply', { timeout: 120_000 }, async t => {
  const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const writer = spawn(process.execPath, ['-e', writerSource], { env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(writer, 'exit');
  t.after(async () => {
    if (writer.connected) writer.disconnect();
    assert.deepEqual(await exited, [0, null]);
  });
  let replyAt, warmAt, warmStarted, resumedAt;
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql);
    if (replyAt !== undefined && warmAt === undefined && sql === 'BEGIN IMMEDIATE') {
      warmAt = now();
      // Model a warm transaction spanning the second writer's deadline.
      Atomics.wait(sleeper, 0, 0, Math.max(0, replyAt + 180 - warmAt));
      warmStarted();
    }
    return result;
  });

  const failures = offsets.map(() => 0);
  const rounds = 50;
  for (let round = 0; round < rounds; round++) {
    const file = scratch();
    const input = new PassThrough(), output = new PassThrough();
    const lines = createInterface({ input: output });
    const shared = { authorize() {} };
    let serving;
    const started = new Promise(resolve => { warmStarted = resolve; });
    try {
      await seed(file.path);
      const ready = once(writer, 'message');
      writer.send({ path: file.path });
      const [status] = await Promise.race([ready, exited]);
      assert.equal(status, 'ready');
      const written = once(writer, 'message');
      output.once('data', () => {
        replyAt = now();
        writer.send({ replyAt, offsets });
      });
      serving = serveStdio(input, output, { owner: scope.owner, database: file.path, provider: {
        owner: scope.owner, key: 'synthetic', authorize() {}, authorizeV2() {},
        sweep: { scope, callbacks: () => ({
          now: localClock.monotonicMs, wallTime: localClock.nowMs, warmQuietMs: quietMs,
          schedule(work, ms) {
            const timer = setTimeout(work, ms);
            return () => clearTimeout(timer);
          },
          withState() {}, jitter: () => 0,
        }) },
        async request() {
          return Response.json({ object: 'list', model, data: [{ index: 0, embedding: coordinates }] });
        },
      } }, { shared });
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'remember_memory', arguments: { content: 'A memory stales the indexed snapshot.' } } }) + '\n');
      const { value } = await lines[Symbol.asyncIterator]().next();
      const frame = JSON.parse(value);
      assert.ok(frame.result, JSON.stringify(frame.error));
      const reply = JSON.parse(frame.result.content[0].text);
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
      const { storage } = await shared.runtime;
      const index = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
        storage.contextRead.observeIndex(tx, readSet, selection));
      assert.equal(index.ready, false);
      const [results] = await Promise.race([written, exited]);
      assert.equal(results.length, offsets.length);
      for (const [i, code] of results.entries()) {
        assert.ok(code === 0 || code === 5, 'unexpected SQLite result ' + code);
        if (code === 5) failures[i]++;
      }
      if (round === rounds - 1) {
        await Promise.race([started, delay(2_000, undefined, { ref: false }).then(() => assert.fail('warm writes did not resume'))]);
        resumedAt = warmAt - replyAt;
        t.diagnostic('first warm write after ' + Math.round(resumedAt) + ' ms');
      }
    } finally {
      input.end();
      await serving;
      lines.close();
      output.end();
      await (await shared.runtime)?.close();
      replyAt = warmAt = undefined;
      file.remove();
    }
  }
  t.diagnostic('external writer busy ' + failures.reduce((a, b) => a + b, 0) + '/' + rounds * offsets.length +
    ' at ' + offsets.map((offset, i) => offset + 'ms=' + failures[i]).join(' '));
  assert.deepEqual(failures, [0, 0, 0, 0]);
  assert.ok(resumedAt >= quietMs && resumedAt < 1_000, 'the injected quiet period controls when writes resume');
});

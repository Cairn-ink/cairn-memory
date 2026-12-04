import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { serveStdio } from '../core-local/host.mjs';

test('an idle host leaves a store without cards available to another writer', async t => {
  const file = scratch();
  const input = new PassThrough(), output = new PassThrough();
  const lines = createInterface({ input: output });
  const shared = { authorize() {} };
  const tasks = new Map();
  let serving, writer;
  try {
    const seed = await openSqliteAdapter(file.path);
    await seed.close();
    writer = new DatabaseSync(file.path);
    const scope = { owner: 'owner', namespace: 'personal\0' };
    serving = serveStdio(input, output, { owner: scope.owner, database: file.path, provider: {
      owner: scope.owner, key: 'synthetic', authorize() {}, authorizeV2() {},
      sweep: { scope, callbacks: () => ({ now: () => 0, schedule(work, delay) {
        tasks.set(work, delay);
        return () => tasks.delete(work);
      } }) },
    } }, { shared });

    const replies = lines[Symbol.asyncIterator]();
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'inspect_memory', arguments: {} } }) + '\n');
    const { value } = await replies.next();
    assert.equal(JSON.parse(JSON.parse(value).result.content[0].text).ok, true);

    let attempted = false, writeError;
    function write() {
      attempted = true;
      try {
        writer.exec('BEGIN IMMEDIATE; CREATE TABLE external_write (value INTEGER); INSERT INTO external_write VALUES (1); COMMIT');
      } catch (error) { writeError = error; }
    }
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      const result = exec.call(this, sql);
      // If warm-up takes the writer, overlap the competing write with that transaction.
      if (this !== writer && sql === 'BEGIN IMMEDIATE' && !attempted) write();
      return result;
    });
    const [step, delay] = [...tasks].sort(([, a], [, b]) => a - b)[0];
    assert.ok(delay < 1_000, 'the idle warm-up was scheduled');
    tasks.delete(step);
    await step();
    if (!attempted) write();
    assert.ifError(writeError);
    assert.equal(writer.prepare('SELECT value FROM external_write').get().value, 1);
  } finally {
    input.end();
    try { await serving; }
    finally {
      lines.close();
      output.end();
      writer?.close();
      try { await (await shared.runtime)?.close(); }
      finally { file.remove(); }
    }
  }
});

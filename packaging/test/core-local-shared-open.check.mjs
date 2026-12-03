import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { scratch } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { serveStdio } from '../core-local/host.mjs';

const lockStore = `
  import { DatabaseSync } from 'node:sqlite';
  const database = new DatabaseSync(process.argv[1]);
  database.exec('BEGIN IMMEDIATE');
  process.stdout.write('locked\\n');
  process.stdin.resume();
  process.stdin.once('end', () => {
    database.exec('COMMIT');
    database.close();
  });
`;

for (const [retry, title] of [
  [true, 'the first shared tool call retries a busy storage open'],
  [false, 'a shared session opens storage again after a busy open expires'],
]) {
  test(title, { timeout: 10_000 }, async t => {
    const file = scratch();
    t.after(() => file.remove());
    await (await openSqliteAdapter(file.path)).close();

    const writer = spawn(process.execPath, ['--input-type=module', '-e', lockStore, file.path]);
    const closed = once(writer, 'close');
    const lines = createInterface({ input: writer.stdout });
    const [locked] = await once(lines, 'line');
    assert.equal(locked, 'locked');
    lines.close();

    const input = new PassThrough(), output = new PassThrough();
    const shared = { authorize() {} };
    const serving = serveStdio(input, output, { owner: 'owner', database: file.path }, { shared });
    async function call(id) {
      const response = once(output, 'data');
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: 'inspect_memory', arguments: {} } }) + '\n');
      const [frame] = await response;
      const reply = JSON.parse(frame);
      assert.equal(reply.id, id);
      return reply;
    }
    const expectSuccess = reply => assert.equal(JSON.parse(reply.result?.content[0].text ?? 'null')?.ok, true);

    let busy = 0;
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      try { return exec.call(this, sql); }
      catch (error) {
        if (sql === 'BEGIN IMMEDIATE' && (error.errcode & 0xff) === 5) {
          busy++;
          if (retry && busy === 1) writer.stdin.end();
        }
        throw error;
      }
    });

    try {
      const first = await call(1);
      assert.ok(busy > 0, 'the open encountered the external writer');
      if (retry) expectSuccess(first);
      else assert.equal(first.error?.code, -32603);
      writer.stdin.end();
      assert.deepEqual(await closed, [0, null]);
      expectSuccess(await call(2));
    } finally {
      writer.stdin.end();
      input.end();
      await Promise.all([serving, closed]);
      output.end();
      await (await shared.runtime?.catch(() => {}))?.close();
    }
  });
}

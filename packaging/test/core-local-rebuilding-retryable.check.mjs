import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { diagnosticsKey, installCandidate } from './fixtures/local-host-wire-replay.mjs';

const bundle = new URL('../../packages/setup/runtime/core-local/', import.meta.url);
const owner = 'reader';
const scope = { owner, namespace: 'personal\0' };
const readSet = { owner, namespaces: [scope.namespace], accessGenerations: [0] };
const selection = { types: ['memory'], intent: 'current' };
const args = { ...selection, query: 'sandpiper', semantic: false, deadlineMs: 5000 };
const source = { kind: 'mcp', client: null, sessionId: null };

async function insert(storage, start, end) {
  await storage.uow.run(owner, { pauseLock: true }, async tx => {
    for (let i = start; i < end; i++) {
      const text = `Sandpiper observation ${i}.`;
      await storage.memories.insert(tx, scope, { text, kind: 'fact', origin: 'explicit', confidence: 1,
        textHash: 'sha256:' + createHash('sha256').update(text).digest('hex'), embedding: null, source }, [], i + 1);
    }
  });
}

test('installed context tools expose the retry flag only for a memory replacement', async t => {
  const workspace = createTestWorkspace(t);
  const manifest = JSON.parse(readFileSync(new URL('candidate-manifest.json', bundle), 'utf8'));
  const archive = fileURLToPath(new URL(manifest.archive.filename, bundle));
  const { root } = installCandidate(join(workspace.path, 'install'), archive, manifest.package.name);
  const local = join(root, 'packaging', 'core-local');
  const { openStorage } = await import(pathToFileURL(join(local, 'adapter-slot.mjs')));
  const { serveStdio } = await import(pathToFileURL(join(local, 'host.mjs')));

  for (const replacement of [true, false]) {
    await t.test(replacement ? 'published memory replacement' : 'first memory build', async t => {
      // Open the installed storage without background warmup to isolate foreground preparation.
      const database = join(workspace.path, replacement ? 'replacement.db' : 'first.db');
      const runtime = await openStorage(database);
      t.after(() => runtime.close());
      const { storage } = runtime;
      const store = storage.contextRead;
      const observe = () => storage.uow.run(owner, { readOnly: true }, tx => store.observeIndex(tx, readSet, selection));
      if (replacement) {
        await insert(storage, 0, 1);
        await store.prepareLexical(readSet, selection, {});
        assert.equal((await observe()).ready, true);
      }
      // Leave more than three bounded foreground quanta of canonical rows.
      await insert(storage, replacement ? 1 : 0, 3100);
      await store.prepareLexical(readSet, selection, {});
      const { ready, maintenance } = await observe();
      assert.equal(ready, false);
      assert.equal(maintenance.progress.baseSequence, replacement ? 1 : 0);

      for (const name of ['find_memory_candidates', 'read_memory_context']) {
        await t.test(name, async () => {
          const frame = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
          let output = '';
          await serveStdio(Readable.from([JSON.stringify(frame) + '\n']), { write(line) { output += line; } },
            { database, owner }, { shared: { runtime, async authorize() {} } });
          const { result, error: rpcError } = JSON.parse(output);
          assert.equal(rpcError, undefined);
          assert.equal(result.isError, true);
          const { error } = JSON.parse(result.content[0].text);
          assert.equal(error.code, 'index_unavailable');
          const diagnostics = error.details ?? result._meta[diagnosticsKey].candidates;
          assert.equal(diagnostics.coverage.maintenance.buildState, 'rebuilding');
          assert.equal(diagnostics.coverage.maintenance.progress.baseSequence, replacement ? 1 : 0);
          assert.equal(diagnostics.coverage.stops.deadline, false);
          assert.deepEqual(diagnostics.channels.lexical, { state: 'unavailable', causes: ['unavailable'] });
          assert.doesNotMatch(JSON.stringify(result), /memoryReplacementInProgress/u);
          assert.equal(error.retryable, replacement);
        });
      }
    });
  }
});

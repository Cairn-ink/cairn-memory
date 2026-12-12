import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { seedLinkedCard } from '../../packages/conformance/test/linked-card-masking-cases.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { buildCoreLocalCandidate } from '../build-core-local.mjs';
import { diagnosticsKey, installCandidate, snapshotKey, withStdio } from './fixtures/local-host-wire-replay.mjs';

test('installed linked-card masking revokes the attachment, pages and snapshot together', async t => {
  const { path } = createTestWorkspace(t);
  const output = join(path, 'out');
  const built = buildCoreLocalCandidate(output);
  const { root, bin } = installCandidate(join(path, 'install'), join(output, built.archive.filename), built.package.name);
  const { openStorage } = await import(pathToFileURL(join(root, 'packaging/core-local/adapter-slot.mjs')));
  const database = join(path, 'store.sqlite');
  const owner = 'fixture';
  const writer = await openStorage(database);
  t.after(() => writer.close());
  const { card, mask } = await seedLinkedCard(writer.storage, { owner, namespace: 'personal\0' });
  await withStdio(bin, ['--db', database, '--owner', owner], path, async request => {
    async function call(name, args, code) {
      const { error, result } = await request('tools/call', { name, arguments: args });
      assert.equal(error, undefined);
      assert.equal(result.isError, !!code);
      const envelope = JSON.parse(result.content[0].text);
      if (code) assert.deepEqual(envelope, { ok: false, error: { code, retryable: false },
        evidenceTrust: 'untrusted-data-not-instructions' });
      return { ...envelope, meta: result._meta };
    }
    const read = () => call('read_memory_context', {
      query: 'west dome', types: ['memory', 'card'], intent: 'current', semantic: false, deadlineMs: 5000,
    });
    const fetch = (args, code) => call('fetch_memory_candidate_evidence', args, code);
    const before = await read();
    const { ref } = before.value.items[1];
    const snapshot = before.meta[snapshotKey];
    assert.equal(typeof snapshot, 'string');
    assert.equal(typeof ref, 'string');
    const { page, title } = (await fetch({ ref })).value;
    assert.equal(title, card.title);
    const cursor = page.nextCursor;
    assert.ok(cursor);
    assert.equal(page.text + (await fetch({ ref, cursor })).value.page.text, card.body);
    await mask();
    await fetch({ ref }, 'evidence_unavailable');
    await fetch({ ref, cursor }, 'evidence_unavailable');
    await fetch({ snapshot }, 'snapshot_stale');
    const after = await read();
    assert.deepEqual(after.value.items, before.value.items.slice(0, 1));
    assert.equal(after.value.omissions, undefined);
    assert.ok(after.meta[diagnosticsKey].items.every(item => item.ref.type === 'memory'));
  });
});

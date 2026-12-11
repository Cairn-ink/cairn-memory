import assert from 'node:assert/strict';
import { link, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createTestWorkspace } from '../../../tools/testing/workspace.mjs';
import { assertReclaimedMaintenance, reclaimMaintenance } from '../lib/local-cutover-reclaim.mjs';

const state = 'card-vectors-12-345.json';
const lock = 'card-vectors-12-345.lock';
const validOwner = lock + '.owner-42-00000000-0000-4000-8000-000000000001';

test('reclaims sweep state and lock metadata with both lock hard links inside maintenance', async t => {
  const { path } = createTestWorkspace(t);
  const directory = join(path, '.cutover-00000000-0000-4000-8000-000000000002');
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, state), '{}\n', { mode: 0o600 });
  await assertReclaimedMaintenance(directory);
  await writeFile(join(directory, validOwner), '{}\n', { mode: 0o600 });
  await assertReclaimedMaintenance(directory);
  await link(join(directory, validOwner), join(directory, lock));
  await reclaimMaintenance(path, directory);
  assert.deepEqual(await readdir(path), []);
});

test('sweep reclaim refuses unknown suffixes and externally linked lock files', async t => {
  const { path } = createTestWorkspace(t);
  for (const label of ['unknown-suffix', 'external-link']) {
    const directory = join(path, label);
    await mkdir(directory, { mode: 0o700 });
    if (label === 'unknown-suffix') {
      await writeFile(join(directory, lock + '.owner-invalid'), '{}\n', { mode: 0o600 });
    } else {
      const outside = join(path, 'outside');
      await writeFile(outside, '{}\n', { mode: 0o600 });
      await link(outside, join(directory, lock));
    }
    await assert.rejects(assertReclaimedMaintenance(directory), { code: 'cutover_unsafe_artifact' });
  }
});

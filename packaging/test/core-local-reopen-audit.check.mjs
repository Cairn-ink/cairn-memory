import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { candidateSourcePath, deriveRuntimeGraph } from '../core-local/import-graph.mjs';

test('the daemon reopen is listed and an additional opener reference is refused', async t => {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const { path } = createTestWorkspace(t);
  const options = { includeCapture: true, includeDaemon: true };
  const files = deriveRuntimeGraph(repo, options);
  for (const name of [...files, 'packages/core/package.json']) {
    const file = candidateSourcePath(name);
    const destination = join(path, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(repo, file), destination);
  }
  assert.deepEqual(deriveRuntimeGraph(path, options), files);
  const worker = 'packaging/core-local/daemon-worker.mjs';
  const candidate = join(path, worker);
  const source = readFileSync(candidate, 'utf8');
  for (const reference of [
    'await shared.reopenLocalService()',
    "await shared['reopenLocal' + 'Service']()",
    'const alias = shared.reopenLocalService',
  ]) {
    writeFileSync(candidate, source + '\nasync function unexpected(shared) { ' + reference + '; }\n');
    assert.throws(() => deriveRuntimeGraph(path, options), {
      message: 'unlisted_core_local_reopen_reference: ' + worker,
    });
  }
  writeFileSync(candidate, source);

  const host = 'packaging/core-local/host.mjs';
  const hostFile = join(path, host);
  const hostSource = readFileSync(hostFile, 'utf8');
  const openerReturn = '  return openShared();';
  assert.ok(hostSource.includes(openerReturn));
  const refused = { message: 'unlisted_core_local_reopen_reference: ' + host };
  const sharedModule = 'packaging/core-local/shared-storage.mjs';
  const sharedFile = join(path, sharedModule);
  const sharedSource = readFileSync(sharedFile, 'utf8');
  const preOpenCheck = '      await authorize();';
  assert.ok(sharedSource.includes(preOpenCheck));
  writeFileSync(sharedFile, sharedSource.replace(preOpenCheck, '      await shared.openForMaintenance();\n' + preOpenCheck));
  writeFileSync(hostFile, hostSource.replace(openerReturn, '  shared.openForMaintenance = openShared;\n' + openerReturn));
  assert.throws(() => deriveRuntimeGraph(path, options), refused);
  writeFileSync(sharedFile, sharedSource);

  for (const reference of ['const alias = openShared;', 'await openShared();']) {
    writeFileSync(hostFile, hostSource.replace(openerReturn, '  ' + reference + '\n' + openerReturn));
    assert.throws(() => deriveRuntimeGraph(path, options), refused);
  }
  writeFileSync(hostFile, hostSource);

  await t.test('the inner opener cannot register another shared member', () => {
    writeFileSync(sharedFile, sharedSource.replace(preOpenCheck,
      '      await shared.openForMaintenance();\n' + preOpenCheck));
    writeFileSync(hostFile, hostSource.replace(openerReturn, '  shared.openForMaintenance = open;\n' + openerReturn));
    try { assert.throws(() => deriveRuntimeGraph(path, options), refused); }
    finally {
      writeFileSync(hostFile, hostSource);
      writeFileSync(sharedFile, sharedSource);
    }
  });

  await t.test('the imported storage opener cannot be aliased', () => {
    const importLine = "    const { openStorage } = await import('./adapter-slot.mjs');";
    assert.ok(hostSource.includes(importLine));
    writeFileSync(hostFile, hostSource.replace(importLine, importLine + '\n    const alias = openStorage;'));
    try { assert.throws(() => deriveRuntimeGraph(path, options), refused); }
    finally { writeFileSync(hostFile, hostSource); }
  });

  await t.test('a variable template cannot name a shared member', () => {
    writeFileSync(sharedFile, sharedSource.replace(preOpenCheck,
      "      const prefix = 'reopen';\n" + '      await shared[`${prefix}LocalService`]();\n' + preOpenCheck));
    try {
      assert.throws(() => deriveRuntimeGraph(path, options), {
        message: 'unlisted_core_local_reopen_reference: ' + sharedModule,
      });
    } finally { writeFileSync(sharedFile, sharedSource); }
  });
});

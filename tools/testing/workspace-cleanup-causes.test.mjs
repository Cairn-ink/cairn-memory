import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { createTestWorkspace } from './workspace.mjs';

// A fake test context: the workspace registers its cleanup here and reports
// cleanup causes through diagnostic().
function context({ diagnostic } = {}) {
  const lines = [];
  const t = { after() {} };
  if (diagnostic !== false) t.diagnostic = diagnostic ?? (line => { lines.push(line); });
  return { t, lines };
}

function lifetimeFailure() {
  const errors = [];
  try { assert.equal(0, 1, 'expected serving lifetime count'); } catch (error) { errors.push(error); }
  errors.push(Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' }));
  return new AggregateError(errors, 'installed daemon lifetime accounting failed');
}

test('cleanup failure names every nested cause with code, values and file position', async () => {
  const { t, lines } = context();
  const workspace = createTestWorkspace(t);
  const inner = lifetimeFailure();
  workspace.defer(() => { throw inner; });
  const failure = await workspace.cleanup().then(() => assert.fail('cleanup resolved'), error => error);
  assert.equal(failure.name, 'AggregateError');
  assert.equal(failure.message, 'test_workspace_cleanup_failed');
  assert.equal(failure.errors.length, 1);
  assert.equal(failure.errors[0], inner, 'the thrown error is unchanged');
  assert.equal(existsSync(workspace.path), false, 'scratch is still removed');
  assert.equal(lines.length, 2);
  const chain = 'test_workspace_cleanup_failed > installed daemon lifetime accounting failed';
  assert.match(lines[0], new RegExp(`^${chain} cause 1/2: AssertionError ERR_ASSERTION: expected serving lifetime count; ` +
    'actual 0, expected 1; at workspace-cleanup-causes\\.test\\.mjs:\\d+:\\d+$'));
  assert.match(lines[1], new RegExp(`^${chain} cause 2/2: Error ENOTEMPTY: directory not empty; at workspace-cleanup-causes\\.test\\.mjs:\\d+:\\d+$`));
  for (const line of lines) assert.doesNotMatch(line.slice(line.indexOf(': ')), /\/[^ ]*\//, 'no directory path');
});

test('a top-level cause and a non-Error value are both named', async () => {
  const { t, lines } = context();
  const workspace = createTestWorkspace(t);
  workspace.defer(() => { throw Object.assign(new Error('close failed', { cause: new TypeError('socket gone') }), { code: 'E_CLOSE' }); });
  workspace.defer(() => { throw 'plain value'; });
  await assert.rejects(workspace.cleanup(), { name: 'AggregateError', message: 'test_workspace_cleanup_failed' });
  assert.equal(lines.length, 2);
  // Deferred callbacks run last-in first-out.
  assert.equal(lines[0], "test_workspace_cleanup_failed cause 1/2: 'plain value'");
  assert.match(lines[1], /^test_workspace_cleanup_failed cause 2\/2: Error E_CLOSE: close failed; at workspace-cleanup-causes\.test\.mjs:\d+:\d+; cause TypeError: socket gone$/);
});

test('a context without diagnostic, or one that throws, still gets the original failure', async () => {
  for (const diagnostic of [false, () => { throw new Error('diagnostic refused'); }]) {
    const { t } = context({ diagnostic });
    const workspace = createTestWorkspace(t);
    const inner = new Error('close failed');
    workspace.defer(() => { throw inner; });
    const failure = await workspace.cleanup().then(() => assert.fail('cleanup resolved'), error => error);
    assert.equal(failure.message, 'test_workspace_cleanup_failed');
    assert.deepEqual(failure.errors, [inner]);
    assert.equal(existsSync(workspace.path), false);
  }
});

test('a clean cleanup reports nothing', async () => {
  const { t, lines } = context();
  const workspace = createTestWorkspace(t);
  workspace.defer(() => {});
  await workspace.cleanup();
  assert.deepEqual(lines, []);
  assert.equal(existsSync(workspace.path), false);
});

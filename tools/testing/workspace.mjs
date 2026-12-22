import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

// Test-only ownership: never adopt an existing directory or search by prefix.
export function createTestWorkspace(t, { prefix = 'cairn-test-', parent = tmpdir() } = {}) {
  if (typeof prefix !== 'string' || !/^[\w.-]+$/.test(prefix) || prefix === '.' || prefix === '..') {
    throw new TypeError('invalid_test_workspace_prefix');
  }
  if (t != null && typeof t.after !== 'function') throw new TypeError('invalid_test_context');
  const ownerParent = realpathSync(parent);
  const parentIdentity = lstatSync(ownerParent);
  const path = mkdtempSync(join(ownerParent, prefix));
  const identity = lstatSync(path);
  const deferred = [];
  let completion;
  const cleanup = () => {
    if (completion) return completion;
    // Publish the shared promise before invoking user callbacks: a callback may
    // inspect cleanup() or attempt another defer() synchronously.
    completion = Promise.resolve().then(async () => {
      const errors = [];
      while (deferred.length) {
        try { await deferred.pop()(); } catch (error) { errors.push(error); }
      }
      try {
        const current = lstatSync(path);
        const currentParent = lstatSync(ownerParent);
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev ||
            current.ino !== identity.ino || currentParent.dev !== parentIdentity.dev ||
            currentParent.ino !== parentIdentity.ino || realpathSync(ownerParent) !== ownerParent) {
          throw new Error('test_workspace_identity_changed');
        }
        await rm(path, { recursive: true, force: false });
      } catch (error) { errors.push(error); }
      if (errors.length) {
        const failure = new AggregateError(errors, 'test_workspace_cleanup_failed');
        reportCauses(t, failure);
        throw failure;
      }
    });
    return completion;
  };
  const workspace = { path, cleanup, defer(fn) {
    if (completion) throw new Error('test_workspace_cleanup_started');
    if (typeof fn !== 'function') throw new TypeError('invalid_test_workspace_cleanup');
    deferred.push(fn);
  } };
  if (t != null) t.after(cleanup);
  return workspace;
}

// The test runner prints only an AggregateError's own message. Name every leaf
// cause as a test diagnostic; the thrown error itself is unchanged.
function reportCauses(t, error) {
  if (typeof t?.diagnostic !== 'function') return;
  const leaves = [];
  const walk = (value, chain) => {
    if (value instanceof AggregateError && chain.length < 8) {
      for (const inner of value.errors) walk(inner, [...chain, value.message]);
    } else leaves.push({ value, chain });
  };
  walk(error, []);
  leaves.forEach(({ value, chain }, index) => {
    try { t.diagnostic(`${chain.join(' > ')} cause ${index + 1}/${leaves.length}: ${describeCause(value)}`); }
    catch { /* A finished context may refuse a late diagnostic; the failure still propagates. */ }
  });
}

const short = value => inspect(value, { depth: 2, breakLength: Infinity }).slice(0, 200);

function describeCause(value) {
  if (!(value instanceof Error)) return short(value);
  const parts = [`${value.name}${value.code ? ' ' + value.code : ''}: ${String(value.message).split('\n')[0].slice(0, 300)}`];
  if ('actual' in value || 'expected' in value) parts.push(`actual ${short(value.actual)}, expected ${short(value.expected)}`);
  // File name and position only, never a directory path.
  const at = String(value.stack ?? '').split('\n').slice(1).map(line => line.trim())
    .filter(line => !line.includes('node:')).map(line => line.match(/([^/\\()\s]+\.m?js:\d+:\d+)\)?$/)?.[1]).find(Boolean);
  if (at) parts.push('at ' + at);
  if (value.cause !== undefined) {
    parts.push('cause ' + (value.cause instanceof Error ? `${value.cause.name}: ${String(value.cause.message).split('\n')[0].slice(0, 200)}` : short(value.cause)));
  }
  return parts.join('; ');
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const allowed = new Map([
  ['adapters/mcp/cli.mjs', [
    "if (values.get('--session')?.startsWith('mcp-save:')) throw new Error('invalid_mcp_configuration');",
  ]],
  ['packages/adapter-postgres/src/document-card-visibility.mjs', [
    "AND NOT starts_with(c.source_session_id, 'mcp-save:')",
  ]],
  ['packages/adapter-postgres/src/memory-rows.mjs', [
    '* their clients are equal or the session starts with `mcp-save:` and exactly one',
    "const explicitSave = `starts_with(${session}, 'mcp-save:')`;",
  ]],
  ['packages/adapter-postgres/src/raw-denials.mjs', [
    'resolved = client === "mcp" && sessionId.startsWith("mcp-save:")',
    '!sessionId.startsWith("mcp-save:")) throw error;',
  ]],
  ['packages/adapter-postgres/src/raw-session.mjs', [
    'if (scope.namespace !== null || ref.client === "mcp" || !ref.sessionId.startsWith("mcp-save:")) return ref;',
    'if (scope.namespace !== null || physical.client !== "mcp" || !physical.sessionId.startsWith("mcp-save:")) return [ref];',
    'const ids = new Set(refs.filter(ref => scope.namespace === null && ref.sessionId.startsWith("mcp-save:"))',
  ]],
  ['packages/adapter-sqlite/src/raw-purge.mjs', [
    'if (forget && source.client !== "mcp" && source.sessionId.startsWith("mcp-save:")) {',
  ]],
  ['packages/core/src/routing/index.mjs', [
    'if (!sessionId.startsWith("mcp-save:")) return undefined;',
  ]],
  ['packages/core/src/service/raw-correction-reads.mjs', [
    'const documents = new Set(rows.flatMap(({ original }) => original.sessionId.startsWith("mcp-save:")',
    'text, correctable: address.sessionId.startsWith("mcp-save:") && visibleSources.has(addressKey(address)),',
  ]],
  ['packages/setup/runtime/cutover/files/packages/adapter-sqlite/src/raw-purge.mjs', [
    'if (forget && source.client !== "mcp" && source.sessionId.startsWith("mcp-save:")) {',
  ]],
  ['packages/setup/runtime/cutover/files/packages/core/src/routing/index.mjs', [
    'if (!sessionId.startsWith("mcp-save:")) return undefined;',
  ]],
  // Qualification harnesses, never shipped: each seeds one explicit-save root in its own scratch store.
  ['tools/testing/late-mask-writes.qualification.mjs', [
    'const parent = { client: "desk", sessionId: "mcp-save:root" };',
  ]],
  ['tools/testing/prb-write-amend-cost.qualification.mjs', [
    'const parent = { client: "desk", sessionId: "mcp-save:root" };',
  ]],
]);

const manifests = [
  'packaging/artifact-files.json',
  'packaging/core-local-files.json',
  'packaging/core-local-capture-files.json',
  'packaging/core-local-daemon-files.json',
];

function shippedFiles() {
  return new Set(manifests.flatMap(file => {
    const paths = JSON.parse(readFileSync(join(root, file), 'utf8'));
    assert.ok(Array.isArray(paths) && paths.every(path => typeof path === 'string'),
      `${file}:1 expected an array of strings`);
    return paths;
  }));
}

test('all packaging file lists are readable arrays of strings', () => {
  shippedFiles();
});

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');

const outsidePackages = /^packages\/conformance\/|(^|\/)(node_modules|vendor)\//;

function packageEntries() {
  const entries = [];
  for (const file of files) {
    if (posix.basename(file) !== 'package.json') continue;
    const pkg = JSON.parse(readFileSync(join(root, file), 'utf8'));
    if (!Object.hasOwn(pkg, 'files')) continue;
    assert.ok(Array.isArray(pkg.files) && pkg.files.every(path => typeof path === 'string'),
      `${file}:1 expected files to be an array of strings`);
    if (outsidePackages.test(file)) continue;
    for (const entry of pkg.files) entries.push(posix.join(posix.dirname(file), entry).replace(/\/$/, ''));
  }
  return entries;
}

test('package files fields are arrays of strings when present', () => {
  packageEntries();
});

function source(file, entries) {
  if (!/\.(?:[mc]?js|m?ts|sql|sh|py)$/.test(file)) return false;
  // Conformance case modules are test fixtures.
  if (file.startsWith('packages/conformance/src/')) return false;
  if (!outsidePackages.test(file) &&
      entries.some(entry => entry === '.' || file === entry || file.startsWith(entry + '/'))) return true;
  const first = file.match(/(?:^|\/)(src|lib|tests?)\//)?.[1];
  return first === 'src' || first === 'lib' || (!first && !file.startsWith('docs/'));
}

test('only reviewed reads and the CLI refusal mention the explicit save prefix', () => {
  const entries = packageEntries();
  const shipped = shippedFiles();
  const expected = new Map(allowed);
  const errors = [];
  for (const file of files) {
    if (!shipped.has(file) && !source(file, entries)) continue;
    const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/);
    const remaining = [...(expected.get(file) ?? [])];
    const limit = remaining.length;
    let count = 0;
    for (const [index, line] of lines.entries()) {
      if (!line.includes('mcp-save')) continue;
      count++;
      const match = remaining.indexOf(line.trim());
      if (match === -1) errors.push(`${file}:${index + 1} unexpected use`);
      else remaining.splice(match, 1);
      if (count > limit) errors.push(`${file}:${index + 1} exceeds ${limit} allowed lines`);
    }
    if (count < limit) errors.push(`${file}:${lines.length} at EOF expected ${limit} lines, found ${count}`);
    expected.delete(file);
  }
  for (const file of expected.keys()) errors.push(`${file}:1 missing source`);
  assert.equal(errors.length, 0, [...errors, 'a new writer of this prefix needs a privacy review first.'].join('\n'));
});

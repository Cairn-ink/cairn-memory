import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSqliteAdapter } from '../../packages/adapter-sqlite/src/adapter.mjs';
import { sha256 } from '../../packages/adapter-sqlite/test/storage-fixtures.mjs';
import { captureTargetFor } from '../../packages/setup/lib/local-cutover-journal.mjs';
import { candidateFileBytes, candidateSourcePath, cliEntry, coreManifest, coreRuntimeManifest } from '../core-local/import-graph.mjs';
import { createLocalProvider } from '../core-local/local-provider.mjs';
import { localProviderConsentFile, localProviderConsentText, localProviderProfile } from '../core-local/provider-config.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const find = 'find_memory_candidates', read = 'read_memory_context';
const scope = { owner: 'owner', namespace: 'personal\0' };
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
const source = { kind: 'import', client: null, sessionId: null };
const query = 'petrel';
const { embedder: { model, dimensions } } = createLocalProvider({});
const coordinates = [1, ...Array(dimensions - 1).fill(0)];
const cardEmbedding = { model, vector: Float32Array.from(coordinates) };
const capabilities = { contextRead: true, documentCards: true };

function install(root) {
  const { package: info, engineId, files } = JSON.parse(readFileSync(
    join(repo, 'packages/setup/runtime/core-local/candidate-manifest.json'), 'utf8'));
  const app = join(root, 'engine', engineId, 'app', 'node_modules', info.name);
  function write(path, bytes) {
    const target = join(app, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  // Stage the installed module layout from current sources so the check also
  // runs before the bundled archive is regenerated.
  for (const path of Object.keys(files)) {
    if (['package.json', coreManifest, 'LICENSE'].includes(path)) continue;
    write(path, candidateFileBytes(path, readFileSync(join(repo, candidateSourcePath(path)))));
  }
  write(coreManifest, JSON.stringify(coreRuntimeManifest(repo)));
  write('package.json', JSON.stringify({ ...info, type: 'module' }));
  return { engineId, entry: join(app, cliEntry) };
}

async function seed(database, { memoryCount, cardCount, backlog }) {
  const store = await openSqliteAdapter(database, { capabilities });
  try {
    await store.uow.run(scope.owner, { pauseLock: true }, async tx => {
      for (let i = 0; i < memoryCount; i++) {
        const text = `Petrel observation ${i} records a dive for fish.`;
        await store.memories.insert(tx, scope, { text, textHash: 'sha256:' + sha256(text.toLowerCase()),
          kind: 'fact', origin: 'explicit', confidence: 1, source, embedding: { model, vector: coordinates } }, [], i + 1);
      }
      for (let i = 0; i < cardCount; i++) {
        const body = 'A petrel returns to the coast.';
        const id = `card-${i}`;
        await store.documentCards.put(tx, scope, { id, scope, origin: 'manual', title: 'Petrel', body,
          contentHash: sha256(body), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] },
        backlog && i === 0 ? undefined : cardEmbedding);
      }
    });
    await store.contextRead.prepareLexical(readSet, { types: ['memory', 'card'], intent: 'current' }, {});
  } finally { await store.close(); }
}

async function authorizeInstall(root, engineId, options) {
  const attemptId = randomUUID(), id = randomUUID();
  const sourcePath = join(root, 'source.sqlite');
  const database = captureTargetFor(sourcePath, attemptId);
  await seed(database, options);
  const { dev, ino } = statSync(database, { bigint: true });
  const maintenance = join(root, '.cutover-' + id);
  mkdirSync(maintenance, { mode: 0o700 });
  const write = (file, text) => writeFileSync(file, text, { mode: 0o600 });
  write(join(root, 'installation.json'), JSON.stringify({
    version: 'cairn-local-installation-v2', state: 'installed', operation: null,
    database: { path: sourcePath }, ownerId: scope.owner, projectId: null, clients: { codex: true },
    migration: { state: 'verified', targetEngineId: engineId, cutover: { aborting: false, id, attemptId, sourcePath } },
  }));
  write(join(maintenance, 'activation.json'), JSON.stringify({
    version: 1, phase: 'active', attempt: attemptId, source: '0:0', target: dev + ':' + ino,
  }));
  write(join(maintenance, localProviderConsentFile), localProviderConsentText(scope.owner, null, 2));
  return database;
}

function observeChild(root) {
  const log = join(root, 'work.jsonl'), preload = join(root, 'observe.mjs');
  writeFileSync(log, '');
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/adapter-sqlite/src/uow.mjs')) return result;
  const source = result.source.toString();
  const timer = 'AbortSignal.timeout(1).addEventListener("abort", work';
  assert.ok(source.includes(timer));
  // Keep the process cold until the foreground query has demonstrated its own build.
  return { ...result, source: source.replace(timer, timer.replace('timeout(1)', 'timeout(30000)')) };
} });
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  if (sql.startsWith('SELECT owner_id, namespace_key, id, revision,') && sql.includes('ORDER BY owner_id, namespace_key, id LIMIT')) {
    const iterate = statement.iterate.bind(statement);
    statement.iterate = function* (...args) {
      let rows = 0;
      try {
        for (const row of iterate(...args)) { rows++; yield row; }
      } finally { record({ fill: rows }); }
    };
  }
  return statement;
};
globalThis.fetch = async (url, options) => {
  assert.equal(url, ${JSON.stringify(localProviderProfile.endpoint + 'embeddings')});
  assert.equal(options.method, 'POST');
  const { model, input, dimensions } = JSON.parse(options.body);
  record({ post: input });
  const vector = [1, ...Array(dimensions - 1).fill(0)];
  return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding: vector })) });
};
`);
  return { preload, events: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) };
}

async function withProcess(root, entry, database, preload, work) {
  const child = spawn(process.execPath, ['--import', preload, entry, '--db', database, '--owner', scope.owner, '--context-read-linked-cards', 'off'], {
    cwd: root, env: { HOME: root, TMPDIR: tmpdir(), PATH: process.env.PATH, [localProviderProfile.providerApiKeyEnv]: 'synthetic' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000);
  let id = 0;
  try {
    async function request(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const { done, value } = await replies.next();
      assert.equal(done, false, stderr);
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      assert.ok(reply.result, JSON.stringify(reply.error));
      return reply.result;
    }
    await request('initialize', { protocolVersion: '2025-11-25' });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return await work(async (name, types) => {
      const output = await request('tools/call', { name, arguments: { query, types, intent: 'current' } });
      const result = JSON.parse(output.content[0].text);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      const diagnostics = Object.values(output._meta ?? {}).find(value => value?.candidates);
      return { candidates: diagnostics?.candidates ?? result.value, items: diagnostics?.items ?? result.value.items };
    });
  } finally {
    child.stdin.end();
    try { assert.deepEqual(await closed, [0, null], stderr); }
    finally { clearTimeout(watchdog); lines.close(); }
  }
}

test('the first installed context tool can use stored memory vectors', async t => {
  const memoryCount = 130, cardCount = 3;
  for (const scenario of ['memory-only', 'mixed', 'backlog']) {
    for (const name of [find, read]) {
      await t.test(`${scenario} ${name}`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'memory-cold-read-'));
        try {
          const { engineId, entry } = install(root);
          const backlog = scenario === 'backlog';
          const database = await authorizeInstall(root, engineId, { memoryCount, cardCount, backlog });
          const { preload, events } = observeChild(root);
          const types = scenario === 'memory-only' ? ['memory'] : ['memory', 'card'];
          await withProcess(root, entry, database, preload, async call => {
            const first = await call(name, types);
            const firstEvents = events();
            const { coverage, channels } = first.candidates;
            assert.deepEqual(firstEvents.flatMap(({ post }) => post ? [post] : []), [[query]]);
            assert.equal(channels.semantic.state, 'ready');
            assert.equal(coverage.byType.memory.embedded, memoryCount);
            assert.ok(first.items.some(({ ref, channels }) => ref.type === 'memory' && (name === read || channels?.semantic)));
            if (types.includes('card')) assert.equal(coverage.byType.card.embedded, backlog ? null : cardCount);
            const fills = firstEvents.filter(({ fill }) => fill !== undefined);
            assert.equal(fills.reduce((sum, { fill }) => sum + fill, 0), memoryCount);

            const second = await call(name, types);
            assert.equal(second.candidates.channels.semantic.state, 'ready');
            const allEvents = events();
            assert.deepEqual(allEvents.flatMap(({ post }) => post ? [post] : []), [[query], [query]]);
            assert.deepEqual(allEvents.filter(({ fill }) => fill !== undefined), fills, 'warm reads make no cache fill');
          });
        } finally { rmSync(root, { recursive: true, force: true }); }
      });
    }
  }
});

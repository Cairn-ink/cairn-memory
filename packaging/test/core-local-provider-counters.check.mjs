import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { confirmInstalledUpgrade, legacyKeyedFixture, scalar, setupInstalledConsent,
  withInstalledMcp, withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';

const key = 'synthetic-provider-counters-test';
const query = 'opal counterqueryprivate7b40cb';
const cardMarker = 'countercardprivate39c98e';
const endpoint = 'https://api.openai.com/v1/embeddings';
const sources = ['sweep', 'find_memory_candidates', 'read_memory_context', 'save', 'correct', 'import', 'recall', 'other'];
const empty = () => Object.fromEntries(sources.map(source => [source, { sent: 0, refused: 0, failed: 0 }]));
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function observe(f, { inject = false } = {}) {
  const log = join(f.parent, 'counter-observations.jsonl');
  const action = join(f.parent, 'counter-operation');
  const preload = join(f.parent, 'counter-observer.mjs');
  writeFileSync(log, '', { mode: 0o600 });
  writeFileSync(action, '', { mode: 0o600 });
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url.endsWith('/packaging/core-local/daemon-entry.mjs')) {
    const source = result.source.toString();
    const anchor = 'const timer = setTimeout(work, ms);';
    assert.ok(source.includes(anchor));
    return { ...result, source: "import { readFileSync } from 'node:fs';\\n" + source.replace(anchor, \`
      const sweep = [1000, 15000, 60000].includes(ms);
      const timer = setTimeout(() => {
        if (sweep && readFileSync(${JSON.stringify(action)}, 'utf8') !== 'sweep') {
          timer.refresh();
          return;
        }
        work();
      }, sweep ? 20 : ms);
    \`) };
  }
  if (url.endsWith('/packaging/core-local/profile.mjs')) {
    return { ...result, source: result.source.toString() + \`
tools.push(
  { name: 'fixture_counted_import', inputSchema: record({ text: content }, ['text']) },
  { name: 'fixture_remove_key', inputSchema: record({}) },
);
\` };
  }
  if (url.endsWith('/packaging/core-local/wire-tools.mjs')) {
    const source = result.source.toString();
    const anchor = "      case 'remember_memory': {";
    assert.ok(source.includes(anchor));
    return { ...result, source: source.replace(anchor, \`
      case 'fixture_counted_import':
        return reply(await service.importMemories(scope, [{ text: args.text, kind: 'fact' }],
          { kind: 'import', client: 'synthetic-import', sessionId: 'synthetic-counter-source' }));
      case 'fixture_remove_key':
        delete process.env.OPENAI_API_KEY;
        return reply({});
\` + anchor) };
  }
  return result;
} });

const filename = fileURLToPath(import.meta.url);
if (!${inject}) {
  // Keep the registered argv unchanged and instrument any detached worker.
  const flag = process.execArgv.indexOf(filename);
  assert.ok(flag > 0 && process.execArgv[flag - 1] === '--import');
  process.execArgv.splice(flag - 1, 2);
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => spawn(command,
    args[0]?.endsWith('/daemon-worker.mjs') ? ['--import', filename, ...args] : args, options);
  syncBuiltinESMExports();
}

globalThis.fetch = async (url, options) => {
  const operation = readFileSync(${JSON.stringify(action)}, 'utf8');
  const failed = operation === 'failed';
  const source = failed ? 'find_memory_candidates' : operation;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ source, url, method: options?.method, failed }) + '\\n');
  assert.equal(url, ${JSON.stringify(endpoint)});
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer ' + ${JSON.stringify(key)});
  if (failed) return new Response(null, { status: 503 });
  const body = JSON.parse(options.body);
  const vector = [1, ...Array(body.dimensions - 1).fill(0)];
  return Response.json({ object: 'list', model: body.model,
    data: body.input.map((_, index) => ({ index, embedding: vector })) });
};
`, { mode: 0o600 });
  return {
    preload,
    requests: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse),
    async during(source, work) {
      writeFileSync(action, source);
      try { return await work(); }
      finally { writeFileSync(action, ''); }
    },
  };
}

async function seedCard(f, database) {
  const { ownerId: owner, projectId } = json(join(f.root, 'installation.json'));
  const scope = { owner, namespace: 'project\0' + projectId };
  const { storage, close } = await openStorage(database);
  try {
    await storage.uow.run(owner, { pauseLock: true }, tx => storage.documentCards.put(tx, scope, {
      scope, id: 'synthetic-provider-counter-card', origin: 'manual', title: 'Synthetic opal card',
      body: 'The opal inventory is kept in a locked cabinet. ' + cardMarker,
      contentHash: 'synthetic-provider-counter-hash', date: null, sourceMessage: null,
      sourceMemories: [], sentences: [], stale: [],
    }));
  } finally { await close(); }
}

function readStatus(candidate, f, lang = 'en') {
  const result = spawnSync(process.execPath, [join(candidate, 'bin/memory.mjs'), 'daemon', 'status', '--local', '--lang', lang],
    { cwd: f.parent, env: f.environment, encoding: 'utf8', timeout: 12_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { stdout } = result;
  assert.ok(!stdout.includes(query.split(' ')[1]) && !stdout.includes(cardMarker) && !stdout.includes(key),
    'status must exclude private query text, Card text and keys');
  const status = JSON.parse(stdout);
  assert.equal(status.provider_calls?.length, 1, 'status has exactly one live provider counter series');
  const [row] = status.provider_calls;
  assert.equal(new Date(row.started_at).toISOString(), row.started_at, 'status includes a UTC process start time');
  assert.ok(Date.parse(row.started_at) <= Date.now());
  return { row, status };
}

function compare(t, candidate, f, observer, label, { offset = 0, refused, execution = 'in_process' } = {}) {
  const { row, status } = readStatus(candidate, f);
  const expected = empty();
  for (const request of observer.requests().slice(offset)) {
    assert.equal(request.url, endpoint);
    assert.equal(request.method, 'POST');
    assert.ok(sources.includes(request.source) && request.source !== 'other', 'stub observes only attributed sends');
    expected[request.source].sent++;
    if (request.failed) expected[request.source].failed++;
  }
  if (refused) expected[refused].refused++;
  assert.equal(row.execution, execution);
  assert.deepEqual(row.counts, { embeddings: expected }, label + ' matches provider POSTs and outcomes per source');
  assert.deepEqual(status.provider_call_labels, { started_at: 'Process started at (UTC)', counts: 'Provider calls since start' });
  t.diagnostic(JSON.stringify({ label, started_at: row.started_at, ...row.counts }));
  return row.started_at;
}

const opts = { skip: process.platform !== 'linux', timeout: 180_000 };
test('installed local status counts provider calls by source and outcome for each serving lifetime', opts, async t => {
  await withUpgradeInstallers(async installers => {
    const { candidate } = installers;
    const search = { query, types: ['card'], intent: 'current' };
    const find = 'find_memory_candidates', read = 'read_memory_context';
    for (const version of [0, 1, 2]) await t.test(['keyless daemon', 'consent v1 in-process', 'consent v2'][version], async t => {
      const { f, source, legacy } = await legacyKeyedFixture(installers, 'provider-counts-v' + version, { seed: false });
      if (version) await setupInstalledConsent(installers, f, key, version);
      else f.run(candidate, ['setup', '--local']);
      const { database } = confirmInstalledUpgrade(installers, f, source, legacy);
      await seedCard(f, database);
      const observer = observe(f, { inject: version === 1 });
      const stop = () => JSON.parse(f.run(candidate, ['daemon', 'stop', '--local']));
      const countVectors = () => scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors');
      const client = version === 1 ? { ...f, environment: { ...f.environment,
        NODE_OPTIONS: '--import=' + observer.preload } } : f;
      const options = { ...(version && { key }), ...(version !== 1 && { preload: observer.preload }), ...(version === 2 && { linkedCardMode: 'off' }) };
      let startedAt;
      try {
        await withInstalledMcp(client, async tool => {
          const call = async (source, name, args, expectedPosts) => {
            const before = observer.requests().length;
            const reply = await observer.during(source, () => tool(name, args));
            assert.equal(reply.ok, true, source + ' failed with ' + reply.error?.code);
            assert.equal(observer.requests().length - before, expectedPosts, source + ' POST count');
            return reply.value;
          };
          assert.equal(countVectors(), 0);
          await call(find, find, search, 0);
          await call(read, read, search, 0);
          if (version !== 2) {
            compare(t, candidate, f, observer, version ? 'v1' : 'keyless', { execution: version ? 'in_process' : 'daemon' });
            if (version === 1) {
              await call('save', 'remember_memory', { content: 'The v1 opal ledger is in a vault.' }, 1);
              assert.deepEqual(readStatus(candidate, f).row.counts, { embeddings: empty() },
                'v1 baseline embedding calls stay outside the v2 counter series');
            }
            return;
          }
          const { memory } = await call('save', 'remember_memory', { content: 'The opal ledger is in a vault.' }, 1);
          await call('correct', 'correct_memory', { memoryId: memory.id, expectedRevision: memory.revision,
            content: 'The opal ledger is in a safe.' }, 1);
          await call('import', 'fixture_counted_import', { text: 'The opal frame is made of brass.' }, 1);
          await call('recall', 'recall_memory', { query }, 1);
          startedAt = compare(t, candidate, f, observer, 'v2 before sweep');

          await observer.during('sweep', async () => {
            const deadline = performance.now() + 5_000;
            while (countVectors() !== 1) {
              assert.ok(performance.now() < deadline, 'waiting for the Card vector sweep');
              await delay(20);
            }
          });
          assert.equal(observer.requests().filter(request => request.source === 'sweep').length, 1);
          await call(find, find, search, 1);
          await call(read, read, search, 1);
          assert.equal(compare(t, candidate, f, observer, 'v2 after sweep'), startedAt);
          const { status } = readStatus(candidate, f, 'zh');
          assert.deepEqual(status.provider_call_labels, { started_at: '程序啟動時間（UTC）', counts: '程序啟動後的供應商呼叫次數' });

          await call('failed', find, search, 1);
          compare(t, candidate, f, observer, 'POST failed');
          assert.equal((await tool('fixture_remove_key', {})).ok, true);
          await call(find, find, search, 0);
          compare(t, candidate, f, observer, 'removed key refused', { refused: find });
        }, options);
        if (version === 2) {
          const offset = observer.requests().length;
          await withInstalledMcp(client, async () => {
            const restarted = compare(t, candidate, f, observer, 'restart', { offset });
            assert.ok(restarted > startedAt, 'restart has a new process start time');
            assert.equal(observer.requests().length, offset);
          }, options);
        }
      } finally { assert.equal(stop().still_running, 0); }
    });
  });
});

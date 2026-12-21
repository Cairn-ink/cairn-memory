// Run once per source tree, passing its root as the argument. Time only one
// hook per fresh session and count actual transcript reads, including proofs.
import { createHook } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

// Count Node asynchronous filesystem requests (including FileHandle close).
// Only requests issued during the measured hook enter the delta.
let operations = 0;
const counter = createHook({ init(_, type) {
  if (type === 'FSREQPROMISE' || type === 'FSREQCALLBACK' || type === 'FILEHANDLECLOSEREQ') operations++;
} });
counter.enable();

const file = path => pathToFileURL(resolve(process.argv[2] ?? '.', path)).href;
const fixtures = name => file('integrations/client/test/fixtures/' + name + '.mjs');
const raw = name => file('integrations/client/raw/' + name + '.mjs');
const core = name => file('packaging/core-local/capture-' + name + '.mjs');
const { workerFixture } = await import(fixtures('local-worker-workspace'));
const { claude, codex } = await import(fixtures('raw-fixtures'));
const stub = fixtures('local-worker-retry-transport');
const { useCapture } = await import(stub);
const source = raw('local-source-open'), instrumented = source + '?measured';
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const url = new URL(specifier, context.parentURL).href;
    if (url === raw('local-transport')) return next(stub, context);
    if (url === source && context.parentURL !== instrumented) return next(instrumented, context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url !== instrumented) return next(url, context);
    return { shortCircuit: true, format: 'module', source: `
      import { openLocalSource as open } from ${JSON.stringify(source)};
      export let bytes = 0;
      export async function openLocalSource(path) {
        const file = await open(path);
        const read = file.read.bind(file);
        file.read = async (...args) => {
          const result = await read(...args);
          bytes += result.bytesRead;
          return result;
        };
        return file;
      }` };
  },
});
const meter = await import(instrumented);
const { createLocalRawWorker } = await import(raw('local-worker'));
const { localAuthorityInput } = await import(file('core/local-authority-input.mjs'));
const { loadIdentity, readSession } = await import(core('state'));
const { openWorkerSource, sourceBudget, verifyCursorSource, qualifySource } = await import(core('source'));
const { advanceCapture } = await import(core('progress'));
hooks.deregister();

async function coreHook(f, dispatch) {
  const { context } = f;
  const options = { ...f.options, authority: localAuthorityInput(f.options.expectedAuthority) };
  const operation = { check() {}, remaining: () => 110000, signal: new AbortController().signal };
  const identity = await loadIdentity(options, context, operation);
  try {
    const cursor = await readSession(identity, options.authority.client);
    const bytes = sourceBudget(operation), opened = await openWorkerSource(context, operation, bytes);
    try {
      await qualifySource(options, context, opened, operation);
      await verifyCursorSource(identity, opened, cursor);
      return await advanceCapture({ options, identity, context, opened, cursor, operation, bytes, dispatch });
    } finally { await opened.close(); }
  } finally { identity.key.fill(0); }
}

async function sample(worker, client, rows) {
  const f = workerFixture(null, { client, rows: [] });
  try {
    const local = createLocalRawWorker(f.options);
    const start = client === 'codex' ? 'eof' : 'beginning';
    assert.equal((await local.initialize({ ...f.context, start })).status, 'ready');
    f.writeSource(rows);
    let calls = 0;
    useCapture(async request => {
      calls++;
      return { status: 200, body: { version: 2, duplicate: false, memoryCount: 0,
        raw: { conversationId: 'synthetic-conversation', revision: 1,
          parts: request.messages.map(m => ({ messageId: m.id, index: m.part.index, saved: true, reason: null })) } } };
    });
    const dispatch = async () => { calls++; return { status: 'done' }; };
    const initialOps = operations, before = meter.bytes, started = performance.now();
    const result = worker === 'legacy' ? await local.run(f.context) : await coreHook(f, dispatch);
    const ms = performance.now() - started, bytes = meter.bytes - before;
    const ops = operations - initialOps;
    assert.ok(ops > 0 && (bytes > 0 || !rows.length));
    assert.ok((!rows.length && result.status === 'ready') || result.status === 'progress' || (rows.length === 2 && result.reason === 'work_limit'));
    assert.equal(calls, Number(result.status === 'progress'));
    return { bytes, ms, ops, calls };
  } finally { await f.workspace.cleanup(); }
}

const median = values => values.sort((a, b) => a - b)[2];
for (const worker of ['legacy', 'core-local']) {
  for (const [client, row] of [['claude-code', claude], ['codex', codex]]) {
    const normal = row('synthetic followup');
    const large = { ...row('synthetic omitted'), metadata: { ['x'.repeat(65537)]: 0 } };
    for (const rows of [[normal], [], [large, normal]]) {
      const samples = [];
      for (let i = 0; i < 5; i++) samples.push(await sample(worker, client, rows));
      assert.equal(new Set(samples.map(s => s.calls)).size, 1);
      console.log([process.version, worker, client, ['idle', 'normal', '(a)'][rows.length],
        median(samples.map(s => s.bytes)), median(samples.map(s => s.ms)).toFixed(3), median(samples.map(s => s.ops)), samples[0].calls].join('\t'));
    }
  }
}
counter.disable();

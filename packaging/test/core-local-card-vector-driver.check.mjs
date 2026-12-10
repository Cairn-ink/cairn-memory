import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadavg } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCardVectorSweep } from '../core-local/card-vector-sweep.mjs';
import { openStorage } from '../core-local/adapter-slot.mjs';
import { createTestWorkspace } from '../../tools/testing/workspace.mjs';
import { confirmInstalledUpgrade, documentTopics, legacyKeyedFixture, scalar,
  withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';

const key = 'synthetic-card-vector-driver-test';
const embeddings = 'https://api.openai.com/v1/embeddings';
const importTool = 'fixture_import_memories';
// Use canonical lowercase input so the stored bodies and query compare verbatim at dispatch.
const query = documentTopics[0].toLowerCase();
const savedBody = `the ${query} inventory is stored in a blue cabinet.`;
const replacementBody = `the ${query} inventory is stored in a red cabinet.`;
const importedBody = `the ${query} map has a silver frame.`;

const json = path => JSON.parse(readFileSync(path, 'utf8'));

// Diagnose managed startup and shutdown failures without losing the original RPC
// failure to an assertion in cleanup.
async function withInstalledMcp(f, work, { key, preload } = {}) {
  const { command, args } = json(join(f.home, '.claude.json')).mcpServers['cairn-local'];
  const child = spawn(command, ['--import', preload, ...args, '--context-read-linked-cards', 'off'], {
    cwd: f.parent, env: { ...f.environment, ...(key && { OPENAI_API_KEY: key }) }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let sequence = 0, stderr = '', failure;
  child.stderr.setEncoding('utf8').on('data', bytes => { stderr += bytes; });
  child.stdin.on('error', () => {});
  async function request(method, params = {}) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    try {
      const next = await lines.next();
      assert.ok(!next.done, method + ' ended before replying');
      const reply = JSON.parse(next.value);
      assert.equal(reply.id, id);
      assert.ok(reply.result && !reply.error, method + ' returned ' + reply.error?.code);
      return reply.result;
    } finally { clearTimeout(timer); }
  }
  try {
    await request('initialize');
    return await work(async (name, args) => {
      const result = await request('tools/call', { name, arguments: args });
      return JSON.parse(result.content[0].text);
    }, child.pid);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      const [code, signal] = await closed;
      if (failure) failure.message += '\nMCP exit ' + code + ' ' + (signal ?? '') + '\n' + stderr;
      else assert.equal(code, 0, stderr);
    } finally { clearTimeout(timer); reader.close(); }
  }
}

function observeFetch(f) {
  const log = join(f.parent, 'fetch-observations.jsonl');
  const operationFile = join(f.parent, 'fetch-operation');
  const preload = join(f.parent, 'fetch-observer.mjs');
  const tick = join(f.parent, 'sweep-permit');
  const response = join(f.parent, 'provider-response.json');
  const scanDelay = join(f.parent, 'lexical-delay');
  writeFileSync(response, '{}', { mode: 0o600 });
  writeFileSync(scanDelay, '0', { mode: 0o600 });
  writeFileSync(log, '', { mode: 0o600 });
  writeFileSync(operationFile, '', { mode: 0o600 });
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Expose the real import service to this fixture under the installed MCP scope.
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url.endsWith('/packaging/core-local/daemon-entry.mjs')) {
    const source = result.source.toString();
    const anchor = 'const timer = setTimeout(work, ms);';
    assert.ok(source.includes(anchor));
    return { ...result, source: \`import { existsSync, unlinkSync } from 'node:fs';\n\` + source
      .replace('process.exitCode = 1;', 'process.stderr.write(String(error.stack)); process.exitCode = 1;').replace(anchor, \`
      const timer = setTimeout(function untilPermitted() {
        if (ms === 1000 || ms === 15000 || ms === 60000) {
          const permit = ${JSON.stringify(tick)} + '-' + process.pid;
          if (!existsSync(permit)) {
            timer.refresh();
            return;
          }
          unlinkSync(permit);
        }
        work();
      }, ms === 1000 ? 10 : ms);
    \`) };
  }
  if (url.endsWith('/packages/adapter-sqlite/src/context-lexical.mjs')) {
    const source = result.source.toString();
    const anchor = 'async function lexical(tx, readSet, selection, query, depth, options) {';
    assert.ok(source.includes(anchor));
    return { ...result, source: \`
import { readFileSync as readDelay } from 'node:fs';
import { setTimeout as waitLexical } from 'node:timers/promises';
\` + source.replace(anchor, anchor + \`
  const fixtureDelay = Number(readDelay(${JSON.stringify(scanDelay)}, 'utf8'));
  if (fixtureDelay) await waitLexical(fixtureDelay);
\`) };
  }
  if (url.endsWith('/packaging/core-local/profile.mjs')) {
    return { ...result, source: result.source.toString() + \`
tools.push({
  name: ${JSON.stringify(importTool)},
  inputSchema: record({ items: array(1, 2, record({ text: content }, ['text'])) }, ['items'], true),
});
\` };
  }
  if (url.endsWith('/packaging/core-local/wire-tools.mjs')) {
    const source = result.source.toString();
    const anchor = "      case 'remember_memory': {";
    assert.ok(source.includes(anchor));
    return { ...result, source: source.replace(anchor, \`
      case ${JSON.stringify(importTool)}: {
        return reply(await service.importMemories(scope, args.items.map(({ text }) => ({ text, kind: 'fact' })),
          { kind: 'import', client: 'synthetic-import', sessionId: ${JSON.stringify(randomUUID())} }));
      }
\` + anchor) };
  }
  return result;
} });

// Preserve the registered launch identity and propagate the observer to any daemon worker.
const filename = fileURLToPath(import.meta.url);
const flag = process.execArgv.indexOf(filename);
assert.ok(flag > 0 && process.execArgv[flag - 1] === '--import');
process.execArgv.splice(flag - 1, 2);
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => spawn(command,
  args[0]?.endsWith('/daemon-worker.mjs') ? ['--import', filename, ...args] : args, options);
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  const operation = readFileSync(${JSON.stringify(operationFile)}, 'utf8');
  const request = url instanceof Request ? url : undefined;
  const endpoint = new URL(request?.url ?? url).href;
  const headers = new Headers(options?.headers ?? request?.headers);
  const authorized = headers.get('authorization') === 'Bearer ' + ${JSON.stringify(key)};
  let body;
  try { body = JSON.parse(options?.body ?? await request?.clone().text()); }
  catch { /* Record requests even when their body is invalid. */ }
  const input = typeof body?.input === 'string' ? [body.input] : body?.input;
  const inputs = Array.isArray(input) && input.every(text => typeof text === 'string') ? input : null;
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ operation, endpoint, authorized, inputs }) + '\\n');
  if (endpoint !== ${JSON.stringify(embeddings)} || !authorized || !inputs) return Response.error();
  const mode = JSON.parse(readFileSync(${JSON.stringify(response)}, 'utf8'));
  if (mode.delay) await sleep(mode.delay);
  if (mode.failure === 'http') return new Response('', { status: 429 });
  if (mode.failure === 'reject') throw new Error('synthetic rejection');
  if (mode.failure === 'invalid') return Response.json({ data: [] });
  return Response.json({ object: 'list', model: body.model,
    data: inputs.map((input, index) => {
      const vector = Array(body.dimensions).fill(0);
      vector[input.startsWith('Borealis') ? 1 : input.startsWith('Cinnabar') ? 2 : 0] = 1;
      return { index, embedding: vector };
    }) });
};
`, { mode: 0o600 });

  const operations = new Set();
  return {
    preload,
    operations,
    permitSweep: pid => writeFileSync(tick + '-' + pid, '', { mode: 0o600 }),
    sweepPermitted: pid => existsSync(tick + '-' + pid),
    provider: mode => writeFileSync(response, JSON.stringify(mode)),
    lexicalDelay: ms => writeFileSync(scanDelay, String(ms)),
    async during(operation, work) {
      assert.ok(!operations.has(operation), operation + ' ran twice');
      operations.add(operation);
      writeFileSync(operationFile, operation);
      try { return await work(); }
      finally { writeFileSync(operationFile, ''); }
    },
    requests: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse),
  };
}

function verifyRequests(observer, expectations, t) {
  const requests = observer.requests();
  const entries = Object.entries(expectations);
  const byOperation = Map.groupBy(requests, request => request.operation);
  for (const [operation] of entries) {
    const observed = byOperation.get(operation) ?? [];
    const embeddingRequests = observed.filter(request => request.endpoint === embeddings).length;
    t.diagnostic(JSON.stringify({ operation, embeddings: embeddingRequests, total: observed.length }));
  }
  assert.deepEqual(observer.operations, new Set(Object.keys(expectations)));
  for (const [operation, [count, allowedInputs]] of entries) {
    const observed = byOperation.get(operation) ?? [];
    for (const { endpoint, authorized } of observed) {
      assert.ok(endpoint === embeddings, operation + ' used an unexpected endpoint');
      assert.ok(authorized, operation + ' used unexpected authorization');
    }
    assert.equal(observed.length, count, operation + ' embedding request count');
    for (const { inputs } of observed) {
      assert.ok(inputs?.length === allowedInputs.length && inputs.every((text, index) => text === allowedInputs[index]),
        operation + ' sent inputs outside its exact allowlist');
    }
  }
  assert.ok(requests.every(({ operation }) => Object.hasOwn(expectations, operation)),
    'a request was sent outside an observed operation');
  assert.equal(requests.length, entries.reduce((sum, [, [count]]) => sum + count, 0), 'total request count');
}

async function buildCards(f, entry, cutoverState, observer) {
  const { generation } = json(join(cutoverState, 'capture-claude.json'));
  const installation = join(f.root, 'capture', 'claude', 'core-' + generation);
  const executable = join(dirname(entry), 'capture-cli.mjs');
  for (const [index, topic] of documentTopics.entries()) {
    const session = randomUUID();
    const transcript = join(f.home, '.claude', 'projects', session + '.jsonl');
    const hook = event => observer.during(`capture ${event} ${index + 1}`, () => {
      const child = spawnSync(process.execPath, ['--import', observer.preload, executable,
        'hook', '--installation', installation, '--event', event], {
        cwd: f.parent, env: { ...f.environment, OPENAI_API_KEY: key }, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript }),
        timeout: 45_000, killSignal: 'SIGKILL',
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, 'installed capture hook failed: ' + child.stderr);
    });
    writeFileSync(transcript, '', { mode: 0o600 });
    await hook('SessionStart');
    const text = `${topic} workshop checklist
- The ${topic} crew keeps a brass compass in the cabinet beside the clock.
- Before opening, check the side door latch and test the emergency bell.
- On Friday, copy the route map to the green binder and return the cabinet key.`;
    writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
      timestamp: new Date(Date.UTC(2025, 1, 2 + index)).toISOString(),
      message: { content: [{ type: 'text', text }] },
    }) + '\n');
    await hook('Stop');
  }
}

const methods = ['find_memory_candidates', 'read_memory_context'];
const kinds = [['memory'], ['card'], ['memory', 'card']];
const seedArgs = { query, types: ['memory'], intent: 'current', semantic: false };
const before = 'v2 before sweep';
const after = 'v2 after sweep';

function plan(observer, stage) {
  const expected = {};
  async function operation(label, count, input, work) {
    const name = stage + ' / ' + label;
    expected[name] = [count, input];
    const before = observer.requests().length;
    const result = await observer.during(name, work);
    assert.equal(observer.requests().length - before, count, name + ' request count');
    return result;
  }
  return { expected, operation };
}

function assertOK(reply, label) {
  assert.equal(reply.ok, true, label + ' failed with ' + reply.error?.code);
  return reply.value;
}

async function sourceCalls(tool, operation, { keyed, suffix = '', queries = 0, memoryQueries = queries }) {
  const call = (name, title, args, count = 0, input = []) =>
    operation(title, count, input, async () => assertOK(await tool(name, args), title));
  const count = Number(keyed);
  const saved = await call('remember_memory', 'save', { content: savedBody + suffix }, count, count ? [savedBody + suffix] : []);
  const { id, revision } = saved.memory;
  await call('correct_memory', 'correct', { memoryId: id, expectedRevision: revision, content: replacementBody + suffix },
    count, count ? [replacementBody + suffix] : []);
  const imported = await operation('import', count, count ? [importedBody + suffix] : [],
    () => tool(importTool, { items: [{ text: importedBody + suffix }] }));
  if (keyed) assert.equal(assertOK(imported, 'import').imported, 1);
  else assert.equal(imported.error.code, 'capability_unavailable');

  for (const contextMode of [undefined, 'source-evidence']) {
    const label = contextMode ? 'recall source-evidence' : 'recall plain';
    const result = await operation(label, count, count ? [query] : [], () => tool('recall_memory', { query, contextMode }));
    assert.equal(result.ok, keyed);
    if (!keyed) assert.equal(result.error.code, 'model_not_configured');
  }

  for (const types of kinds) {
    const expected = types.includes('memory') ? memoryQueries : queries;
    for (const method of methods) {
      const result = await call(method, method + ' ' + types.join('+'), { query, types, intent: 'current' },
        expected, expected ? [query] : []);
      assert.ok(result.items.length, method + ' should return the synthetic match');
      if (expected && types.length === 1 && types[0] === 'card') {
        if (method === methods[0]) assert.ok(result.items.some(item => item.channels.semantic !== null));
        else assert.ok(result.items.some(item => item.ref.type === 'card'));
      }
    }
  }
  await call('inspect_memory', 'inspect', { memoryId: id });
}

function cardProjection(topic) {
  const title = topic + ' workshop checklist';
  const body = title + '\n' +
    '- The ' + topic + ' crew keeps a brass compass in the cabinet beside the clock.\n' +
    '- Before opening, check the side door latch and test the emergency bell.\n' +
    '- On Friday, copy the route map to the green binder and return the cabinet key.';
  return { title, body };
}

function exactCardInputs(database) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const expected = new Map(documentTopics.map(topic => {
      const card = cardProjection(topic);
      return [card.title, card.body];
    }));
    const rows = db.prepare('SELECT title, body FROM cairn_document_cards ORDER BY namespace_key, id').all();
    assert.equal(rows.length, expected.size);
    return rows.map(({ title, body }) => {
      assert.equal(body, expected.get(title));
      return title + '\n\n' + body;
    });
  } finally { db.close(); }
}

async function sourceMatrix(installers, t) {
  for (const stage of ['keyless', 'v1', before]) {
    const { f, source, legacy } = await legacyKeyedFixture(installers, 'driver-' + stage.replaceAll(' ', '-'), { seed: false });
    if (stage === before) f.environment.OPENAI_API_KEY = key;
    f.run(installers.candidate, stage === before ? ['setup', '--local', '--agree-card-embeddings'] : ['local-cutover', '--activate']);
    const { ownerId: owner, projectId: project, migration: { cutover } } = json(join(f.root, 'installation.json'));
    const maintenance = join(f.root, '.cutover-' + cutover.id);
    const consent = join(maintenance, 'provider-consent.json');
    if (stage === 'v1') writeFileSync(consent, JSON.stringify({ version: 1, owner, project, profile: 'openai-baseline-v1' }) + '\n', { mode: 0o600 });
    if (stage === 'keyless') assert.equal(existsSync(consent), false);
    else assert.deepEqual(json(consent), { version: stage === 'v1' ? 1 : 2, owner, project,
      profile: 'openai-baseline-v' + (stage === 'v1' ? '1' : '2') });
    delete f.environment.OPENAI_API_KEY;

    const { database, entry } = confirmInstalledUpgrade(installers, f, source, legacy);
    const observe = observeFetch(f);
    const first = plan(observe, stage);
    const final = plan(observe, after);
    const count = () => scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors');
    try {
      await buildCards(f, entry, maintenance, {
        ...observe, during: (label, work) => first.operation(label, 0, [], work),
      });
      assert.equal(count(), 0);
      await withInstalledMcp(f, async (tool, pid) => {
        // Give the keyless process a stray synthetic key to show that it cannot authorize POSTs.
        await sourceCalls(tool, first.operation, { keyed: stage !== 'keyless', memoryQueries: Number(stage === before) });
        if (stage !== before) return;
        const exactInputs = exactCardInputs(database);
        await withInstalledMcp(f, async (contender, contenderPid) => {
          assertOK(await contender(methods[0], seedArgs), 'second direct process');
          await first.operation('sweep', 1, exactInputs, async () => {
            observe.provider({ delay: 200 });
            observe.permitSweep(pid);
            observe.permitSweep(contenderPid);
            await until(() => !observe.sweepPermitted(pid) && !observe.sweepPermitted(contenderPid), 3_000);
            await until(() => count() === 3, 3_000);
            observe.provider({});
          });
        }, { key, preload: observe.preload });
        await sourceCalls(tool, final.operation, { keyed: true, suffix: ' second sample.', queries: 1 });
        await checkContinuations(tool, final.operation);
        await checkPartialCoverage(tool, database, final.operation);
      }, { key, preload: observe.preload });

      if (stage === before) {
        await buildCards(f, entry, maintenance, {
          ...observe, during: (label, work) => final.operation(label, 0, [], work),
        });
      }
      if (stage === before) {
        const beforeCalls = observe.requests().length;
        await withInstalledMcp(f, async tool => {
          for (const method of methods) assertOK(await tool(method, { ...seedArgs, semantic: undefined }), method);
        }, { preload: observe.preload });
        assert.equal(observe.requests().length, beforeCalls);
      }
      verifyRequests(observe, { ...first.expected, ...final.expected }, t);
      assert.equal(count(), stage === before ? 3 : 0);
      if (stage === before && process.env.CAIRN_CVD2_LATENCY === '1') await latency(t, f, consent, observe);
    } finally { f.run(installers.candidate, ['daemon', 'stop', '--local']); }
  }
}

async function checkContinuations(tool, operation) {
  const input = { query: 'workshop', types: ['card'], intent: 'current', limit: 1 };
  for (const semantic of [false, true]) {
    const options = { ...input, semantic };
    const count = Number(semantic);
    const expected = count ? [input.query] : [];
    const first = await operation('cursor start ' + semantic, count, expected, async () =>
      assertOK(await tool(methods[0], options), 'cursor start'));
    assert.ok(first.nextCursor);
    await operation('cursor continuation ' + semantic, count, expected, async () => {
      const next = assertOK(await tool(methods[0], { ...options, cursor: first.nextCursor }), 'cursor continuation');
      assert.notDeepEqual(next.items, first.items);
    });
  }
  for (const method of methods) {
    await operation('disabled ' + method, 0, [], async () => assertOK(await tool(method, seedArgs), 'semantic disabled'));
    await operation('history ' + method, 0, [], async () =>
      assertOK(await tool(method, { ...seedArgs, semantic: undefined, intent: 'history' }), 'history'));
  }
}

async function checkPartialCoverage(tool, database, operation) {
  const db = new DatabaseSync(database);
  try {
    const vectors = db.prepare('SELECT * FROM cairn_document_card_vectors ORDER BY card_id').all();
    const statement = db.prepare('INSERT INTO cairn_document_card_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    try {
      db.prepare('DELETE FROM cairn_document_card_vectors WHERE card_id <> ?').run(vectors[0].card_id);
      for (const types of [['memory'], ['memory', 'card']]) {
        for (const method of methods) {
          await operation('single vector ' + method + ' ' + types.join('+'), 1, [query], async () =>
            assertOK(await tool(method, { query, types, intent: 'current' }), method));
        }
      }
      for (const row of vectors.slice(1)) statement.run(...Object.values(row));
      const input = { query: 'workshop', types: ['card'], intent: 'current', limit: 1 };
      const first = await operation('stale cursor start', 1, [input.query], async () =>
        assertOK(await tool(methods[0], input), 'stale cursor start'));
      assert.ok(first.nextCursor);
      db.exec('DELETE FROM cairn_document_card_vectors');
      await operation('stale cursor continuation', 0, [], async () => {
        const reply = await tool(methods[0], { ...input, cursor: first.nextCursor });
        assert.equal(reply.error?.code, 'cursor_stale');
      });
    } finally {
      db.exec('DELETE FROM cairn_document_card_vectors');
      for (const row of vectors) statement.run(...Object.values(row));
    }
  } finally { db.close(); }
}

test('installed source census and 07 for memory-only, card-only and mixed before and after the sweep',
  { skip: process.platform !== 'linux', timeout: 600_000 }, async t => {
    await withUpgradeInstallers(installers => sourceMatrix(installers, t));
  });

function rankProjection(result) {
  return result.items.map(({ ref, rank, channels, fusionScore }) => ({ ref, rank, channels, fusionScore }));
}

async function latency(t, f, consent, observe) {
  const v2 = readFileSync(consent, 'utf8');
  const v1 = v2.replace('"version":2', '"version":1').replace('baseline-v2', 'baseline-v1');
  const startedLoad = loadavg();
  const samples = Number(process.env.CAIRN_CVD2_LATENCY_PAIRS ?? 100);
  const cohorts = [
    ['no provider', {}, 1_000, false], ['semantic:false', {}, 1_000, true, false], ['0 ms', {}, 1_000, true],
    ['50 ms', { delay: 50 }, 1_000, true], ['150 ms', { delay: 150 }, 1_000, true],
    ['200 ms', { delay: 200 }, 1_000, true], ['HTTP 429', { failure: 'http' }, 1_000, true],
    ['reject', { failure: 'reject' }, 1_000, true], ['invalid', { failure: 'invalid' }, 1_000, true],
    ['over cutoff', { delay: 650 }, 1_000, true], ['small budget', { delay: 250 }, 200, true],
  ];
  t.diagnostic(JSON.stringify({ latencyLoadBefore: startedLoad }));
  try {
    // v2-at-launch permits the composition, and each request still validates
    // the live receipt. Park the sweep throughout the content-free sample.
    for (const [label, response, budget, keyed, semantic] of cohorts) {
      observe.provider(response);
      const results = new Map();
      // Launch paired sessions with their respective recorded version.
      writeFileSync(consent, v1);
      await withInstalledMcp(f, async v1Tool => {
        writeFileSync(consent, v2);
        await withInstalledMcp(f, async v2Tool => {
          for (const method of methods) {
            const args = { ...seedArgs, semantic, deadlineMs: budget };
            const fallback = Boolean(response.failure) || (response.delay ?? 0) > budget / 2;
            const measure = async (tool, arm) => {
              const key = arm + ' ' + method;
              const started = performance.now();
              const result = assertOK(await tool(method, args), key);
              const elapsed = performance.now() - started;
              results.set(key, [...(results.get(key) ?? []), elapsed]);
              return rankProjection(result);
            };
            await v1Tool(method, args);
            await v2Tool(method, args);
            for (let i = 0; i < samples; i++) {
              const pair = [[v1Tool, 'v1'], [v2Tool, 'v2']];
              if (i % 2) pair.reverse();
              const ranks = [];
              for (const [tool, arm] of pair) ranks.push(await measure(tool, arm));
              if (fallback || !keyed || semantic === false) assert.deepEqual(...ranks);
            }
          }
        }, { key: keyed ? key : undefined, preload: observe.preload });
      }, { key: keyed ? key : undefined, preload: observe.preload });
      for (const [arm, values] of results) {
        values.sort((a, b) => a - b);
        const p = quantile => Number(values[Math.ceil(quantile * values.length) - 1].toFixed(2));
        t.diagnostic(JSON.stringify({ latency: label, arm, n: values.length, p50: p(0.5), p95: p(0.95),
          overBudget: values.filter(ms => ms > budget).length, budget, load: loadavg() }));
      }
    }
  } finally { writeFileSync(consent, v2); }

  // Let lexical work use most of the time while a late provider ignores abort.
  observe.provider({ delay: 500 });
  observe.lexicalDelay(125);
  await withInstalledMcp(f, async tool => {
    for (const method of methods) {
      const args = { ...seedArgs, deadlineMs: 240 };
      const lexical = assertOK(await tool(method, args), method);
      const started = performance.now();
      const hybrid = assertOK(await tool(method, { ...args, semantic: undefined }), method);
      assert.deepEqual(rankProjection(hybrid), rankProjection(lexical));
      assert.ok(performance.now() - started < 240);
    }
  }, { key, preload: observe.preload });
  t.diagnostic(JSON.stringify({ latencyLoadAfter: loadavg() }));
}

function sweepHarness({ cards, uow, pause, embed, authorize, withState }) {
  const delays = [];
  const timers = new Set();
  let now = 0;
  const scope = { owner: 'driver-owner', namespace: null };
  const target = { model: 'driver-model', dimensions: 2 };
  const sweep = createCardVectorSweep({ cards, uow, pause, scope, target, authorize, embed, withState,
    now: () => now, wallTime: () => now, jitter: () => 0,
    schedule(work, delay) {
      delays.push(delay);
      const timer = { work, at: now + delay };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  });
  return { sweep, scope, target, delays, advance(ms) {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.at <= now && timers.delete(timer)) timer.work();
    }
  } };
}

function stateHarness() {
  let state = { after: null, failures: 0, nextAt: 0 };
  let locked = false;
  let counts = 0;
  return {
    state: () => state,
    attempts: () => counts,
    async withState(call, work) {
      counts++;
      if (locked) return false;
      locked = true;
      try {
        const snapshot = state;
        await work(snapshot, next => { state = next; });
      } finally { locked = false; }
      return true;
    },
  };
}

async function until(predicate, timeout = 1000) {
  const deadline = performance.now() + timeout;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'waiting for synthetic sweep checkpoint timed out');
    await delay(1);
  }
}

test('sweep defers foreground work and contenders, bounds the batch and lock, advances then idles', async () => {
  const state = stateHarness();
  const cursor = { namespace: null, id: 'card-8' };
  const scope = { owner: 'driver-owner', namespace: null };
  const all = Array.from({ length: 9 }, (_, i) => ({ ref: { id: 'card-' + (i + 1), scope, bodyRevision: 1 },
    contentHash: 'hash-' + i, text: 'Synthetic card ' + i }));
  const provider = Promise.withResolvers();
  const sends = [], writes = [], lockWindows = [], rechecks = [];
  const options = {
    cards: {
      async embeddingBacklog(tx, _set, { limit, after, onlyCardIds }) {
        assert.equal(tx.readOnly, true);
        assert.equal(limit, 8);
        const remaining = after ? all.slice(8) : all;
        if (onlyCardIds) rechecks.push(onlyCardIds);
        return { cards: remaining.filter(card => !writes.includes(card.ref.id) &&
          (!onlyCardIds || onlyCardIds.includes(card.ref.id))).slice(0, limit),
          next: remaining.length > limit ? cursor : null };
      },
      async putEmbedding(tx, _scope, ref) {
        assert.equal(tx.readOnly, false);
        writes.push(ref.id);
      },
    },
    uow: { run: (_owner, scope, fn) => fn({ readOnly: !!scope.readOnly }) },
    pause: { get: () => ({ paused: false }) },
    authorize: async () => {},
    async embed(payload) {
      sends.push(payload);
      await provider.promise;
      return payload.map(() => Float32Array.of(1, 0));
    },
    withState(args, fn) {
      lockWindows.push(args.deadline);
      return state.withState(args, fn);
    },
  };
  const first = sweepHarness(options);
  const second = sweepHarness(options);
  try {
    assert.deepEqual(first.delays, []);
    const release = first.sweep.enter();
    first.sweep.afterReply();
    first.sweep.afterReply();
    first.advance(1000);
    assert.equal(state.attempts(), 0);
    release();
    first.advance(15_000);
    await until(() => sends.length === 1);
    assert.deepEqual(first.delays.slice(0, 4), [1000, 15_000, 2_000, 1_500]);
    assert.equal(lockWindows[0] - 16_000, 25);
    second.sweep.afterReply();
    second.advance(1000);
    await until(() => state.attempts() === 2);
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0], all.slice(0, 8).map(card => card.text));
    assert.deepEqual(rechecks, [all.slice(0, 8).map(card => card.ref.id)]);
    assert.deepEqual(writes, []);
    provider.resolve();
    await until(() => state.state().after?.id === cursor.id);
    await until(() => first.delays.at(-1) === 15_000);
    assert.equal(writes.length, 8);
    first.advance(15_000);
    await until(() => writes.length === 9);
    await until(() => state.state().after === null);
    await until(() => first.delays.at(-1) === 15_000);
    first.advance(15_000);
    await until(() => state.state().after?.id === cursor.id);
    await until(() => first.delays.at(-1) === 15_000);
    first.advance(15_000);
    await until(() => first.delays.at(-1) === 60_000);
    assert.equal(sends.length, 2);
  } finally { provider.resolve(); await Promise.all([first.sweep.close(), second.sweep.close()]); }
});

test('provider timeout ignores its late reply and persists a capped exponential backoff', async () => {
  const state = stateHarness();
  let sends = 0;
  const pending = Promise.withResolvers();
  const input = { ref: { id: 'card', scope: {}, bodyRevision: 1 }, contentHash: 'hash', text: 'Synthetic card' };
  const harness = sweepHarness({
    cards: { embeddingBacklog: () => ({ cards: [input], next: null }),
      putEmbedding() { assert.fail('late vector must be discarded'); } },
    uow: { run: (_owner, _options, work) => work({}) },
    pause: { get: () => ({ paused: false }) },
    authorize: async () => {},
    embed: async () => { sends++; return sends === 1 ? pending.promise : Promise.reject(Error('synthetic busy')); },
    withState: state.withState,
  });
  try {
    harness.sweep.afterReply();
    harness.advance(1000);
    await until(() => sends === 1);
    harness.advance(1500);
    await until(() => state.state().failures === 1);
    pending.resolve([Float32Array.of(1, 0)]);
    for (const [offset, failures] of [[15_000, 2], [30_000, 3], [60_000, 4], [120_000, 5], [240_000, 6], [480_000, 7]]) {
      await until(() => harness.delays.at(-1) === offset);
      harness.advance(offset);
      await until(() => state.state().failures === failures);
    }
    assert.equal(sends, 7);
    await until(() => harness.delays.at(-1) === 900_000);
  } finally { await harness.sweep.close(); }
});

for (const change of ['forget', 'edit', 'remove key', 'pause', 'shutdown']) {
  test('sweep discards a vector when ' + change + ' happens after dispatch', { timeout: 10_000 }, async t => {
    const workspace = createTestWorkspace(t);
    const database = join(workspace.path, 'driver.sqlite');
    const runtime = await openStorage(database, undefined);
    const { uow, documentCards: cards, pause } = runtime.storage;
    const scope = { owner: 'driver-owner', namespace: null };
    const record = { scope, id: 'card', origin: 'manual', title: 'Synthetic card', body: 'A content-free fixture.',
      contentHash: 'hash', date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    const write = action => uow.run(scope.owner, { pauseLock: true }, action);
    const dispatched = Promise.withResolvers(), pending = Promise.withResolvers();
    const state = stateHarness();
    let key = true;
    const posts = [];
    const targets = [];
    const authorize = async () => {
      if (!key) throw new Error('card_vector_dispatch_refused');
    };
    const harness = sweepHarness({ uow, pause, authorize,
      cards: { ...cards, async putEmbedding(...args) {
        const result = await cards.putEmbedding(...args);
        targets.push(result);
        return result;
      } },
      withState: state.withState,
      async embed(inputs) {
        await authorize();
        posts.push(inputs.length);
        dispatched.resolve();
        return pending.promise;
      },
    });
    try {
      await write(tx => cards.put(tx, scope, record));
      harness.sweep.afterReply();
      harness.advance(1000);
      await dispatched.promise;
      if (change === 'forget') await write(tx => cards.purgeById(tx, scope, record.id, 'forget'));
      if (change === 'edit') await write(tx => cards.put(tx, scope, { ...record, body: 'Changed fixture.', contentHash: 'changed-hash' }));
      if (change === 'pause') await write(tx => pause.set(tx, scope.owner, true));
      if (change === 'remove key') key = false;
      if (change === 'shutdown') await harness.sweep.close();
      pending.resolve([Float32Array.of(1, 0)]);
      if (change === 'forget' || change === 'edit') {
        await until(() => targets.length === 1);
        assert.ok(['hidden', 'stale'].includes(targets[0]));
      } else if (change !== 'shutdown') {
        await until(() => harness.delays.at(-1) === 15_000);
        harness.advance(15_000);
        await until(() => state.attempts() === 2);
        await until(() => harness.delays.at(-1) === 15_000);
      }
      assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors'), 0);
      assert.deepEqual(posts, [1]);
    } finally {
      pending.resolve([Float32Array.of(1, 0)]);
      await harness.sweep.close();
      await runtime.close();
    }
  });
}

for (const method of ['findCandidates', 'readContext']) {
  for (const types of [['memory'], ['memory', 'card']]) {
    test('07 ' + method + ' ' + types.join('+') + ' uses memory semantic before card indexing', async t => {
      const workspace = createTestWorkspace(t);
      const scope = { owner: 'synthetic-owner', namespace: null };
      const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [0] };
      const sent = [];
      const runtime = await openStorage(join(workspace.path, 'query.sqlite'), undefined, { provider: {
        owner: scope.owner, readKey: () => key, authorize: async () => {}, authorizeV2: async () => {},
        sweep: { scope, callbacks: () => ({}) },
        async request(url, options) {
          assert.equal(url, embeddings);
          assert.equal(options.headers.Authorization, 'Bearer ' + key);
          const { model, input, dimensions } = JSON.parse(options.body);
          sent.push(input);
          const vector = [1, ...Array(dimensions - 1).fill(0)];
          return Response.json({ object: 'list', model, data: input.map((_, index) => ({ index, embedding: vector })) });
        },
      } });
      try {
        const { service, storage: { documentCards: cards, uow } } = runtime;
        const card = { scope, id: 'amaranth-card', origin: 'manual', title: 'Amaranth', body: 'A synthetic amaranth card.',
          contentHash: 'amaranth-hash', date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
        const write = work => uow.run(scope.owner, { pauseLock: true }, work);
        assert.equal((await service.save(scope, savedBody, { kind: 'mcp', client: null, sessionId: null })).status, 'saved');
        assert.deepEqual(sent.splice(0), [[savedBody]]);
        await write(tx => cards.put(tx, scope, card));
        const args = { query, types, intent: 'current' };
        await service[method](readSet, { ...args, semantic: false });
        assert.deepEqual(sent, [], 'explicit lexical mode sends no query POST');
        const beforeIndexing = await service[method](readSet, args);
        assert.deepEqual(sent.splice(0), [[query]], 'exactly one memory query POST before card indexing');
        if (method === 'findCandidates') {
          assert.deepEqual(beforeIndexing.items.filter(item => item.channels.semantic).map(item => item.ref.type), ['memory']);
        } else {
          assert.equal(beforeIndexing.diagnostics.candidates.channels.semantic.state, 'ready');
          if (types.includes('card')) assert.equal(beforeIndexing.diagnostics.candidates.coverage.byType.card.embedded, null);
        }
        await write(tx => cards.putEmbedding(tx, scope, { scope, id: card.id, bodyRevision: 1 }, card.contentHash, {
          model: 'text-embedding-3-small', dimensions: 1536, vector: Float32Array.from([1, ...Array(1535).fill(0)]),
        }));
        const indexed = await service[method](readSet, args);
        assert.deepEqual(sent, [[query]], 'exactly one query POST after indexing');
        if (method === 'findCandidates') assert.ok(indexed.items.some(item => item.channels.semantic));
      } finally { await runtime.close(); }
    });
  }
}

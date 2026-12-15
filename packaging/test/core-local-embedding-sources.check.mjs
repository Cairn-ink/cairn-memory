import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { confirmInstalledUpgrade, documentTopics, legacyKeyedFixture, scalar, setupInstalledConsent,
  withInstalledMcp, withUpgradeInstallers } from '../../tools/testing/local-cutover-keyed-fixture.mjs';

const key = 'synthetic-embedding-sources-test';
const embeddings = 'https://api.openai.com/v1/embeddings';
const importTool = 'fixture_import_memories';
// Use canonical lowercase input so the stored bodies and query compare verbatim at dispatch.
const query = documentTopics[0].toLowerCase();
const savedBody = `the ${query} inventory is stored in a blue cabinet.`;
const replacementBody = `the ${query} inventory is stored in a red cabinet.`;
const importedBody = `the ${query} map has a silver frame.`;
const searchTypes = [['memory'], ['card'], ['memory', 'card']];

// Each entry is [request count, exact input strings per request].
const expectationsByConsentVersion = {
  1: {
    'capture SessionStart 1': [0, []],
    'capture Stop 1': [0, []],
    'capture SessionStart 2': [0, []],
    'capture Stop 2': [0, []],
    'capture SessionStart 3': [0, []],
    'capture Stop 3': [0, []],
    save: [1, [savedBody]],
    correct: [1, [replacementBody]],
    import: [1, [importedBody]],
    'recall plain': [1, [query]],
    'recall source-evidence': [1, [query]],
    'read_memory_context memory': [0, []],
    'read_memory_context card': [0, []],
    'read_memory_context memory+card': [0, []],
    'find_memory_candidates memory': [0, []],
    'find_memory_candidates card': [0, []],
    'find_memory_candidates memory+card': [0, []],
    inspect: [0, []],
  },
};

function v2Expectations(exactStoredCardProjectionInputs) {
  return {
    ...expectationsByConsentVersion[1],
    'read_memory_context memory': [1, [query]],
    'read_memory_context memory+card': [1, [query]],
    'find_memory_candidates memory': [1, [query]],
    'find_memory_candidates memory+card': [1, [query]],
    'card-vector sweep': [1, exactStoredCardProjectionInputs],
    'read_memory_context memory after indexing': [1, [query]],
    'read_memory_context card after indexing': [1, [query]],
    'read_memory_context memory+card after indexing': [1, [query]],
    'find_memory_candidates memory after indexing': [1, [query]],
    'find_memory_candidates card after indexing': [1, [query]],
    'find_memory_candidates memory+card after indexing': [1, [query]],
  };
}

const json = path => JSON.parse(readFileSync(path, 'utf8'));

function observeFetch(f) {
  const log = join(f.parent, 'fetch-observations.jsonl');
  const operationFile = join(f.parent, 'fetch-operation');
  const preload = join(f.parent, 'fetch-observer.mjs');
  writeFileSync(log, '', { mode: 0o600 });
  writeFileSync(operationFile, '', { mode: 0o600 });
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

// Expose the real import service to this fixture under the installed MCP scope.
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url.endsWith('/packaging/core-local/daemon-entry.mjs')) {
    const source = result.source.toString();
    const anchor = 'const timer = setTimeout(work, ms);';
    assert.ok(source.includes(anchor));
    return { ...result, source: "import { readFileSync } from 'node:fs';\\n" + source.replace(anchor, \`
      const sweep = [1000, 15000, 60000].includes(ms);
      const timer = setTimeout(() => {
        if (sweep && readFileSync(${JSON.stringify(operationFile)}, 'utf8') !== 'card-vector sweep') {
          timer.refresh();
          return;
        }
        work();
      }, sweep ? 20 : ms);
    \`) };
  }
  if (url.endsWith('/packaging/core-local/profile.mjs')) {
    return { ...result, source: result.source.toString() + \`
tools.push({
  name: ${JSON.stringify(importTool)},
  inputSchema: record({ items: array(1, 2, record({ text: content }, ['text'])) }, ['items'], true),
});
// The linked-card tool list is derived at load; offer the fixture tool there too.
linkedCardTools.push(tools.at(-1));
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
  const vector = [1, ...Array(body.dimensions - 1).fill(0)];
  return Response.json({ object: 'list', model: body.model,
    data: inputs.map((_, index) => ({ index, embedding: vector })) });
};
`, { mode: 0o600 });

  const operations = new Set();
  return {
    preload,
    operations,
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
        cwd: f.parent, env: { ...f.environment, OPENAI_API_KEY: key }, stdio: ['pipe', 'ignore', 'ignore'],
        input: JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcript }),
        timeout: 45_000, killSignal: 'SIGKILL',
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, 'installed capture hook failed');
    });
    writeFileSync(transcript, '', { mode: 0o600 });
    await hook('SessionStart');
    writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), promptSource: 'typed',
      timestamp: new Date(Date.UTC(2025, 1, 2 + index)).toISOString(),
      message: { content: [{ type: 'text', text: cardBody(topic) }] },
    }) + '\n');
    await hook('Stop');
  }
}

function cardBody(topic) {
  return `${topic} workshop checklist
- The ${topic} crew keeps a brass compass in the cabinet beside the clock.
- Before opening, check the side door latch and test the emergency bell.
- On Friday, copy the route map to the green binder and return the cabinet key.`;
}

function checkedCardProjections(database) {
  const expected = new Map(documentTopics.map(topic => [topic + ' workshop checklist', cardBody(topic)]));
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare('SELECT title, body FROM cairn_document_cards ORDER BY namespace_key, id').all();
    assert.deepEqual(new Map(rows.map(({ title, body }) => [title, body])), expected);
    return rows.map(({ title, body }) => title + '\n\n' + body);
  } finally { db.close(); }
}

// Twice the previous work: both linked-card modes, each with consent v1 and v2.
const linux = { skip: process.platform !== 'linux', timeout: 240_000 };
// No flag runs the installed default (session-linked cards); 'off' keeps the previous tool set.
// One installer set serves both modes because withUpgradeInstallers runs once per process.
const cases = [['linked cards off', 'off'], ['installed default linked cards', undefined]]
  .flatMap(([modeLabel, linkedCardMode]) => [1, 2].map(expectedVersion => [modeLabel, linkedCardMode, expectedVersion]));
test('consented installed engine sends only the approved embedding inputs for each operation', linux, async t => {
  await withUpgradeInstallers(async installers => {
    for (const [modeLabel, linkedCardMode, expectedVersion] of cases) await t.test(`${modeLabel}, consent v${expectedVersion}`, async t => {
      const { f, source, legacy } = await legacyKeyedFixture(installers,
        `embedding-sources-${linkedCardMode ?? 'default'}-v${expectedVersion}`, { seed: false });
      if (expectedVersion === 1) await setupInstalledConsent(installers, f, key, 1);
      else await setupInstalledConsent(installers, f, key, 2);
      const { migration: { cutover } } = json(join(f.root, 'installation.json'));
      const cutoverState = join(f.root, '.cutover-' + cutover.id);
      const { version } = json(join(cutoverState, 'provider-consent.json'));
      assert.equal(version, expectedVersion);
      const { database, entry } = confirmInstalledUpgrade(installers, f, source, legacy);
      const observer = observeFetch(f);
      const stopDaemon = () => {
        const result = JSON.parse(f.run(installers.candidate, ['daemon', 'stop', '--local']));
        assert.equal(result.still_running, 0, 'installed daemon still holds the store');
      };
      const countCardVectors = () => scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors');

      let expectations = expectationsByConsentVersion[1];
      let storedCards, cardVectorRowsBefore, contextCards, findCards;
      try {
        await buildCards(f, entry, cutoverState, observer);
        stopDaemon();
        storedCards = scalar(database, 'SELECT count(*) FROM cairn_document_cards');
        assert.equal(storedCards, documentTopics.length, 'capture must build the fixture Cards');
        cardVectorRowsBefore = countCardVectors();
        assert.equal(cardVectorRowsBefore, 0, 'capture must leave the Card vector table empty');

        await withInstalledMcp(f, async tool => {
          const call = async (operation, name, args) => {
            const reply = await observer.during(operation, () => tool(name, args));
            assert.equal(reply.ok, true, operation + ' failed with ' + reply.error?.code);
            return reply.value;
          };
          const saved = await call('save', 'remember_memory', { content: savedBody });
          const { id, revision } = saved.memory;
          const { memory } = await call('correct', 'correct_memory',
            { memoryId: id, expectedRevision: revision, content: replacementBody });
          assert.equal(memory.content, replacementBody);
          const imported = await call('import', importTool, { items: [{ text: importedBody }] });
          assert.equal(imported.imported, 1);

          const plain = await call('recall plain', 'recall_memory', { query });
          assert.ok(plain.memories.some(({ memory }) => memory.content === importedBody));
          const evidence = await call('recall source-evidence', 'recall_memory', { query, contextMode: 'source-evidence' });
          assert.ok(evidence.memories.some(({ receipts }) => receipts.some(({ excerpt }) => excerpt === replacementBody)));

          for (const types of searchTypes) {
            const search = { query, types, intent: 'current' };
            const label = types.join('+');
            const context = await call('read_memory_context ' + label, 'read_memory_context', search);
            const found = await call('find_memory_candidates ' + label, 'find_memory_candidates', search);
            if (label === 'card') {
              const matchingCards = context.items.filter(({ ref, body }) =>
                ref.type === 'card' && body.toLowerCase().includes(query));
              const matchingCardIds = new Set(matchingCards.map(({ ref }) => ref.id));
              contextCards = matchingCards.length;
              findCards = found.items.filter(({ ref }) => ref.type === 'card' && matchingCardIds.has(ref.cardId)).length;
              assert.ok(contextCards > 0, 'card-only Context Read must return a Card matching the query');
              assert.ok(findCards > 0, 'card-only find must return a matching Card');
            }
          }
          const inspected = await call('inspect', 'inspect_memory', { memoryId: memory.id });
          assert.equal(inspected.memory.content, replacementBody);

          if (version === 2) {
            assert.equal(countCardVectors(), 0);
            const exactStoredCardProjectionInputs = checkedCardProjections(database);
            expectations = v2Expectations(exactStoredCardProjectionInputs);
            await observer.during('card-vector sweep', async () => {
              const deadline = performance.now() + 5_000;
              while (countCardVectors() !== 3) {
                assert.ok(performance.now() < deadline, 'waiting for the Card vector sweep timed out');
                await delay(20);
              }
            });
            for (const types of searchTypes) {
              const search = { query, types, intent: 'current', deadlineMs: 5_000 };
              const label = types.join('+') + ' after indexing';
              await call('read_memory_context ' + label, 'read_memory_context', search);
              await call('find_memory_candidates ' + label, 'find_memory_candidates', search);
            }
          }
        }, { key, preload: observer.preload, linkedCardMode });
      } finally {
        stopDaemon();
      }

      const cardVectorRowsAfter = countCardVectors();
      t.diagnostic(JSON.stringify({ storedCards, contextCards, findCards, cardVectorRowsBefore, cardVectorRowsAfter }));
      verifyRequests(observer, expectations, t);
      if (version === 2) {
        assert.equal(cardVectorRowsAfter, 3, 'the sweep indexes exactly three fixture Cards');
      } else {
        assert.equal(cardVectorRowsAfter, 0, 'the exercised tools must leave the Card vector table empty');
      }
    });
  });
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { golden, withStdio } from '../../../packaging/test/fixtures/local-host-wire-replay.mjs';
import { providerFixture, readJSON } from './local-cutover-fix-support.mjs';

const supported = ['linux', 'darwin'].includes(process.platform);
// Each scenario installs and upgrades its own keyed fixture, so each has its own budget.
// On a slow runner the later scenarios no longer inherit what the earlier ones used.
const scenarioTimeoutMs = 120_000;
const scenarioCount = 10;
// The whole test adds one more scenario budget for the shared installers.
const testTimeoutMs = (scenarioCount + 1) * scenarioTimeoutMs;
const { buildInstalledDocumentCards, confirmInstalledUpgrade, documentTopics, legacyKeyedFixture, scalar,
  setupInstalledConsent, withUpgradeInstallers } = supported ? await loadKeyedFixture() : {};
const contextTools = ['find_memory_candidates', 'read_memory_context'];
const query = (text, types = ['memory']) => ({ query: text, types, intent: 'current' });
const save = content => ({ content: 'Synthetic ' + content + ' workshop note.' });
// Replace a file the server reads the way setup writes it: a private temporary
// file renamed over it, so a concurrent read never sees a half-written file.
const replaceFile = (target, bytes) => {
  const temporary = target + '.tmp-test-' + process.pid;
  writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, target);
};

async function loadKeyedFixture() {
  // The qualification creates its scratch at import. macOS's /var alias
  // would otherwise fail the installed fixture's real-path guard.
  const originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = realpathSync(tmpdir());
  try { return await import('../../../tools/testing/local-cutover-keyed-fixture.mjs'); }
  finally {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
  }
}

function observe(f, consent, database) {
  const trace = join(f.parent, 'provider-trace.jsonl');
  const preload = join(f.parent, 'fetch-observer.mjs');
  const changedIdentity = join(f.parent, 'changed-inode');
  const beforePost = join(f.parent, 'withdraw-before-post');
  writeFileSync(trace, '', { mode: 0o600 });
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, unlinkSync, watch } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const parent = ${JSON.stringify(f.parent)};
const hook = process.argv[2] === 'hook';
if (hook) assert.equal(process.env.OPENAI_API_KEY, ${JSON.stringify(providerFixture)});
else process.env.OPENAI_API_KEY = ${JSON.stringify(providerFixture)};
export const log = event => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ hook, pid: process.pid, ...event }) + '\\n');
log({ kind: 'load' });
globalThis.fetch = async (url, init) => {
  const { input, model, dimensions } = JSON.parse(init.body);
  log({ kind: 'send', url, input });
  if (hook) throw new Error('capture must never dispatch');
  return Response.json({ object: 'list', model,
    data: input.map((_, index) => ({ index, embedding: [1, ...Array(dimensions - 1).fill(0)] })) });
};

function onPermit(name, work) {
  const permit = join(parent, name + '-permit.' + process.pid);
  let waiting = true;
  const accept = () => {
    if (!waiting || !existsSync(permit)) return;
    stop();
    unlinkSync(permit);
    work();
  };
  const watcher = watch(parent, { persistent: false }, accept);
  // fs.watch can drop a directory change notice on slow runners (macOS); poll as a fallback.
  const poll = setInterval(accept, 250);
  poll.unref();
  const stop = () => {
    waiting = false;
    clearInterval(poll);
    watcher.close();
  };
  queueMicrotask(accept);
  return stop;
}

export function barrier(name) {
  const marker = join(parent, name + '-hold');
  if (!existsSync(marker)) return;
  unlinkSync(marker);
  return new Promise(resolve => {
    onPermit(name, resolve);
    log({ kind: name + '-blocked' });
  });
}

let timerSequence = 0;
export function observeTimer(kind, work) {
  const timer = ++timerSequence;
  let started = false;
  const stop = onPermit(kind, () => {
    started = true;
    log({ kind: kind + '-started', timer });
    Promise.resolve(work()).then(() => log({ kind: kind + '-finished', timer }));
  });
  log({ kind: kind + '-armed', timer });
  return () => {
    if (started) return;
    stop();
    log({ kind: kind + '-cancelled', timer });
  };
}

if (!hook) {
  const lstat = fs.lstat;
  fs.lstat = async (path, options) => {
    const result = await lstat(path, options);
    if (path === ${JSON.stringify(database)} && options?.bigint && existsSync(${JSON.stringify(changedIdentity)})) {
      result.ino += 1n;
      log({ kind: 'changed-inode' });
    }
    return result;
  };
  syncBuiltinESMExports();
  const observers = 'import { log, barrier, observeTimer } from ' + JSON.stringify(import.meta.url) + ';\\n';
  const replace = (source, anchor, replacement) => {
    assert.ok(source.includes(anchor), 'missing installed observer anchor: ' + anchor);
    return source.replace(anchor, replacement);
  };
  registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/packaging/core-local/local-provider.mjs')) {
      const post = 'async function post(path, body, maximum, options = {}, beforePost, charge, attempt) {';
      const dispatch = 'const response = await request(localProviderProfile.endpoint + path, init);';
      const source = replace(result.source.toString(), post, post + \`
        if (existsSync(${JSON.stringify(beforePost)})) {
          unlinkSync(${JSON.stringify(beforePost)});
          unlinkSync(${JSON.stringify(consent)});
          log({ kind: 'withdraw-before-post' });
        }
      \`);
      return { ...result, source: observers + "import { existsSync, unlinkSync } from 'node:fs';\\n" +
        replace(source, dispatch, "const hold = barrier('dispatch'); if (hold) await hold;\\n" + dispatch) };
    }
    if (url.endsWith('/packaging/core-local/adapter-slot.mjs')) {
      const anchor = 'export async function openStorage(';
      return { ...result, source: observers + replace(result.source.toString(), anchor, 'async function openObservedStorage(') + \`
        export async function openStorage(database, authority, options) {
          const keyed = options?.provider !== undefined;
          const runtime = await openObservedStorage(database, authority, options);
          log({ kind: 'runtime-opened', keyed });
          const close = runtime.close;
          runtime.close = async () => {
            const hold = keyed && barrier('retire');
            if (hold) await hold;
            await close();
            log({ kind: 'runtime-closed', keyed });
          };
          return runtime;
        }
      \` };
    }
    if (url.endsWith('/packaging/core-local/daemon-authority.mjs')) {
      const anchor = 'export async function assertActiveAuthority(';
      return { ...result, source: observers + replace(result.source.toString(), anchor, 'async function checkAuthority(') + \`
        export async function assertActiveAuthority(...args) {
          const stack = new Error().stack;
          const checkpoint = stack.includes('checkpointForget (');
          const lexical = stack.includes('at authorized (');
          const hold = lexical && barrier('lexical');
          if (hold) await hold;
          try {
            const current = await checkAuthority(...args);
            const sweep = stack.includes('authorizeV2') && stack.includes('card-vector-sweep.mjs');
            if (checkpoint || lexical || sweep) {
              log({ kind: checkpoint ? 'checkpoint-authority' : lexical ? 'lexical-authority' : 'sweep-authority',
                version: current.modelConsentVersion });
            }
            return current;
          } catch (error) {
            log({ kind: 'authority-refusal', code: error.code, name: error.name, message: String(error.message).slice(0, 120) });
            throw error;
          }
        }
      \` };
    }
    if (!url.endsWith('/packaging/core-local/daemon-entry.mjs')) return result;
    const anchor = 'const timer = setTimeout(work, ms);';
    const checkpoint = 'async checkpointForget() {';
    const source = replace(result.source.toString(), checkpoint, checkpoint + \`
      const hold = barrier('checkpoint');
      if (hold) await hold;
    \`);
    return { ...result, source: observers + replace(source, anchor, \`
      const stack = new Error().stack;
      if (stack.includes(' at arm (')) return observeTimer('sweep', work);
      if (stack.includes(' at armWarm (')) return observeTimer('warmup', work);
      \` + anchor) };
  } });
}
`, { mode: 0o600 });
  const events = (kind, pid) => readFileSync(trace, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line))
    .filter(event => (kind === undefined || event.kind === kind) && (pid === undefined || event.pid === pid));
  async function waitFor(kind, pid, sequence = 1) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const check = () => {
      const event = events(kind, pid)[sequence - 1];
      if (event) resolve(event);
    };
    const watcher = watch(trace, check);
    watcher.on('error', reject);
    // fs.watch can drop or delay a change notice on slow runners (macOS); poll as a fallback.
    const poll = setInterval(check, 250);
    // The deadline follows the scenario's timeout, leaving room to report which event is missing.
    const deadline = setTimeout(() => reject(new Error(
      `No ${kind} event ${sequence} from PID ${pid ?? 'any'}: ${JSON.stringify(events(undefined, pid))}`)), scenarioTimeoutMs / 2);
    try {
      check();
      return await promise;
    } finally {
      clearInterval(poll);
      clearTimeout(deadline);
      watcher.close();
    }
  }
  return {
    preload, events, waitFor, sends: () => events('send'), changedIdentity, beforePost,
    hold: name => writeFileSync(join(f.parent, name + '-hold'), '', { mode: 0o600 }),
    permit: (name, pid) => writeFileSync(join(f.parent, name + '-permit.' + pid), '', { mode: 0o600 }),
  };
}

async function installed(installers, name) {
  const fixture = process.platform === 'darwin' ? {
    ...installers,
    testClients(label) {
      const f = installers.testClients(label);
      // The legacy macOS capture qualification runs with Claude Code.
      unlinkSync(join(f.environment.PATH, 'codex'));
      return f;
    },
  } : installers;
  const { f, source, legacy } = await legacyKeyedFixture(fixture, name, { seed: false });
  await setupInstalledConsent(installers, f, providerFixture, 2);
  const { entry, database } = confirmInstalledUpgrade(installers, f, source, legacy);
  const { migration } = readJSON(join(f.root, 'installation.json'));
  const maintenance = join(f.root, '.cutover-' + migration.cutover.id);
  const consent = join(maintenance, 'provider-consent.json');
  const observer = observe(f, consent, database);
  const { args } = readJSON(join(f.home, '.claude.json')).mcpServers['cairn-local'];
  const start = work => withStdio('--import', [observer.preload, ...args], f.parent, async (request, notify) => {
    assert.ok((await request('initialize', golden.exchanges.initialize.params)).result);
    notify('notifications/initialized');
    return work((name, args) => request('tools/call', { name, arguments: args }));
  });
  const capture = () => {
    const environment = f.environment;
    f.environment = { ...environment, OPENAI_API_KEY: providerFixture, NODE_OPTIONS: '--import=' + observer.preload };
    try { buildInstalledDocumentCards(f, entry); }
    finally { f.environment = environment; }
    assert.equal(new Set(observer.events('load').filter(event => event.hook).map(event => event.pid)).size,
      documentTopics.length * 2, 'every SessionStart and Stop loaded the fetch observer');
    assert.deepEqual(observer.sends().filter(event => event.hook), [], 'installed capture dispatched');
    assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_cards'), documentTopics.length);
  };
  const withdraw = () => f.run(installers.candidate, ['setup', '--local', '--withdraw-card-embeddings'], 0, { timeoutMs: 5_000 });
  return { consent, database, observer, start, capture, withdraw, receipt: join(maintenance, 'activation.json') };
}

function ok(response, name) {
  assert.equal(response.error, undefined, name + ': ' + response.error?.message);
  const value = JSON.parse(response.result.content[0].text);
  assert.equal(value.ok, true, name + ': ' + JSON.stringify(value.error));
  return value.value;
}

async function rememberAndFind(call, word) {
  ok(await call('remember_memory', save(word)), 'remember_memory');
  await findSavedAndCard(call, word);
}

async function findSavedAndCard(call, word) {
  for (const name of contextTools) {
    const value = ok(await call(name, query(word)), name);
    assert.equal(value.items.length, 1, name + ' found the saved memory');
  }
  const cards = ok(await call('find_memory_candidates', query(documentTopics[0], ['card'])), 'card search');
  assert.equal(cards.items.length, 1, 'card search found the captured card');
}

async function sweepTick(observer, pid, sequence = 1) {
  const { timer } = await observer.waitFor('sweep-armed', pid, sequence);
  observer.permit('sweep', pid);
  assert.equal((await observer.waitFor('sweep-finished', pid, sequence)).timer, timer);
}

async function assertRuntimeSwap(observer, pid) {
  const cancelled = await observer.waitFor('sweep-cancelled', pid);
  await observer.waitFor('runtime-closed', pid);
  await observer.waitFor('runtime-opened', pid, 2);
  const events = observer.events(undefined, pid);
  assert.deepEqual(events.filter(event => event.kind.startsWith('runtime-'))
    .map(({ kind, keyed }) => [kind, keyed]), [
    ['runtime-opened', true], ['runtime-closed', true], ['runtime-opened', false],
  ]);
  const armed = observer.events('sweep-armed', pid).at(-1);
  assert.equal(cancelled.timer, armed.timer, 'close cancelled the last armed sweep');
  assert.ok(events.findIndex(event => event.kind === 'sweep-cancelled') <
    events.findIndex(event => event.kind === 'runtime-closed'), 'sweep cancellation preceded completed close');
}

test('withdrawal with a running keyed session and installed capture', { skip: !supported, timeout: testTimeoutMs }, async t => {
  let scenarios = 0;
  const scenario = (name, work) => {
    scenarios += 1;
    return t.test(name, { timeout: scenarioTimeoutMs }, work);
  };
  await withUpgradeInstallers(async installers => {
    await scenario('control: the open keyed session sends hook-built cards to the provider stub', async t => {
      const { observer, start, capture } = await installed(installers, 'sweep-control');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        capture();
        await sweepTick(observer, pid);
        const sends = observer.sends().filter(event => !event.hook);
        assert.ok(sends.some(({ input }) => documentTopics.every(topic => input.some(text => text.includes(topic)))),
          'the foreground fixture drove an actual keyed background card send');
        t.diagnostic('installed hook processes: 6, sweep POSTs: ' + sends.length);
      });
    });

    await scenario('6: withdrawing covers capture, sweep, memory save and both searches in the existing session', async t => {
      const { consent, database, observer, start, capture } = await installed(installers, 'withdraw-consent');
      const v2 = readFileSync(consent, 'utf8');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        unlinkSync(consent);
        capture();
        await sweepTick(observer, pid);
        t.diagnostic('installed hook processes: 6, scheduled sweep finished after withdrawal');
        assert.deepEqual(observer.sends(), [], 'hooks and keyed sweep refused all sends');
        await rememberAndFind(call, 'basalt');
        await assertRuntimeSwap(observer, pid);
        assert.deepEqual(observer.sends(), []);
        for (const version of [1, 2]) {
          const text = version === 2 ? v2 : v2.replace('"version":2', '"version":1').replace('baseline-v2', 'baseline-v1');
          writeFileSync(consent, text, { mode: 0o600 });
          await rememberAndFind(call, version === 1 ? 'cobalt' : 'feldspar');
          assert.deepEqual(observer.sends(), [], 'restored v' + version + ' requires a restart');
        }
        assert.equal(scalar(database, "SELECT count(*) FROM cairn_memories WHERE body ->> '$.embedding.vector' IS NOT NULL"), 0);
        assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors'), 0);
      });
      unlinkSync(consent);
      await start(call => rememberAndFind(call, 'granite'));
      assert.deepEqual(observer.sends(), []);
      writeFileSync(consent, v2, { mode: 0o600 });
      await start(async call => ok(await call('remember_memory', save('limestone')), 'keyed again after restart'));
      assert.equal(observer.sends().length, 1, 'restored v2 takes effect after restart');
    });

    await scenario('unparseable consent and changed inode still refuse, and a v2 to v1 downgrade stays keyed for saves', async () => {
      const { consent, observer, start, capture } = await installed(installers, 'authority-changes');
      const v2 = readFileSync(consent, 'utf8');
      const v1 = v2.replace('"version":2', '"version":1').replace('baseline-v2', 'baseline-v1');
      await start(async call => {
        ok(await call('remember_memory', save('olivine')), 'keyed control save');
        const { pid } = await observer.waitFor('sweep-armed');
        capture();
        const beforeSweep = observer.sends();
        writeFileSync(consent, v1);
        await sweepTick(observer, pid);
        assert.deepEqual(observer.sends(), beforeSweep, 'v1 refuses a sweep with a backlog of new cards');
        writeFileSync(consent, v2);
        await sweepTick(observer, pid, 2);
        assert.equal(observer.sends().length, beforeSweep.length + 1, 'v2 still authorizes the pending sweep');
        const beforeQueries = observer.sends().length;
        for (const name of contextTools) {
          ok(await call(name, query('olivine')), name);
          ok(await call(name, query(documentTopics[0], ['card'])), name);
        }
        assert.ok(observer.sends().length > beforeQueries, 'v2 queries had provider input to withdraw');
        const beforeDowngrade = observer.sends();
        writeFileSync(consent, v1);
        for (const name of contextTools) {
          ok(await call(name, query('olivine')), name);
          ok(await call(name, query(documentTopics[0], ['card'])), name);
        }
        assert.deepEqual(observer.sends(), beforeDowngrade);
        ok(await call('remember_memory', save('pyrite')), 'v1 still authorizes memory saves');
        assert.equal(observer.sends().length, beforeDowngrade.length + 1);

        writeFileSync(consent, '{');
        const refusal = { code: -32603, message: 'Internal error' };
        assert.deepEqual((await call('find_memory_candidates', query('pyrite'))).error, refusal);
        assert.equal(observer.events('authority-refusal').at(-1)?.code, 'daemon_active_store');
        writeFileSync(consent, v2);
        writeFileSync(observer.changedIdentity, '', { mode: 0o600 });
        try {
          assert.deepEqual((await call('find_memory_candidates', query('pyrite'))).error, refusal);
          assert.ok(observer.events('changed-inode').length > 0, 'store inode check ran');
          assert.equal(observer.events('authority-refusal').at(-1)?.code, 'daemon_active_store');
        } finally { unlinkSync(observer.changedIdentity); }
        ok(await call('find_memory_candidates', query('pyrite')), 'authority works after clearing fixture faults');
      });
    });

    await scenario('a save admitted before withdrawal fails before POST, then the store reopens keyless', async () => {
      const { consent, database, observer, start, capture } = await installed(installers, 'in-flight-withdrawal');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        capture();
        writeFileSync(observer.beforePost, '', { mode: 0o600 });
        const result = await call('remember_memory', save('quartz'));
        assert.equal(observer.events('withdraw-before-post').length, 1, 'the admitted save reached the POST boundary');
        assert.equal(existsSync(consent), false);
        assert.equal(result.error, undefined);
        assert.equal(JSON.parse(result.result.content[0].text).error.code, 'embedding_failed');
        assert.deepEqual(observer.sends(), []);
        assert.equal(scalar(database, 'SELECT count(*) FROM cairn_memories'), 0, 'the refused save wrote nothing');
        await rememberAndFind(call, 'granite');
        await assertRuntimeSwap(observer, pid);
        assert.deepEqual(observer.events('sweep-started'), []);
        assert.deepEqual(observer.sends(), []);
      });
    });

    await scenario('the CLI can finish after the final consent read of a save already in flight', async t => {
      const { consent, database, observer, start, capture, withdraw } = await installed(installers, 'dispatch-race');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        observer.hold('dispatch');
        const saving = call('remember_memory', save('quartz'));
        let result;
        try {
          await observer.waitFor('dispatch-blocked', pid);
          assert.deepEqual(observer.sends(), [], 'the save has passed consent but has not dispatched');
          assert.match(withdraw(), /Card-embedding consent deleted/u);
          assert.equal(existsSync(consent), false);
          assert.deepEqual(observer.sends(), [], 'the CLI finished before dispatch was released');
        } finally {
          observer.permit('dispatch', pid);
          result = await saving;
        }
        const inFlight = observer.sends();
        assert.ok(inFlight.length <= 1, 'an admitted save dispatches at most once');
        t.diagnostic('POSTs from the save admitted before CLI completion: ' + inFlight.length);
        assert.equal(scalar(database, 'SELECT count(*) FROM cairn_memories'), 0);
        assert.equal(result.error, undefined);
        assert.equal(JSON.parse(result.result.content[0].text).error.code, 'embedding_failed');
        capture();
        await rememberAndFind(call, 'jasper');
        assert.deepEqual(observer.sends(), inFlight, 'calls started after the CLI finished dispatched nothing');
        assert.equal(scalar(database, "SELECT count(*) FROM cairn_memories WHERE body ->> '$.embedding.vector' IS NOT NULL"), 0);
        assert.equal(scalar(database, 'SELECT count(*) FROM cairn_document_card_vectors'), 0);
      });
    });

    await scenario('restoring consent cannot authorize a sweep held on the retiring keyed runtime', async () => {
      const { consent, observer, start, capture } = await installed(installers, 'restore-before-close');
      const v2 = readFileSync(consent);
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        unlinkSync(consent);
        capture();
        observer.hold('retire');
        const saving = call('remember_memory', save('gabbro'));
        let result;
        try {
          await observer.waitFor('retire-blocked', pid);
          writeFileSync(consent, v2, { mode: 0o600 });
          await sweepTick(observer, pid);
          assert.equal((await observer.waitFor('sweep-authority', pid)).version, 2);
          assert.deepEqual(observer.sends(), [], 'the retained sweep read restored v2 but dispatched nothing');
        } finally {
          observer.permit('retire', pid);
          result = await saving;
        }
        ok(result, 'save after retiring the old runtime');
        await assertRuntimeSwap(observer, pid);
        assert.deepEqual(observer.sends(), []);
      });
    });

    await scenario('a withdrawn session still refuses a mismatched activation receipt', async () => {
      const { consent, observer, start, receipt } = await installed(installers, 'withdrawn-receipt');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        unlinkSync(consent);
        ok(await call('remember_memory', save('basalt')), 'save after withdrawal');
        const original = readFileSync(receipt);
        replaceFile(receipt, JSON.stringify({ ...JSON.parse(original), target: '0:0' }));
        try {
          assert.deepEqual((await call('find_memory_candidates', query('basalt'))).error,
            { code: -32603, message: 'Internal error' });
          assert.equal((await observer.waitFor('authority-refusal', pid)).code, 'daemon_active_store',
            'refusals from the server: ' + JSON.stringify(observer.events('authority-refusal', pid)));
        } finally {
          replaceFile(receipt, original);
        }
        ok(await call('find_memory_candidates', query('basalt')), 'authority works after restoring the receipt');
        assert.deepEqual(observer.sends(), []);
      });
    });

    await scenario('a foreground save retires a runtime with lexical warmup waiting on authority', async () => {
      const { consent, observer, start } = await installed(installers, 'withdrawing-during-warmup');
      await start(async call => {
        ok(await call('find_memory_candidates', query('priming')), 'open keyed runtime');
        const { pid } = await observer.waitFor('sweep-armed');
        await observer.waitFor('warmup-armed', pid);
        observer.hold('lexical');
        observer.permit('warmup', pid);
        try {
          await observer.waitFor('lexical-blocked', pid);
          unlinkSync(consent);
          ok(await call('remember_memory', save('andesite')), 'save while the lexical authority read is blocked');
          await observer.waitFor('warmup-finished', pid);
          await assertRuntimeSwap(observer, pid);
        } finally {
          observer.permit('lexical', pid);
        }
        assert.equal((await observer.waitFor('lexical-authority', pid)).version, 0);
        assert.deepEqual(observer.sends(), []);
      });
    });

    await scenario('forget checkpoints when the consent disappears during the call', async () => {
      const { consent, observer, start } = await installed(installers, 'withdrawing-during-forget');
      await start(async call => {
        const { memory } = ok(await call('remember_memory', save('basalt')), 'keyed save');
        const { pid } = await observer.waitFor('sweep-armed');
        const sends = observer.sends();
        observer.hold('checkpoint');
        const forgetting = call('forget_memory', { memoryId: memory.id, expectedRevision: memory.revision });
        let result;
        try {
          await observer.waitFor('checkpoint-blocked', pid);
          unlinkSync(consent);
        } finally {
          observer.permit('checkpoint', pid);
          result = await forgetting;
        }
        assert.equal(ok(result, 'forget during withdrawal').forgotten, true);
        assert.equal((await observer.waitFor('checkpoint-authority', pid)).version, 0);
        assert.deepEqual(observer.events('runtime-closed', pid), [], 'checkpoint did not swap its own runtime');
        const { items } = ok(await call('find_memory_candidates', query('basalt')), 'query after checkpoint');
        assert.deepEqual(items, []);
        await assertRuntimeSwap(observer, pid);
        assert.deepEqual(observer.sends(), sends);
      });
    });

    await scenario('two live keyed sessions on the same store stop dispatching independently', async () => {
      const { consent, observer, start, capture } = await installed(installers, 'two-keyed-sessions');
      await start(first => start(async second => {
        ok(await first('find_memory_candidates', query('first')), 'open first keyed runtime');
        ok(await second('find_memory_candidates', query('second')), 'open second keyed runtime');
        const pids = [...new Set(observer.events('runtime-opened').map(event => event.pid))];
        assert.equal(pids.length, 2, 'keyed stdio sessions use separate serving processes');
        await Promise.all(pids.map(pid => observer.waitFor('sweep-armed', pid)));
        unlinkSync(consent);
        capture();
        // The sweeps share a private lock. Let each pass see the same backlog.
        for (const pid of pids) await sweepTick(observer, pid);
        ok(await first('remember_memory', save('feldspar')), 'first remember_memory');
        ok(await second('remember_memory', save('olivine')), 'second remember_memory');
        // Commit both writes before assembling either context snapshot.
        await findSavedAndCard(first, 'feldspar');
        await findSavedAndCard(second, 'olivine');
        for (const pid of pids) await assertRuntimeSwap(observer, pid);
        assert.deepEqual(observer.sends(), []);
      }));
    });
  });
  assert.equal(scenarios, scenarioCount, 'the test budget counts every scenario');
});

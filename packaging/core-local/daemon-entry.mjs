import { createConnection } from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { runForwarder } from '../../adapters/mcp/local-forwarder.mjs';
import { assertStore, assertStoreLocation, canonical, createIdentity, selectedEnvironment } from '../../adapters/mcp/local-daemon-identity.mjs';
import { checkedEntry, endpointPaths, identityKey, readPrivate, refuse, retryMetadata, runtimeDirectory } from '../../adapters/mcp/local-daemon-state.mjs';
import { daemonStoreKey, localProcessIdentity, startAwareAlive, takeOver } from '../../adapters/mcp/local-daemon-liveness.mjs';
import { authenticateClient, frameGuard, queuedBytes, requestLedger } from '../../adapters/mcp/local-daemon-wire.mjs';
import { withFileLock } from '../../integrations/client/file-lock.mjs';
import { checkedPath, privateRead, privateWrite } from '../../integrations/client/private-state.mjs';
import { CoreError } from '../../packages/core/src/errors.mjs';
import { assertActiveAuthority, managedGeneration } from './daemon-authority.mjs';
import { serveStdio } from './host.mjs';
import { documentCardsReady, localModelKey } from './provider-config.mjs';
import { listenProviderStatus, providerCallStatus } from './provider-status.mjs';
import { truncateWal } from './wal-checkpoint.mjs';

function start(args, environment) {
  const worker = fileURLToPath(new URL('./daemon-worker.mjs', import.meta.url));
  const child = spawn(process.execPath, [...process.execArgv, worker, ...args],
    { detached: true, env: environment, stdio: 'ignore' });
  const state = { exited: false };
  child.once('exit', () => { state.exited = true; });
  child.once('error', () => { state.exited = true; });
  child.unref();
  return state;
}

async function connect(args, options, generation, environment) {
  const deadline = performance.now() + 10000;
  const store = await assertActiveAuthority(generation, options);
  const directory = await runtimeDirectory();
  await assertStoreLocation(store.path, directory);
  const identity = await createIdentity(args, {
    key: await identityKey(directory, { deadline }), build: generation.build, root: generation.packageRoot, environment,
    allowLinkedCards: true, allowContextReadOrder: true, allowContextReadDocumentCards: true,
  });
  if (!identity.eligible || canonical(identity.record.store) !== canonical(store)) throw refuse('daemon_active_store');
  const { record, digest } = identity, paths = endpointPaths(directory, digest);
  let child, attempts = 0;
  while (performance.now() < deadline) {
    await assertActiveAuthority(generation, options);
    await assertStore(record);
    const descriptor = await retryMetadata(async () => {
      const text = await readPrivate(directory, paths.ready, { fileClass: 'descriptor', missing: true, openMissing: false });
      return text ? JSON.parse(text) : undefined;
    }, deadline);
    if (descriptor) {
      if (canonical(descriptor.identity) !== canonical(record)) throw refuse('daemon_identity');
      if (await takeOver(directory, paths, descriptor, { deadline })) continue;
      const info = await checkedEntry(directory, paths.socket, { socket: true, missing: true });
      if (info && String(info.dev) === descriptor.socket?.dev && String(info.ino) === descriptor.socket?.ino) {
        const socket = createConnection({ path: paths.socket });
        socket.on('error', () => {});
        try {
          await once(socket, 'connect', { signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))) });
          const ready = await authenticateClient(socket, descriptor, record, deadline);
          return { socket, descriptor, ready };
        } catch (error) {
          socket.destroy();
          if (!['ENOENT', 'EAGAIN', 'ECONNREFUSED', 'daemon_transport', 'daemon_connect_timeout'].includes(error.code)) throw error;
        }
      }
    }
    if ((!child || child.exited) && attempts < 3) {
      await assertActiveAuthority(generation, options);
      child = start(args, environment);
      attempts++;
    }
    await delay(randomInt(25, 101));
  }
  throw refuse('daemon_connect_timeout');
}

async function forwardStdio(args, connect) {
  const stdin = process.stdin, stdout = process.stdout;
  const input = new PassThrough(), ledger = requestLedger();
  // The frame guard may hold an incomplete line when the connection is refused.
  // Keep the raw chunks until attach, with the existing pipe's backpressure.
  const buffered = [];
  const capture = bytes => buffered.push(bytes);
  const onConnected = () => {
    stdin.off('data', capture);
    buffered.length = 0;
  };
  let ended = false;
  // Piped callers may close stdin immediately after sending a request. Let
  // the daemon finish every accepted response before closing the transport.
  const finish = () => { if (ended && !ledger.pending.size) input.end(); };
  const incoming = frameGuard({ onFrame: message => ledger.request(message), queued: () => queuedBytes(input) });
  const output = frameGuard({ onFrame(message) { ledger.response(message); finish(); } });
  const abort = error => input.destroy(error);
  stdin.on('error', abort);
  stdout.on('error', abort);
  incoming.on('error', abort);
  incoming.once('end', () => { ended = true; finish(); });
  output.pipe(stdout, { end: false });
  const result = runForwarder(args, { input, output, connect, onConnected });
  stdin.on('data', capture);
  stdin.pipe(incoming).pipe(input, { end: false });
  try {
    const outcome = await result;
    return { code: outcome?.refused ?? outcome, buffered: outcome?.refused ? buffered : undefined };
  } finally {
    // Remove the capture listener before unpiping: unpipe resumes a paused
    // stream that still has a data listener, which would drop unread bytes.
    stdin.off('data', capture);
    stdin.unpipe(incoming);
    stdin.pause();
    stdin.off('error', abort);
    stdout.off('error', abort);
    incoming.destroy();
    input.destroy();
    if (!output.writableEnded) output.end();
  }
}

function sweepCallbacks(store, scope, { model, dimensions }) {
  const name = join(store.maintenance, 'card-vectors-' + store.dev + '-' + store.ino);
  const binding = JSON.stringify([scope.owner, scope.namespace, model, dimensions]);
  return {
    now: () => performance.now(), wallTime: () => Date.now(), jitter: () => Math.random(),
    schedule(work, ms) {
      const timer = setTimeout(work, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    async withState({ deadline, signal }, work) {
      const lock = name + '.lock', file = name + '.json';
      const owner = process.platform === 'linux' ? localProcessIdentity() : undefined;
      await checkedPath(store.maintenance, { directory: true });
      return withFileLock(lock, async () => {
        const raw = await privateRead(file, { missing: true });
        let stored;
        if (raw !== undefined) {
          try { stored = JSON.parse(raw); }
          catch { /* Unparseable private sweep state is reset under this lock. */ }
        }
        const reset = { after: null, failures: 0, nextAt: 0 };
        const save = next => privateWrite(file, JSON.stringify({ binding, ...next }) + '\n');
        const valid = stored?.binding === binding &&
          Number.isSafeInteger(stored.failures) && stored.failures >= 0 && stored.failures <= 7 &&
          Number.isSafeInteger(stored.nextAt) && stored.nextAt >= 0 &&
          (stored.after === null || (stored.after?.namespace === scope.namespace &&
            typeof stored.after.id === 'string' && stored.after.id && !stored.after.id.includes('\0')));
        if (!valid && raw !== undefined) await save(reset);
        await work(valid ? stored : reset, save);
      }, { deadlineMs: deadline, timeoutMs: 25, pollMs: 5, signal,
        ...(owner && { context: owner, isAlive: (_pid, lockOwner) => startAwareAlive(lockOwner, owner),
          validateOwner: lockOwner => { startAwareAlive(lockOwner, owner); } }),
        validatePath: path => checkedPath(path, { missing: true }),
        read: path => privateRead(path, { missing: true }),
      });
    },
  };
}

async function serveDirect(options, readKey, v2 = false, fallback) {
  const stdin = process.stdin;
  // Listen for stdin errors from the forwarder's cleanup onward, with no gap.
  const replay = fallback && new PassThrough();
  const inputError = error => replay.destroy(error);
  if (replay) stdin.on('error', inputError);
  const generation = managedGeneration();
  let store;
  try { store = await assertActiveAuthority(generation, options, { modelConsent: v2 }); }
  catch (error) { if (replay) stdin.off('error', inputError); throw error; }
  let withdrawn = false;
  const authorize = async () => {
    const current = await assertActiveAuthority(generation, options, { modelConsent: !!readKey });
    if (current.dev !== store.dev || current.ino !== store.ino) throw refuse('daemon_active_store');
    if (readKey && current.modelConsentVersion === 0 && !withdrawn) {
      withdrawn = true;
      delete options.provider;
    }
    return current;
  };
  if (readKey) options.provider = {
    readKey: () => withdrawn ? undefined : readKey(),
    owner: options.owner,
    async authorize() {
      await authorize();
      if (withdrawn) throw new CoreError('embedding_failed');
    },
    request: fetch,
  };
  const status = readKey && providerCallStatus('in_process');
  if (readKey && v2 && store.modelConsentVersion === 2) {
    if (status && process.platform === 'linux') {
      const source = new AsyncLocalStorage();
      options.provider.withEmbeddingSource = (name, work) => source.run(name, work);
      options.provider.recordEmbeddingCall = outcome => status.record(source.getStore(), outcome);
    }
    const scope = { owner: options.owner,
      namespace: options.project === undefined ? 'personal\0' : 'project\0' + options.project };
    options.provider.authorizeV2 = async () => {
      try {
        const current = await authorize();
        if (!withdrawn && current.maintenance === store.maintenance && current.modelConsentVersion === 2 && readKey()) return;
      } catch { /* Uncertain local authority cannot authorize a POST. */ }
      throw refuse('card_vector_dispatch_refused');
    };
    options.provider.sweep = { scope, callbacks: target => sweepCallbacks(store, scope, target) };
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const shared = {
    authorize,
    get withdrawn() { return withdrawn; },
    async checkpointForget() {
      // Another stdio session can hold SQLite open. Checkpoint the forgotten
      // bytes before replying while preserving the per-session search state.
      await authorize();
      await truncateWal(store.path, { wait: true });
    },
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let closeStatus;
  try {
    if (status) {
      // Diagnostics may be unavailable when the private daemon directory is unusable.
      closeStatus = await runtimeDirectory().then(directory =>
        listenProviderStatus(directory, daemonStoreKey(store), status.snapshot)).catch(() => {});
    }
    if (replay) {
      process.stderr.write('cairn_daemon_fallback:' + fallback.code + '\n');
      for (const bytes of fallback.buffered) replay.write(bytes);
      fallback.buffered.length = 0;
      stdin.pipe(replay);
    }
    await serveStdio(replay ?? stdin, process.stdout, options,
      { shared, closed: () => controller.signal.aborted, signal: controller.signal });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (replay) {
      stdin.unpipe(replay);
      stdin.off('error', inputError);
      replay.destroy();
    }
    if (controller.signal.aborted) stdin.destroy();
    try { await closeStatus?.(); }
    finally { await (await shared.runtime?.catch(() => {}))?.close(); }
  }
}

export async function readManagedModelConsent(options) {
  try {
    const { modelConsentVersion } = await assertActiveAuthority(managedGeneration(), options, { modelConsent: true });
    return modelConsentVersion > 0;
  } catch {
    return false;
  }
}

// The shared daemon never inherits injected Node or loader settings. A client
// whose own environment or flags carry them is served in-process instead, as
// 0.6.12 did, with the same engine and store. Checked before stdin is read, so
// the in-process server receives every request.
const DAEMON_EXEC_ARGV = ['--no-warnings', '--experimental-sqlite'];
function daemonSkipped() {
  try { selectedEnvironment(undefined, { providerKeys: false }); }
  catch (error) {
    if (error.code === 'daemon_node_injection') return error.code;
    throw error;
  }
  return !Array.isArray(process.execArgv) || process.execArgv.some(arg => !DAEMON_EXEC_ARGV.includes(arg)) ? 'daemon_node_injection' : null;
}

export async function serveManaged(args, options) {
  try {
    const skipped = daemonSkipped();
    const environment = skipped ? undefined : selectedEnvironment(undefined, { providerKeys: false });
    const generation = managedGeneration();
    const { modelConsentVersion } = await assertActiveAuthority(generation, options, { modelConsent: true });
    if (modelConsentVersion && !documentCardsReady) throw refuse('daemon_configuration');
    const readKey = () => localModelKey(process.env);
    const keyed = modelConsentVersion > 0 && !!readKey();
    if (process.platform === 'darwin' || keyed) return await serveDirect(options, keyed ? readKey : undefined, keyed && modelConsentVersion === 2);
    if (skipped) {
      process.stderr.write('cairn_daemon_fallback:' + skipped + '\n');
      return await serveDirect(options);
    }
    const result = await forwardStdio(args, () => connect(args, options, generation, environment));
    if (result.buffered && result.code !== 'daemon_active_store') {
      return await serveDirect(options, undefined, false, result);
    }
    if (result.code) throw refuse(result.code);
  } catch (error) {
    process.stderr.write((process.platform === 'darwin' ?
      'cairn_mcp_start_failed: check documented startup arguments and dependencies' :
      /^daemon_[a-z_]+$/u.test(error.code) ? error.code : 'daemon_active_store') + '\n');
    process.exitCode = 1;
  }
}

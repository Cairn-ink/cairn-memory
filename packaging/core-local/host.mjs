import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createContinuations } from './continuations.mjs';
import { initialize, linkedCardTools, tools as defaultTools } from './profile.mjs';
import { toolInputError } from './tool-input.mjs';
import { callTool, missingAuthority, textResult } from './wire-tools.mjs';

const linkedCardMode = options => options.contextReadLinkedCards ?? 'session';
const hostScope = ({ owner, project }) => ({
  owner, namespace: project === undefined ? 'personal\0' : 'project\0' + project,
});

export async function openLocalService(storageOptions, shared) {
  if (typeof storageOptions?.database !== 'string' || !storageOptions.database || storageOptions.database.includes('\0')) {
    throw new Error('invalid_core_local_storage_options');
  }
  const open = async () => {
    const { openStorage } = await import('./adapter-slot.mjs');
    const deadline = performance.now() + 1_000;
    const backoff = 25;
    for (;;) {
      if (shared?.stopped?.()) throw new Error('daemon_draining');
      try {
        return await openStorage(storageOptions.database, undefined, {
          provider: storageOptions.provider,
          contextReadLinkedCards: linkedCardMode(storageOptions),
          contextReadOrder: storageOptions.contextReadOrder,
          contextReadDocumentCards: storageOptions.contextReadDocumentCards,
          ...(storageOptions.owner !== undefined && { lexicalWarmup: {
            scope: hostScope(storageOptions), authorize: shared && (signal => shared.authorize(signal)),
            schedule: storageOptions.warmSchedule, cardWarmup: shared?.cardWarmup,
          } }),
        });
      }
      catch (error) {
        if (!shared || error?.code !== 'storage_busy' || performance.now() + backoff >= deadline) throw error;
        await delay(backoff);
        if (performance.now() >= deadline) throw error;
      }
    }
  };
  if (!shared) return open();
  const openShared = verify => {
    if (shared.runtime != null) return shared.runtime;
    const opening = open();
    const verified = verify ? opening.then(async runtime => {
      const release = runtime.sweep?.enter();
      try { await verify(); }
      catch (error) { await runtime.close(); throw error; }
      finally { release?.(); }
      return runtime;
    }) : opening;
    const pending = verified.catch(error => {
      if (shared.runtime === pending) shared.runtime = undefined;
      throw error;
    });
    shared.runtime = pending;
    return pending;
  };
  if (shared.afterForget) shared.reopenLocalService ??= openShared;
  return openShared();
}

const rpcError = (code, message) => ({ code, message });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const supportedProtocols = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const memoryWrites = new Set(['remember_memory', 'correct_memory', 'forget_memory']);
const contextReads = new Set(['find_memory_candidates', 'read_memory_context']);
// The core stops a read after one second. A slow computer needs longer to bring the linked cards along,
// and a search in another conversation may have to wait for such a read.
const READ_LIMIT_MS = 3000;

export async function serveStdio(input, output, options, { shared, closed = () => false, signal, onNewerStore } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false, signal });
  const handles = createContinuations();
  const scope = options && hostScope(options);
  const linkedCards = !!scope && ['on', 'session'].includes(linkedCardMode(options));
  const tools = linkedCards ? linkedCardTools : defaultTools;
  let runtime;
  let openedWithProvider = false;
  let retiringRuntime;
  const send = reply => { if (!closed()) output.write(JSON.stringify(reply) + '\n'); };
  try {
    for await (const line of lines) {
      if (closed()) break;
      let request;
      try { request = JSON.parse(line); }
      catch {
        send({ jsonrpc: '2.0', id: null, error: rpcError(-32700, 'Parse error') });
        continue;
      }
      if (request?.jsonrpc !== '2.0' || request.id === undefined) continue;
      let toolReply = false;
      let finishForeground;
      const reply = { jsonrpc: '2.0', id: request.id };
      switch (request.method) {
        case 'initialize': {
          const protocol = request.params?.protocolVersion;
          reply.result = { ...initialize, protocolVersion: supportedProtocols.has(protocol) ? protocol : initialize.protocolVersion };
          break;
        }
        case 'ping':
          reply.result = {};
          break;
        case 'tools/list':
          reply.result = { tools };
          break;
        case 'tools/call': {
          const params = request.params;
          if (!isObject(params) || typeof params.name !== 'string' ||
              (params.arguments !== undefined && !isObject(params.arguments))) {
            reply.error = rpcError(-32602, 'Invalid params');
            break;
          }
          const tool = tools.find(({ name }) => name === params.name);
          if (!tool) {
            reply.error = rpcError(-32602, 'Tool ' + params.name + ' not found');
            break;
          }
          const args = params.arguments ?? {};
          const error = toolInputError(tool, args);
          if (scope && !error) {
            try {
              finishForeground = runtime?.sweep?.enter();
              const release = await shared?.enter?.();
              let result;
              try {
                await shared?.authorize();
                if (closed()) break;
                if (openedWithProvider && shared?.withdrawn) {
                  // The direct stdio session owns this runtime. Release its
                  // foreground marker before draining the old sweep and storage.
                  finishForeground?.();
                  finishForeground = undefined;
                  const retiring = shared.runtime;
                  shared.runtime = undefined;
                  runtime = undefined;
                  openedWithProvider = false;
                  retiringRuntime = retiring?.then(old => old.close());
                }
                if (retiringRuntime) {
                  await retiringRuntime;
                  retiringRuntime = undefined;
                }
                const previous = runtime;
                const withProvider = options.provider !== undefined;
                runtime = shared ? await openLocalService(options, shared) : runtime ?? await openLocalService(options);
                if (runtime !== previous) {
                  finishForeground?.();
                  finishForeground = runtime.sweep?.enter();
                  openedWithProvider = withProvider;
                }
                if (runtime.sweep) await runtime.sweep.waitForWarmup();
                if (closed()) break;
                const limited = contextReads.has(tool.name) ? { deadlineMs: READ_LIMIT_MS, ...args } : args;
                result = await callTool(runtime.service, scope, handles, tool.name, limited, shared?.checkpointForget, runtime.recall, linkedCards,
                  runtime.conversations);
              } finally {
                await release?.(result !== undefined && tool.name === 'forget_memory');
              }
              await shared?.authorize();
              reply.result = result;
              toolReply = true;
            } catch (error) {
              if (error?.code === 'store_newer_than_runtime') {
                reply.result = textResult('This SQLite store requires a newer runtime. Run npx @cairn-ink/memory@latest setup --local to update.');
                // Send the reply before attempting the optional log write.
                if (onNewerStore) void Promise.resolve().then(onNewerStore).catch(() => {});
              } else reply.error = rpcError(-32603, 'Internal error');
            }
          } else {
            reply.result = error ? textResult(error) : missingAuthority(tool.name);
          }
          break;
        }
        default:
          reply.error = rpcError(-32601, 'Method not found');
      }
      try { send(reply); }
      finally { finishForeground?.(); }
      if (request.method === 'tools/call' && !closed()) {
        const name = request.params?.name;
        runtime?.sweep?.afterReply(toolReply, toolReply && !reply.result?.isError && memoryWrites.has(name));
        if (toolReply && name === 'forget_memory') shared?.afterForget?.();
      }
    }
  } finally {
    handles.close();
    if (!shared) await runtime?.close();
  }
}

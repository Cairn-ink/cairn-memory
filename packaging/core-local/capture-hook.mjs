import { othersCanWrite } from '../../integrations/client/own-group.mjs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { performance } from 'node:perf_hooks';
import { captureLock } from './capture-lock.mjs';
import { privateRead, privateWrite } from '../../integrations/client/private-state.mjs';
import { detectRunningHost, boundBinary, savingVerdict, readableCreator } from './capture-codex-qualification.mjs';
import { checkCodexHost, statusIsCurrent } from './capture-codex-check.mjs';
import { tellingInput } from '../../integrations/codex/parser.mjs';
import { sessionSourceMetadata } from '../../integrations/codex/session-source.mjs';
import { recordUnclearRun } from '../../integrations/codex/unclear-runs.mjs';
import { openLocalSource } from '../../integrations/client/raw/local-source-open.mjs';
import { withCaptureBinding } from './capture-binding.mjs';
import { dispatchCapture } from './capture-dispatch.mjs';
import { fault, hookSelection } from './capture-input.mjs';
import { loadIdentity, bindRoot, readSession, initializeSession, refuseCapture, refusedBefore, noteRefusal } from './capture-state.mjs';
import { markSessionStart, readSessionStart, zeroStartSources } from './capture-start.mjs';
import { sourceBudget, openWorkerSource, qualifySource, sourceSize, completeBoundary, cursorSource, verifyCursorSource } from './capture-source.mjs';
import { advanceCapture } from './capture-progress.mjs';

// Conversations of one tool take turns. Nothing repeats an event that gives up:
// a Claude Code conversation without its start is never saved, and a Codex
// conversation loses its first message. Saving can include a model call.
const TURN_MS = 30000, NO_TURN_MS = 250;

// Codex can say in the event itself that a conversation is not to be kept, even
// before it has a transcript.
function hookContext(payload, event, client) {
  const context = hookSelection(payload, event, client, { noSource: client === 'codex' });
  const refuse = client === 'codex' && tellingInput(payload);
  if (!refuse && context.sourcePath === null) fault('event_refused');
  return { ...context, refuse };
}

async function openBoundAdapter(binding, operation) {
  const { captureAdapter } = await import('./capture-slot.mjs');
  return captureAdapter(binding, operation);
}

async function sourcePresent(binding, context, allowMissing) {
  const { sourceRoot, sourceIdentity } = binding, path = context.sourcePath;
  if (!path.startsWith(sourceRoot + '/') || await realpath(sourceRoot) !== sourceRoot) fault('source_unavailable');
  const root = await lstat(sourceRoot, { bigint: true });
  if (!root.isDirectory() || root.uid !== BigInt(process.getuid()) || othersCanWrite(root) ||
      String(root.ino) !== sourceIdentity.inode) fault('source_changed');
  context.disk = { current: root.dev, recorded: sourceIdentity.device };
  let current = sourceRoot;
  const segments = relative(sourceRoot, path).split('/');
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let info;
    try { info = await lstat(current); }
    catch (error) { if (allowMissing && error.code === 'ENOENT') return false; throw error; }
    if (info.isSymbolicLink() || info.uid !== process.getuid() || othersCanWrite(info) ||
        (index === segments.length - 1 ? !info.isFile() : !info.isDirectory())) fault('source_unavailable');
  }
  if (await realpath(path) !== path) fault('source_changed');
  return true;
}

// The first line of a conversation says whether a person began it.
const firstLine = (context, signal, onFormatProblem) => sessionSourceMetadata(context.sourcePath, context.sessionId, {
  onFormatProblem, signal, qualifyCreator: readableCreator, openSource: openLocalSource,
});

async function codexFormat(configPath, context, signal, { directory, event }) {
  const host = await detectRunningHost();
  if (!host || host.execSession === true && host.unclear !== true) fault('capture_refused');
  const checked = await checkCodexHost(configPath, host);
  if (checked.status === 'unavailable' && !checked.identity) fault('capture_refused');
  const qualification = await savingVerdict(configPath, host);
  if (qualification.status === 'changed') fault('capture_refused');
  context.host = host;
  const selection = await firstLine(context, signal, () => { context.formatProblem = true; });
  // Without a clear host nothing about the conversation is kept, also not that it cannot be read.
  if (context.formatProblem && host.unclear !== true) return null;
  if (!selection?.interactive || !await boundBinary(host)) fault('capture_refused');
  if (host.unclear === true) {
    // Both local engines count in one place: an upgrade keeps the number.
    if (event === 'Stop') await recordUnclearRun(dirname(directory), context.sessionId);
    fault('capture_refused');
  }
  return selection.formatAuthority;
}

// Nobody should wait for another conversation when there is nothing to save: in
// a headless Claude Code run, in codex exec, and for a prompt in a conversation
// that already has a position. This look takes no lock. It decides only how
// long the event waits.
async function savesNothing({ directory, event, payload, headless }, signal) {
  try {
    const { authority, supportPath } = JSON.parse(await privateRead(join(directory, 'binding.json'))), legacy = dirname(directory);
    if (authority.client === 'claude-code') return headless === true;
    const context = hookContext(payload, event, authority.client), host = await detectRunningHost();
    if (context.refuse) return false;
    // On macOS a person's question can look like codex exec. The conversation says who began it. As
    // long as that cannot be read, it can be a person.
    const line = host?.newRun === true ? await firstLine(context, signal) : undefined;
    if (host?.execSession === true || line && !line.interactive) return context.source !== 'fork';
    // Another program needs its check, also when the conversation has a position.
    if (event !== 'UserPromptSubmit' || !await statusIsCurrent(supportPath, host)) return false;
    const identity = await loadIdentity({ authority, stateRoot: join(legacy, 'state'), identityKeyPath: join(legacy, 'identity.key') },
      context, { check() {} });
    identity.key.fill(0);
    return await privateRead(identity.cursorPath, { missing: true }) !== undefined;
  } catch { return false; }
}

async function markUsed(directory) {
  const path = join(directory, 'used');
  if (await privateRead(path, { missing: true }) === undefined) {
    await privateWrite(path, 'capture write requested\n', { exclusive: true });
  }
}

async function savingAllowed(legacy, client) {
  try {
    const text = await privateRead(join(legacy, '../../capture-settings.json'), { missing: true });
    if (text === undefined) return true;
    const { version, clients } = JSON.parse(text);
    if (version !== 1 || !clients || typeof clients !== 'object' || Array.isArray(clients)) return false;
    const name = client === 'claude-code' ? 'claude' : client;
    return !Object.hasOwn(clients, name) || clients[name]?.enabled === true;
  } catch { return false; }
}

async function capture(binding, legacy, input, operation, allowed) {
  const { client } = binding.authority;
  if (client === 'claude-code' && input.headless) return { status: 'ready', reason: 'headless_skipped' };
  const context = hookContext(input.payload, input.event, client);
  const claudeStart = client === 'claude-code' && input.event === 'SessionStart';
  const options = { config: binding.supportPath, directory: input.directory, authority: binding.authority, stateRoot: join(legacy, 'state'), identityKeyPath: join(legacy, 'identity.key') };
  const identity = await loadIdentity(options, context, operation);
  try {
    if (client === 'codex') context.refuse ||= await refusedBefore(identity);
    const initialize = context.refuse || ['SessionStart', 'UserPromptSubmit'].includes(input.event);
    // A start that can never read from byte 0 records that before any check
    // that could fail, so an earlier zero-start for this key cannot survive it.
    if (claudeStart && !zeroStartSources.includes(context.source)) await markSessionStart(identity, context, { sessionStart: true });
    const runtime = await openBoundAdapter(binding, operation);
    try { runtime.check(identity.wireSessionId); }
    catch (error) {
      // The read-only SQLite probe can also surface SQLITE_BUSY directly. A busy
      // start never earns a zero-start; it records an end-of-file start so the
      // session is not refused later for lacking a start record.
      if (claudeStart && (error.code === 'storage_busy' ||
          error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5)) {
        try { await markSessionStart(identity, context, { sessionStart: true, busy: true }); }
        catch { /* A failed permission probe grants no capture authority. */ }
      }
      throw error;
    }
    if (client === 'codex' && input.event === 'SessionStart' && context.source === 'fork') {
      await markUsed(input.directory);
      await runtime.fence(identity.wireSessionId);
      return { status: 'blocked', reason: 'capture_refused' };
    }
    operation.check();
    const present = context.sourcePath !== null &&
      await sourcePresent(binding, context, client === 'claude-code' || context.refuse);
    context.pluginRoot = client === 'claude-code' ? binding.supportPath : null;
    context.formatAuthority = client === 'codex' && !context.refuse ? await codexFormat(binding.supportPath, context, operation.signal, input) : null;
    await bindRoot(options, identity, initialize, operation);
    return await captureLock(identity.lockPath, async () => {
      runtime.check(identity.wireSessionId);
      operation.check();
      // A missing source must not consume a cursor's one-time block retry.
      if (!present && !initialize && await privateRead(identity.cursorPath, { missing: true }) !== undefined) {
        return { status: 'blocked', reason: 'ENOENT' };
      }
      let cursor = await readSession(identity, client);
      // Keep this before anything can fail. The position follows once the transcript can be read,
      // and it ends when saving is turned off and on. This does not.
      if (context.refuse) await noteRefusal(identity);
      if (cursor && context.refuse) return refuseCapture(identity, cursor);
      if (client === 'codex' && cursor?.blockedReason) return { status: 'blocked', reason: cursor.blockedReason };
      if (cursor && context.formatProblem) return refuseCapture(identity, cursor, 'source_unavailable');
      if (!present && context.refuse) return { status: 'blocked', reason: 'capture_refused' };
      if (!present) {
        if (!cursor) await markSessionStart(identity, context, { sessionStart: claudeStart, zero: claudeStart });
        return { status: 'ready' };
      }
      let fromStart = false;
      if (!initialize && !cursor) {
        if (client !== 'claude-code') fault('state_invalid');
        const start = await readSessionStart(identity, context);
        if (!start) fault('state_invalid');
        fromStart = start === 'zero';
      }
      const bytes = sourceBudget(operation), opened = await openWorkerSource(context, operation, bytes);
      try {
        if (!context.refuse && !context.formatProblem) await qualifySource(options, context, opened, operation);
        if (cursor) await verifyCursorSource(identity, opened, cursor);
        else {
          const size = await sourceSize(opened);
          if (!fromStart && !await completeBoundary(opened, size)) {
            if (claudeStart) await markSessionStart(identity, context, { sessionStart: true });
            return { status: 'waiting', reason: 'partial_record' };
          }
          const offset = fromStart ? 0 : size;
          cursor = { version: 'local-raw-cursor-v1', sessionKey: identity.sessionKey, wireSessionId: identity.wireSessionId,
            authorityCommitment: identity.authorityCommitment, epoch: 0, offset, issuedOrdinal: 0,
            source: await cursorSource(identity, opened, offset),
            selection: client === 'claude-code' ? { ownSkillTurn: !fromStart, awaitingUserBoundary: !fromStart } : {},
            pending: null, blockedReason: null };
          operation.check();
          if (context.refuse) return refuseCapture(identity, cursor, 'capture_refused', true);
          if (context.formatProblem) return refuseCapture(identity, cursor, 'source_unavailable', true);
          await initializeSession(identity, cursor);
        }
        if (initialize) return cursor.blockedReason ? { status: 'blocked', reason: cursor.blockedReason } : { status: 'ready' };
        // Another check of this Codex can end while the conversation is still being saved.
        const goesOn = client !== 'codex' ? allowed : async () => await allowed() &&
          (await savingVerdict(binding.supportPath, context.host)).status !== 'changed';
        return await advanceCapture({ options, identity, context, opened, cursor, operation, bytes, allowed, goesOn,
          endedTurn: input.event === 'Stop' ? context.turn : null,
          dispatch: (selection, message, recovering) => runtime.run(selection.sessionId, async ({ service, scope }) => {
            await markUsed(input.directory);
            const result = await dispatchCapture(service, scope, selection, message, operation.signal, recovering);
            if (result.status === 'done' && /^[a-z_]{1,64}$/u.test(result.code ?? '')) {
              // A status I/O error must not replay an already committed chunk.
              try {
                await privateWrite(join(input.directory, 'last-model-failure.json'),
                  JSON.stringify({ code: result.code }) + '\n');
              } catch { /* The durable Raw finish still owns cursor advancement. */ }
            }
            return result;
          }).catch(error => {
            operation.check();
            if (['storage_busy', 'commit_outcome_unknown'].includes(error?.code)) return { status: 'busy' };
            throw error;
          }) });
      } finally { await opened.close(); }
    }, { signal: operation.signal });
  } finally { identity.key.fill(0); }
}

// The CLI suppresses the internal outcome. Qualification can inspect it through
// this trusted entry, which applies the same installation and store checks.
export async function runBoundCapture(input, signal) {
  const end = performance.now() + 155000;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, 153000);
  const operation = { signal: controller.signal, remaining: () => Math.max(0, Math.floor(end - performance.now())),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    check() { if (controller.signal.aborted || performance.now() >= end - 2000) fault(signal.aborted ? 'cancelled' : 'work_limit'); } };
  try {
    const turn = await savesNothing(input, operation.signal) ? NO_TURN_MS : TURN_MS;
    return await withCaptureBinding(input.directory, input.executable, operation.signal,
      async (binding, legacy) => {
        const allowed = () => savingAllowed(legacy, binding.authority.client);
        if (!await allowed()) return { status: 'disabled' };
        return capture(binding, legacy, input, operation, allowed);
      }, turn);
  } catch (error) {
    return { status: 'blocked', reason: error.reason ?? error.code ?? 'authority_changed' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

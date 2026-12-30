import { join } from 'node:path';
import { readControlState, startIfActive, runIfActive } from '../client/control-state.mjs';
import { createJsonPoster, hostedTargetId, resetBoundary } from '../client/transport-hosted.mjs';
import { prepareRecallQuery } from '../client/recall-query.mjs';
import { hash } from '../client/common-profile.mjs';
import { privateRead, privateWrite } from '../client/private-state.mjs';
import { CONTEXT_READ_OPTIONS, postContextRead } from '../client/context-read.mjs';
import { renderContext, compact } from './context.mjs';

export { observeHostedPause } from '../client/hosted-pause.mjs';
import { observeHostedPause, deferHostedPauseStatus, hostedPauseRecord, withHostedPauseGate } from '../client/hosted-pause.mjs';

// `allowed` is asked again before every request. When it says no, the piece stays for later.
export function installedTransport(config, token, expectedRemoteGeneration, { allowed = async () => true } = {}) {
  const targetId = hostedTargetId(config);
  const post = createJsonPoster({ ...config, token, targetId, client: 'codex' });
  let inFlight = 0;
  return {
    terminated: () => inFlight === 0,
    async capture(body, { signal, generation, deadlineMs = performance.now() + 25000 }) {
      inFlight++;
      try {
        const remote = await observeHostedPause(config, token, signal, { deadlineMs });
        if (remote.paused || remote.generation !== expectedRemoteGeneration) {
          return { status: 'processing', eventId: body.event_id };
        }
        const local = await readControlState(config.root);
        const dispatch = async start => {
          // Quota-lock waits must not bypass the local pause/generation barrier.
          const current = await observeHostedPause(config, token, signal, { deadlineMs });
          if (current.paused || current.generation !== expectedRemoteGeneration || !await allowed()) throw new Error('dispatch_not_started');
          const active = await withHostedPauseGate(config, expectedRemoteGeneration,
            // A repaired root generation cannot authorize an older frozen body.
            guard => startIfActive(config.root, generation ?? local.generation, start, { signal, guard }),
            { signal, deadlineMs });
          if (!active.started) throw new Error('dispatch_not_started');
          return active.operation;
        };
        const result = await post.reply('/api/memory/capture', body, 25000, undefined, signal, dispatch);
        if (result.status === 'quota_reached') return { status: 'refused', code: 'quota_reached',
          ...(result.resetAt === null ? {} : { resetAt: resetBoundary(result.resetAt) }) };
        if (['complete','duplicate','empty','processing'].includes(result.status)) {
          return { status: result.status, eventId: body.event_id };
        }
        // Availability/rate-limit/authorization failures retain the frozen range.
        // Invalid successes still trip CX-3's durable invalid-reply latch.
        if (result.code === 'invalid_reply') return { status: 'invalid' };
        throw new Error('capture_unavailable');
      } finally { inFlight--; }
    },
  };
}

// The short form of recall gives more memories in the same room, and short excerpts of saved
// conversations. A service says in its replies that it has it; that is known for an hour.
// After a failure the older form is used for a while, so that prompts do not wait twice.
const KNOWN_MS = 3_600_000, FAILED_MS = 300_000, FALLBACK_MS = 1_000;
const unknown = { until: 0, notBefore: 0 };
const shortFormPath = root => join(root, 'codex-short-recall.json');
async function readShortForm(root, record) {
  try {
    const value = JSON.parse(await privateRead(shortFormPath(root), { missing: true }) ?? 'null'), latest = Date.now() + KNOWN_MS;
    if (value?.version === 1 && value.record === record &&
        [value.until, value.notBefore].every(at => Number.isSafeInteger(at) && at >= 0 && at <= latest)) return value;
  } catch { /* It is learned again from the next reply. */ }
  return unknown;
}

// `enabled` is the prompt-recall kill switch reader; it is required and is read
// again as the last step, so switching off during an in-flight recall injects nothing.
// Like the Claude Code plugin, it asks the website for a pause once, right before the
// query leaves. Later only the pause state on this computer is looked at.
export async function recallContext(input, config, token, projectId, signal, enabled, afterRecall = async () => {}, deliver,
  { deadlineMs = performance.now() + 3000 } = {}) {
  const observation = deferHostedPauseStatus(config, token, signal, { deadlineMs });
  const account = hostedPauseRecord(config);
  let remote, local, known = unknown, next, context, recorded = false;
  // These records are only for `status`, and a disk can be slow. When the output is
  // written here, they come after it.
  const record = async () => {
    if (recorded) return;
    recorded = true;
    await observation.publish();
    if (next && !signal.aborted) await privateWrite(shortFormPath(config.root),
      JSON.stringify({ version: 1, record: account, ...next })).catch(() => {});
    await afterRecall();
  };
  try {
    const query = prepareRecallQuery(input.prompt);
    if (typeof enabled !== 'function' || query === undefined || signal.aborted) return '';
    if ((await readControlState(config.root)).paused) return '';
    const post = createJsonPoster({ ...config, token, targetId: hostedTargetId(config), client: 'codex' });
    const dispatch = async start => {
      remote = await observation.observe();
      // What the website says can also have changed the state on this computer.
      local = await readControlState(config.root);
      if (remote.paused || local.paused) throw new Error('dispatch_not_started');
      const result = await withHostedPauseGate(config, remote.generation,
        guard => startIfActive(config.root, local.generation, start, { signal, guard }),
        { signal, deadlineMs });
      if (!result.started) throw new Error('dispatch_not_started');
      const response = await result.operation;
      if (response.status === 200) {
        const { until, notBefore } = next ?? known;
        if (response.headers?.get('x-cairn-context-read') !== '1') { if (until) next = { until: 0, notBefore }; }
        else if (until < Date.now() + KNOWN_MS / 2) next = { until: Date.now() + KNOWN_MS, notBefore };
      }
      return response;
    };
    const fetchSignal = Number.isFinite(deadlineMs) ? AbortSignal.any([signal,
      AbortSignal.timeout(Math.max(1, Math.floor(deadlineMs - performance.now())))]) : signal;
    const ask = { query, ...(projectId === undefined ? {} : { project_id: projectId }) };
    const own = (memory, project) => memory.scope === 'personal' ? project === null :
      memory.scope === 'project' && project === projectId;
    known = await readShortForm(config.root, account);
    if (known.until > Date.now() && known.notBefore <= Date.now()) {
      const reply = await postContextRead({ endpoint: config.endpoint, token, minTimeoutMs: 250 },
        { version: 1, ...ask, ...CONTEXT_READ_OPTIONS, session_id: hash('wire-session-v1','codex',input.session_id) },
        deadlineMs, fetchSignal, dispatch);
      if (reply.memories) context = renderContext(reply.memories.filter(memory => own(memory, memory.project_id ?? null)), token, compact);
      else if (reply.status === 401 || reply.code === 'dispatch_refused') return '';
      else {
        next = { until: 0, notBefore: Date.now() + FAILED_MS };
        if (deadlineMs - performance.now() < FALLBACK_MS) return '';
      }
    }
    if (context === undefined) {
      const result = await post.reply('/api/memory/recall', { ...ask, limit: 6,
        session_id: hash('wire-session-v1','codex',input.session_id) }, 2500, undefined, fetchSignal, dispatch);
      if (result.status !== 'complete') return '';
      context = renderContext(result.memories.filter(memory => own(memory, memory.projectId)), token);
    }
    // A caller that writes the output itself must not have to wait for anything after the final gates.
    if (!deliver) await record();
    // Never truncate a receipt to fit host output. No giant or late response leaks.
    if (!context || signal.aborted) return '';
    let output = '';
    await withHostedPauseGate(config, remote.generation, guard => runIfActive(config.root, local.generation, () => {
      if (!signal.aborted) output = JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit', additionalContext: context,
      } });
    }, { signal, guard }), { signal, deadlineMs });
    if (!output || signal.aborted || await enabled() !== true || signal.aborted) return '';
    // The switch read is asynchronous: pause/generation or cancellation may change
    // during it. Re-check both under the control lock; nothing awaits after this.
    if (!await withHostedPauseGate(config, remote.generation,
      guard => runIfActive(config.root, local.generation, () => {
        // Installed entry supplies synchronous delivery: lock cleanup and returned
        // values must never separate authorization from the actual stdout write.
        if (deliver) deliver(output);
      }, { signal, guard }), { signal, deadlineMs }) || signal.aborted) return '';
    return deliver ? '' : output;
  } finally {
    await record();
  }
}

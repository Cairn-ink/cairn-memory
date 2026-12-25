import { setTimeout as delay } from 'node:timers/promises';
import { localClock } from './local-provider.mjs';
import { tools } from './profile.mjs';

// Managed serving supplies storage, provider, timers and private store state.
const initialDelay = 1_000;
const pendingDelay = 15_000;
const idleDelay = 60_000;
const maximumBackoff = 900_000;
const warmStepMs = 250;
const warmDelay = 25;
const warmWriteMs = 75;
const warmWriteGap = 100;
// Steps without progress, also the last step of a scan, may take 16 seconds,
// and after that 2.5 % of the time.
const warmStallMs = 16_000;
const warmRestFactor = 40;
const warmRises = 6;

// Both context tools require intent and types. Core normalizes mixed types
// to this order before choosing the persistent lexical projection.
const input = tools.find(({ name }) => name === 'find_memory_candidates').inputSchema.properties;
const types = input.types.items.enum;
const [memory, card] = types.map(type => [type]);
const selections = input.intent.enum.flatMap(intent =>
  (intent === 'current' ? [memory, types, card] : [types, memory, card]).map(types => ({ types, intent })));

function scheduleWarmup(work, ms) {
  const timer = new AbortController();
  void delay(ms, undefined, { ref: false, signal: timer.signal }).then(work, error => {
    if (!timer.signal.aborted) throw error;
  });
  return () => timer.abort();
}

export function createCardVectorSweep({ cards, uow, pause, scope, target, authorize, embed,
  withState, now, wallTime, schedule = target ? undefined : scheduleWarmup, jitter, contextRead,
  authorizeLexical, hasMemories, warmNow = now, warmQuietMs = 1_500, cardWarmup = { hasSeenCards: false } }) {
  const { owner, namespace } = scope;
  const readSet = { owner, namespaces: [namespace], accessGenerations: [0] };
  const shutdown = new AbortController();
  let foreground = 0;
  let cancelTimer;
  let running;
  const warmEnabled = typeof schedule === 'function' && typeof warmNow === 'function' &&
    typeof contextRead?.prepareLexical === 'function' && typeof contextRead?.observeIndex === 'function' &&
    typeof contextRead?.snapshotState === 'function' && (!target || typeof contextRead?.cardVector === 'function');
  let warmSelection = 0;
  let warmWriteAfter = -Infinity;
  let warmQuietAfter = -Infinity;
  let cancelWarm;
  let warmController;
  let warming;
  let emptyCardQuery;
  let warmRestUntil = -Infinity;
  let warmMoved = false;
  let stalledMs = 0;
  let stalledAt = 0;
  let scannedCards = 0;
  let mostCards = 0;
  let rises = 0;
  const read = work => uow.run(owner, { readOnly: true }, work);
  const cardGenerations = () => read(tx => contextRead.snapshotState(tx, readSet, ['card']));
  const containsCards = generations => generations.some(({ card }) => card !== 0);

  // A new highest count is progress. A save starts the scan again from a lower
  // count, and then several rises in a row show that it moves.
  function scanMoved(eligible) {
    const rose = eligible > scannedCards;
    if (rose) rises++;
    else if (eligible < scannedCards) rises = 0;
    scannedCards = eligible;
    if (!rose || (eligible <= mostCards && rises < warmRises)) return false;
    mostCards = eligible;
    return true;
  }

  function moved() {
    warmMoved = true;
    stalledMs = 0;
  }

  async function authorized(signal) {
    if (!authorizeLexical) return true;
    // Authority I/O may not support cancellation. Aborting the turn detaches
    // it from that I/O, with no path from a late approval to storage.
    const abort = Promise.withResolvers();
    const stopped = () => abort.resolve(false);
    signal.addEventListener('abort', stopped, { once: true });
    try {
      if (signal.aborted) return false;
      const verdict = (async () => {
        try { await authorizeLexical(signal); return true; }
        catch { return false; }
      })();
      return await Promise.race([verdict, abort.promise]);
    } finally {
      signal.removeEventListener('abort', stopped);
    }
  }

  async function warmStep(signal) {
    const deadlineAtMs = warmNow() + warmStepMs;
    const writeDeadlineAtMs = warmNow() + warmWriteMs;
    const options = { signal, deadlineAtMs };
    const active = () => !signal.aborted && warmNow() < deadlineAtMs;
    if (!target && !await authorized(signal)) return signal.aborted ? undefined : pendingDelay;
    if (signal.aborted) return;
    const generations = await cardGenerations();
    const hasCards = containsCards(generations);
    if (hasCards) cardWarmup.hasSeenCards = true;
    if (signal.aborted) return;
    const warmVectors = target && hasCards;
    if (target && !hasCards && !await authorized(signal)) return signal.aborted ? undefined : pendingDelay;
    if (signal.aborted) return;
    // An untouched namespace can still hold migrated memories at the initial epoch.
    if (!hasCards && generations.every(({ memory }) => memory === 1) && hasMemories &&
        !await read(hasMemories)) {
      warmSelection = selections.length + 1;
      return;
    }
    let prepared = false;
    try {
      while (warmSelection < selections.length && active()) {
        const selection = selections[warmSelection];
        const observe = () => read(tx => contextRead.observeIndex(tx, readSet, selection));
        let index = await observe();
        if (signal.aborted) return;
        if (!index.ready || index.cardPending) {
          const now = warmNow();
          if (now < warmWriteAfter || now >= writeDeadlineAtMs) return;
          const quietRemaining = warmQuietAfter - localClock.monotonicMs();
          if (quietRemaining > 0) {
            await delay(Math.ceil(quietRemaining), undefined, { ref: false, signal });
            signal.throwIfAborted();
            return warmStep(signal);
          }
          prepared = true;
          const { progressed } = await contextRead.prepareLexical(readSet, selection,
            { signal, deadlineAtMs: writeDeadlineAtMs, background: true });
          if (signal.aborted) return;
          if (progressed) moved();
          index = await observe();
          if (signal.aborted) return;
          if (!index.ready || index.cardPending) {
            if (!progressed) {
              // Recheck a stalled checkpoint on the sweep cadence.
              if (!target) return pendingDelay;
              warmSelection = selections.length + 1;
            }
            return;
          }
        }
        warmSelection++;
      }
      if (warmSelection === selections.length && !warmVectors) {
        warmSelection++;
        return;
      }
      if (!active()) return;
      emptyCardQuery ??= new Float32Array(target.dimensions);
      const result = await read(tx => contextRead.cardVector(tx, readSet, emptyCardQuery, target.model, 0, options));
      // A finished scan can prove that some vectors are missing. The next
      // tick checks whether the snapshot has changed. A timed-out scan resumes.
      if (signal.aborted) return;
      if (!result.coverage.complete && !active()) {
        // After a forget, checking one card can take longer than a whole slice,
        // and the scan starts at that card again every time.
        if (scanMoved(result.coverage.eligible)) moved();
        return;
      }
      warmSelection++;
    } finally {
      // Leave time between warm write slices for other local writers.
      if (prepared) warmWriteAfter = warmNow() + warmWriteGap;
    }
  }

  function warmOnce() {
    const startedAt = warmNow();
    const { signal } = warmController = new AbortController();
    warmMoved = false;
    warming = warmStep(signal).then(next => next ?? warmDelay, () => warmStepMs).finally(() => {
      if (!warmMoved && !signal.aborted) {
        const now = warmNow();
        const spent = Math.min(warmStallMs, Math.max(warmStepMs, now - startedAt));
        stalledMs = Math.max(0, stalledMs - (now - stalledAt) / warmRestFactor) + spent;
        stalledAt = now;
        if (stalledMs >= warmStallMs) warmRestUntil = now + spent * warmRestFactor;
      }
      warmController = undefined;
      warming = undefined;
    });
    return warming;
  }

  function armWarm(delay = warmDelay) {
    if (!warmEnabled || shutdown.signal.aborted || foreground || running || warming || cancelWarm ||
        warmSelection > selections.length) return;
    cancelWarm = schedule(() => {
      cancelWarm = undefined;
      if (shutdown.signal.aborted || foreground || running) return;
      return warmOnce().then(armWarm);
    }, Math.max(delay, warmWriteAfter - warmNow(), warmRestUntil - warmNow()));
  }

  async function tick() {
    const deadline = now() + 2_000;
    const tickTimeout = new AbortController();
    const cancelTickTimeout = schedule(() => tickTimeout.abort(), 2_000);
    const signal = AbortSignal.any([shutdown.signal, tickTimeout.signal]);
    const active = () => !signal.aborted && now() < deadline;
    const admit = () => {
      if (!active()) throw new Error('card_vector_tick_timeout');
    };
    let nextDelay = pendingDelay;

    try {
      await withState({ deadline: Math.min(deadline, now() + 25), signal }, async (state, save) => {
        admit();
        if (state.nextAt > wallTime()) {
          nextDelay = Math.min(maximumBackoff, Math.max(pendingDelay, state.nextAt - wallTime()));
          return;
        }
        if (foreground) return;
        const backlog = onlyCardIds => uow.run(owner, { readOnly: true, pauseLock: true }, async tx => {
          admit();
          // Check for the first card in the tick's existing pause read.
          // A zero generation is only valid for this transaction.
          const checkNamespace = warmEnabled && !cardWarmup.hasSeenCards && onlyCardIds === undefined;
          const { paused, cardGeneration } = checkNamespace
            ? await pause.get(tx, owner, namespace) : await pause.get(tx, owner);
          if (cardGeneration > 0) cardWarmup.hasSeenCards = true;
          if (paused) throw new Error('capture_paused');
          if (cardGeneration === 0) return;
          return cards.embeddingBacklog(tx, readSet, { ...target, limit: 8, after: state.after, onlyCardIds });
        });
        try {
          await authorize();
          const page = await backlog();
          admit();
          if (!page) { nextDelay = idleDelay; return; }
          if (page.cards.length) {
            const current = await backlog(page.cards.map(card => card.ref.id));
            admit();
            const payloads = current.cards.filter(card => page.cards.some(prior =>
              prior.ref.id === card.ref.id && prior.ref.scope.namespace === card.ref.scope.namespace &&
              prior.ref.bodyRevision === card.ref.bodyRevision && prior.contentHash === card.contentHash));
            if (payloads.length) {
              if (foreground) return;
              const providerTimeout = new AbortController();
              const providerMs = Math.min(1_500, Math.floor(deadline - now()));
              if (providerMs < 1) return;
              const providerDeadline = now() + providerMs;
              const cancelProviderTimeout = schedule(() => providerTimeout.abort(), providerMs);
              const providerSignal = AbortSignal.any([signal, providerTimeout.signal]);
              let onAbort;
              const expiry = new Promise(resolve => {
                onAbort = () => resolve(undefined);
                if (providerSignal.aborted) onAbort();
                else providerSignal.addEventListener('abort', onAbort, { once: true });
              });
              let vectors;
              try {
                vectors = await Promise.race([embed(payloads.map(({ text }) => text),
                  { signal: providerSignal, deadlineAtMs: providerDeadline }), expiry]);
                if (!vectors || providerSignal.aborted || now() >= providerDeadline || vectors.length !== payloads.length) {
                  throw new Error('card_vector_provider_timeout');
                }
              } finally {
                providerSignal.removeEventListener('abort', onAbort);
                cancelProviderTimeout();
              }
              await authorize();
              admit();
              await uow.run(owner, { pauseLock: true }, async tx => {
                admit();
                if ((await pause.get(tx, owner)).paused) throw new Error('capture_paused');
                await authorize();
                for (const [i, card] of payloads.entries()) {
                  admit();
                  await cards.putEmbedding(tx, scope, card.ref, card.contentHash, { ...target, vector: vectors[i] });
                }
                admit();
              });
            }
            // Retry a changed page so newly eligible cards are seen before advancing.
            if (payloads.length !== page.cards.length) return;
          }
          admit();
          nextDelay = !page.cards.length && page.next === null ? idleDelay : pendingDelay;
          await save({ after: page.next, failures: 0, nextAt: wallTime() + nextDelay });
        } catch (error) {
          if (!active() || ['capture_paused', 'card_vector_dispatch_refused'].includes(error.code ?? error.message)) return;
          const failures = Math.min(7, state.failures + 1);
          const delay = pendingDelay * 2 ** (failures - 1);
          nextDelay = Math.min(maximumBackoff, Math.floor(delay * (1 + 0.25 * jitter())));
          await save({ after: state.after, failures, nextAt: wallTime() + nextDelay });
        }
      });
    } catch {
      // Lock contention and uncertain local state leave the cursor untouched.
    } finally {
      cancelTickTimeout();
    }
    return nextDelay;
  }

  function arm(delay) {
    if (shutdown.signal.aborted || cancelTimer || running) return;
    cancelTimer = schedule(() => {
      cancelTimer = undefined;
      if (shutdown.signal.aborted) return;
      warmSelection = 0;
      if (foreground) { arm(pendingDelay); return; }
      cancelWarm?.();
      cancelWarm = undefined;
      warmController?.abort();
      running = tick().then(async delay => {
        await warming;
        const next = warmEnabled && !shutdown.signal.aborted && !foreground &&
          warmNow() >= warmRestUntil ? await warmOnce() : warmDelay;
        running = undefined;
        arm(delay);
        armWarm(next);
      });
      return running;
    }, delay);
  }

  armWarm(0);
  return {
    enter() {
      foreground++;
      warmController?.abort();
      return () => { foreground--; armWarm(); };
    },
    waitForWarmup() { return warming; },
    afterReply(toolReply = true, memoryWrite = false) {
      warmQuietAfter = localClock.monotonicMs() + warmQuietMs;
      if (memoryWrite && !target) {
        warmSelection = 0;
        armWarm();
      }
      if (toolReply && target) arm(initialDelay);
    },
    async close() {
      shutdown.abort();
      cancelTimer?.();
      cancelWarm?.();
      warmController?.abort();
      await Promise.all([running, warming]);
    },
  };
}

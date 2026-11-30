// Managed serving supplies storage, provider, timers and private store state.
const initialDelay = 1_000;
const pendingDelay = 15_000;
const idleDelay = 60_000;
const maximumBackoff = 900_000;

export function createCardVectorSweep({ cards, uow, pause, scope, target, authorize, embed,
  withState, now, wallTime, schedule, jitter }) {
  const { owner, namespace } = scope;
  const readSet = { owner, namespaces: [namespace], accessGenerations: [0] };
  const shutdown = new AbortController();
  let foreground = 0;
  let cancelTimer;
  let running;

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
          if ((await pause.get(tx, owner)).paused) throw new Error('capture_paused');
          return cards.embeddingBacklog(tx, readSet, { ...target, limit: 8, after: state.after, onlyCardIds });
        });
        try {
          await authorize();
          const page = await backlog();
          admit();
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
      if (foreground) { arm(pendingDelay); return; }
      running = tick().then(delay => {
        running = undefined;
        arm(delay);
      });
    }, delay);
  }

  return {
    enter() {
      foreground++;
      return () => { foreground--; };
    },
    afterReply() { arm(initialDelay); },
    async close() {
      shutdown.abort();
      cancelTimer?.();
      await running;
    },
  };
}

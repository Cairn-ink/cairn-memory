import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers';
import { truncateWal } from './wal-checkpoint.mjs';

// Truncate without SQLite's synchronous busy wait, which would block every
// session's heartbeat in this process. Retry for the same 5 s budget, yielding
// between attempts; a store still busy then fails this acknowledgement.
async function checkpointWal(database) {
  const deadline = performance.now() + 5000;
  for (;;) {
    try { return await truncateWal(database); }
    catch (error) {
      // SQLITE_BUSY (5) or SQLITE_LOCKED (6) can also surface as an error without a busy timeout.
      const busy = error.code === 'storage_busy' || [5, 6].includes(error.errcode & 0xff);
      if (!busy || performance.now() + 25 >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
      // A late timer must not start an attempt past the budget either.
      if (performance.now() >= deadline) throw error;
    }
  }
}

export function sharedStorage(authorize, database, {
  closing = () => false, truncate = () => checkpointWal(database),
} = {}) {
  let stopping = false;
  const stopped = () => stopping || closing();
  let active = 0, becameIdle, checkpoint = Promise.resolve(), reopening;
  const shared = {
    authorize,
    stopped,
    cardWarmup: { hasSeenCards: false },
    async enter() {
      for (;;) {
        const observed = checkpoint;
        await observed;
        if (checkpoint === observed) break;
      }
      active++;
      return async checkpointAfter => {
        if (--active === 0) { becameIdle?.(); becameIdle = undefined; }
        if (!checkpointAfter) return;
        // Close the writer after a forget before acknowledging it. This
        // checkpoints old SQLite pages while the daemon keeps its sessions.
        // An in-process session can hold the same file open, so the last close
        // need not checkpoint: truncate the WAL explicitly, as direct sessions do.
        const done = checkpoint.then(async () => {
          if (active) await new Promise(resolve => { becameIdle = resolve; });
          await closeRuntime();
          await truncate();
        });
        // A failed checkpoint fails this acknowledgement only; later calls go on.
        checkpoint = done.catch(() => {});
        await done;
      };
    },
    afterForget() {
      if (stopped() || shared.runtime || reopening) return;
      reopening = reopenAfterForget().catch(() => {}).finally(() => { reopening = undefined; });
      return reopening;
    },
    async close() {
      stopping = true;
      await reopening;
      await checkpoint.catch(() => {});
      await closeRuntime();
    },
  };
  async function reopenAfterForget() {
    const release = await shared.enter();
    try {
      if (stopped() || shared.runtime) return;
      await authorize();
      if (stopped() || shared.runtime) return;
      // The first tool call registered this opener. Only publish the new
      // runtime after authority has been checked on both sides of the open.
      const runtime = await shared.reopenLocalService(async () => {
        if (!stopped()) await authorize();
        if (stopped()) throw new Error('daemon_draining');
      });
      if (stopped()) await closeRuntime();
      else runtime.sweep?.afterReply();
    } finally { await release(); }
  }

  async function closeRuntime() {
    const runtime = shared.runtime;
    shared.runtime = undefined;
    await (await runtime?.catch(() => {}))?.close();
  }
  return shared;
}

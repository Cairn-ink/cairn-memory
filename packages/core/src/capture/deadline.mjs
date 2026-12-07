import { CoreError } from '../errors.mjs';

/**
 * Budget for one capture invocation. The host supplies the clock used for elapsed time.
 * @param {number} milliseconds
 * @param {{ monotonicMs(): number }} clock
 */
export function createCaptureDeadline(milliseconds, clock) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 120_000) {
    throw new CoreError('invalid_input');
  }
  let end = clock.monotonicMs() + milliseconds;
  let waitingForLock = false;
  /** @type {Set<(extension: number, now: number) => void>} */
  const transports = new Set();
  const expired = () => clock.monotonicMs() >= end;
  const check = () => {
    if (expired()) throw new CoreError('model_timeout');
  };
  /** @param {number} now @param {number} ceiling */
  const remainingAt = (now, ceiling) => {
    const left = end - now;
    if (left <= 0) throw new CoreError('model_timeout');
    return Math.min(ceiling, Math.max(1, Math.ceil(left)));
  };
  const remainingMs = (ceiling = 30_000) => remainingAt(clock.monotonicMs(), ceiling);

  function transportTimeout() {
    const controller = new AbortController();
    const now = clock.monotonicMs();
    const duration = remainingAt(now, 30_000);
    let expiresAt = now + duration;
    let timer = AbortSignal.timeout(duration);

    function expire() {
      // A lock retry can extend the deadline before the callback starts.
      if (waitingForLock) return;
      transports.delete(resume);
      // A transport that came due during a lock wait ends now, before its replacement timer runs.
      controller.abort(timer.aborted ? timer.reason : undefined);
    }

    /** @param {number} extension @param {number} now */
    function resume(extension, now) {
      if (extension > 0) {
        timer.removeEventListener('abort', expire);
        expiresAt += extension;
        if (expiresAt <= now) return expire();
        timer = AbortSignal.timeout(Math.ceil(expiresAt - now));
        timer.addEventListener('abort', expire, { once: true });
      } else if (timer.aborted) expire();
    }

    transports.add(resume);
    timer.addEventListener('abort', expire, { once: true });
    return controller.signal;
  }

  function beginLockWait() {
    waitingForLock = true;
  }

  /** @param {number} extension @param {number} now */
  function endLockWait(extension, now) {
    end += extension;
    waitingForLock = false;
    for (const resume of transports) resume(extension, now);
  }

  return Object.freeze({ expired, check, remainingMs, transportTimeout, beginLockWait, endLockWait });
}

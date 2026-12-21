import { privateRead, privateRemove, privateWrite } from '../private-state.mjs';

// Called under the session lock. Diagnostics never control cursor publication.
export async function trackWorkLimits(identity, cursor, work, operation) {
  const offset = cursor.offset;
  return noteWorkLimit(identity, cursor, await work(), offset, operation);
}

export async function noteWorkLimit(identity, cursor, result, offset = cursor?.offset, operation, hostReason) {
  let reason = hostReason ?? result.reason;
  if (!hostReason) {
    try { operation.check(); } catch (stop) { reason = stop.reason; }
  }
  if (!cursor || reason === 'cancelled') return result;
  const path = identity.cursorPath.replace(/\.json$/, '.work-limit.json');
  try {
    if (reason !== 'work_limit' ||
        cursor.offset !== offset || result.completedParts > 0) {
      await privateRemove(path);
      return result;
    }
    const sourceIdentity = cursor.source.identity, rearmRevision = cursor.rearmRevision ?? 0;
    const text = await privateRead(path, { missing: true });
    let previous;
    if (text !== undefined) {
      try { previous = JSON.parse(text); } catch { /* Restart a corrupt count. */ }
    }
    const same = previous?.sourceIdentity === sourceIdentity && previous.offset === offset &&
      previous.rearmRevision === rearmRevision && Number.isSafeInteger(previous.consecutiveWorkLimits) &&
      previous.consecutiveWorkLimits > 0;
    const consecutiveWorkLimits = same ? Math.min(previous.consecutiveWorkLimits + 1, Number.MAX_SAFE_INTEGER) : 1;
    await privateWrite(path, JSON.stringify({ consecutiveWorkLimits, offset, sourceIdentity, rearmRevision }) + '\n');
    if (consecutiveWorkLimits >= 3) return Object.freeze({ ...result, consecutiveWorkLimits });
  } catch { /* A missing diagnostic must not prevent retries. */ }
  return result;
}

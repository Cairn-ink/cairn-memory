import { trackWorkLimits } from '../../integrations/client/raw/local-work-limit.mjs';
import { rawRecordSourceIdentity, verifyRawRecordSource } from '../../integrations/client/raw/message.mjs';
import { planRawBatch, restoreRawBatch } from '../../integrations/client/raw/planner.mjs';
import { scanRawRecordRanges } from '../../integrations/client/raw/bounds.mjs';
import { fault } from './capture-input.mjs';
import { clearsOnce, markClearOnceBlock, noteRecordLimitSkip, validateCursor, writeCursor } from './capture-state.mjs';
import { MAX_REDACTED_MESSAGE_UNITS, RECORD_LIMIT, exceedsCaptureMessageLimit, openWorkerSource, producerInput, producerOptions, prepareCaptureRecord,
  sourceSnapshot, verifyCursorSource, anchor, sourceReason }
  from './capture-source.mjs';

function selectionAfter(client, cursor, selected) {
  if (client === 'codex') return {};
  const { ownSkillTurn } = selected.nextSelectionState;
  return { ownSkillTurn, awaitingUserBoundary: cursor.selection.awaitingUserBoundary && ownSkillTurn };
}

async function captureMessage(message, selectedUnitBound) {
  if (exceedsCaptureMessageLimit(selectedUnitBound)) fault('record_limit');
  const { id, role, occurredAt, totalUnits } = message.metadata;
  // Redacted text above Core's local input bound would be refused on dispatch.
  if (totalUnits > MAX_REDACTED_MESSAGE_UNITS) fault('record_limit');
  // One admission keeps the producer's message identity intact for legacy
  // UUID fences, including an ancestor captured in a different namespace.
  const parts = [];
  for (let start = 0; start < totalUnits;) {
    const part = await message.readPart({ start, maxUnits: 4000 });
    parts.push(part.text);
    start = part.end;
  }
  return { id, role, occurredAtMs: occurredAt === null ? null : Date.parse(occurredAt), content: parts.join('') };
}

export function advanceCapture(input) {
  return trackWorkLimits(input.identity, input.cursor, () => progress(input), input.operation);
}

export async function progress({ options, identity, context, opened, cursor, operation, bytes, dispatch }) {
  const { client, namespace } = options.authority;
  const projectId = namespace.projectId || null;
  if (cursor.blockedReason) return { status: 'blocked', reason: cursor.blockedReason };
  let selected, scan, scanEnd, advanced = false, cursorWriteFailed = false;
  const save = async next => {
    validateCursor(next, identity, client);
    try { await writeCursor(identity, next); }
    catch (error) { cursorWriteFailed = true; throw error; }
    Object.assign(cursor, next);
  };
  async function prove(binding, expected, end) {
    const fresh = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, fresh, cursor);
      await verifyRawRecordSource({ ...binding, source: fresh.source }, producerOptions(identity, operation), expected);
      return await anchor(identity, fresh, end);
    } finally { await fresh.close(); }
  }
  try {
    const { size: sourceEnd, revision } = await sourceSnapshot(opened);
    let dispatched = 0;
    for (let records = 0; records < 64 && dispatched < 32; records++) {
      operation.check();
      const pending = cursor.pending;
      if (pending?.state === 'blocked') return { status: 'blocked', reason: 'capture_refused' };
      if (pending?.nextEligibleAt > Date.now()) return { status: 'waiting', reason: pending.state };
      if (pending?.attempts >= 4 || pending?.projection.part.index > 0) fault('capture_refused');
      let range = pending?.projection.range;
      if (!range) {
        if (!scan) {
          const { limits, signal } = producerOptions(identity, operation);
          // Look one byte past the record budget only for a closing newline.
          scanEnd = Math.min(sourceEnd, cursor.offset + RECORD_LIMIT + 1);
          scan = scanRawRecordRanges({ source: opened.source, start: cursor.offset, end: scanEnd }, { limits, signal });
        }
        let next;
        try { next = await scan.next(); }
        catch (error) {
          if (error.code !== 'raw_source_incomplete') throw error;
          if (scanEnd - cursor.offset > RECORD_LIMIT) fault('record_limit');
          if (scanEnd < sourceEnd) return { status: 'waiting', reason: 'work_limit' };
          throw error;
        }
        if (next.done) return { status: advanced ? 'progress' : 'ready' };
        range = next.value;
      }
      if (range.start !== cursor.offset) fault('source_changed');
      const binding = producerInput(options, identity, context, opened.source, range,
        pending ? pending.projection.messageOrdinal : cursor.issuedOrdinal + 1, cursor.selection);
      try { selected = await prepareCaptureRecord(binding, producerOptions(identity, operation)); }
      catch (error) {
        if (sourceReason(error, bytes) !== 'producer_record_limit') throw error;
        selected = { disposition: 'over_limit', nextSelectionState: cursor.selection,
          sourceIdentity: await rawRecordSourceIdentity(binding, producerOptions(identity, operation)) };
        if ((await sourceSnapshot(opened)).revision !== revision) return { status: 'waiting', reason: 'work_limit' };
      }
      if (selected.disposition !== 'selected') {
        const overLimit = selected.disposition === 'over_limit';
        if (pending) {
          if (!overLimit || pending.projection.sourceIdentity !== selected.sourceIdentity) fault('source_changed');
          if (pending.state !== 'prepared') fault('record_limit');
        }
        const source = { ...cursor.source, anchor: await prove(binding, selected.sourceIdentity, range.end) };
        if (overLimit) {
          try { await noteRecordLimitSkip(identity, cursor, range.end); }
          catch { /* A diagnostics write failure must not stop capture. */ }
        }
        await save({ ...cursor, offset: range.end, pending: null, source, selection: selectionAfter(client, cursor, selected) });
        selected = undefined;
        advanced = true;
        if (range.end - range.start > RECORD_LIMIT && range.end === scanEnd) {
          await scan.return();
          scan = undefined;
        }
        continue;
      }
      const { message } = selected;
      const input = await captureMessage(message, selected.selectedUnitBound);
      const batch = pending ? await restoreRawBatch({ message, projectId, pending: { ...pending.projection,
        sessionId: context.sessionId, messageId: message.metadata.id, projectId, occurredAt: message.metadata.occurredAt } })
        : await planRawBatch({ message, projectId, position: { index: 0, start: 0 } });
      if (bytes.remaining < range.end - range.start + (client === 'codex' ? 65537 : 0) + 8192 ||
          operation.remaining() < 3000) return { status: 'waiting', reason: 'work_limit' };
      const { sessionId, messageId, projectId: _, occurredAt, ...projection } = batch.pending;
      const started = Math.max(Date.now(), pending?.lastAttemptAt ?? 0);
      await save({ ...cursor, issuedOrdinal: projection.messageOrdinal, pending: { projection,
        attempts: (pending?.attempts ?? 0) + 1, state: 'dispatched', lastAttemptAt: started, nextEligibleAt: started + 280000 } });
      // Source proof immediately before admission and again after completion.
      const expected = message.metadata.sourceIdentity;
      await prove(binding, expected, cursor.offset);
      const result = await dispatch({ client, sessionId: identity.wireSessionId, eventId: projection.eventId }, input, !!pending);
      dispatched++;
      if (result.status !== 'done') {
        if (result.status === 'busy') {
          await save({ ...cursor, pending: { projection, attempts: 0, state: 'prepared', lastAttemptAt: null, nextEligibleAt: null } });
        } else if (result.status === 'processing') {
          const closedAt = Math.max(Date.now(), started);
          await save({ ...cursor, pending: { ...cursor.pending, state: 'processing', nextEligibleAt: closedAt + 125000 } });
        } else fault(result.reason ?? 'capture_refused');
        return { status: 'waiting', reason: result.status };
      }
      const source = { ...cursor.source, anchor: await prove(binding, expected, range.end) };
      await save({ ...cursor, source, offset: range.end, pending: null, selection: selectionAfter(client, cursor, selected) });
      advanced = true;
      await message.close();
      selected = undefined;
      if (pending?.attempts) return { status: 'progress' };
    }
    return { status: 'waiting', reason: 'work_limit' };
  } catch (error) {
    // A failed cursor write may already have renamed the new cursor into place.
    if (cursorWriteFailed) return { status: 'blocked', reason: 'state_invalid' };
    let reason = sourceReason(error, bytes);
    try { operation.check(); } catch (stop) { reason = stop.reason; }
    if (['cancelled', 'work_limit'].includes(reason) && cursor.pending?.state === 'dispatched') {
      const nextEligibleAt = Math.max(Date.now(), cursor.pending.lastAttemptAt) + 125000;
      await save({ ...cursor, pending: { ...cursor.pending, state: 'uncertain', nextEligibleAt } });
    }
    if (['partial_record', 'cancelled', 'work_limit'].includes(reason)) return { status: 'waiting', reason };
    if (clearsOnce(reason)) await markClearOnceBlock(identity, cursor, reason);
    if (reasonsForCursor.has(reason)) await save({ ...cursor, blockedReason: reason, pending: cursor.pending &&
      { ...cursor.pending, state: cursor.pending.attempts ? 'blocked' : 'prepared' } });
    return { status: 'blocked', reason };
  } finally { await selected?.message?.close(); await scan?.return(); }
}
const reasonsForCursor = new Set(['state_invalid', 'authority_changed', 'source_changed', 'source_unavailable', 'record_limit', 'capture_refused']);

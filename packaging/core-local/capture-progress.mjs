import { previousVersions } from './capture-codex-qualification.mjs';
import { keyed, rawRecordSourceIdentity, verifyRawRecordSource } from '../../integrations/client/raw/message.mjs';
import { planRawBatch, restoreRawBatch } from '../../integrations/client/raw/planner.mjs';
import { scanRawRecordRanges } from '../../integrations/client/raw/bounds.mjs';
import { fault } from './capture-input.mjs';
import { restOfTurn } from './capture-look-ahead.mjs';
import { noteFormat, noteBlockCause, clearsOnce, markClearOnceBlock, noteRecordLimitSkip, validateCursor, writeCursor } from './capture-state.mjs';
import { MAX_REDACTED_MESSAGE_UNITS, RECORD_LIMIT, exceedsCaptureMessageLimit, openWorkerSource, producerInput, producerOptions, prepareCaptureRecord,
  sourceSize, verifyCursorSource, anchor, sourceReason }
  from './capture-source.mjs';

// A turn can hold hundreds of tool records, and the client waits for this hook. After 64
// records or 32 messages, go on for at most this long; a later event continues.
const CATCH_UP_MS = 5000;
// Records without a message are committed in groups. The byte bound keeps a group's
// second read well inside the read budget, so every run can move the cursor.
const GROUP = { records: 256, bytes: 1048576 };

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

// `allowed` is asked before every record. `goesOn` reads more and is asked before every message.
export async function advanceCapture({ options, identity, context, opened, cursor, operation, bytes, dispatch, allowed, goesOn = allowed, endedTurn }) {
  const { client, namespace } = options.authority;
  const projectId = namespace.projectId || null;
  if (cursor.blockedReason) return { status: 'blocked', reason: cursor.blockedReason };
  let unread = false, saved = false, ended = false;
  let selected, scan, scanEnd, advanced = false, cursorWriteFailed = false;
  // Inspected records without a message, after the cursor and not yet committed to it.
  let skipped = [];
  // Up to here, the turns may be saved, without the records that a program wrote into them.
  let looked = 0, apart = new Set();
  const position = () => skipped.at(-1) ?? cursor;
  const after = (selected, at = position()) => selected.user ? selected.unread === true : at.suppressReplies;
  const save = async (next, suppress = next.suppressReplies) => {
    if (suppress) next.suppressReplies = true;
    else delete next.suppressReplies;
    validateCursor(next, identity, client);
    try { await writeCursor(identity, next); }
    catch (error) { cursorWriteFailed = true; throw error; }
    if (!suppress) delete cursor.suppressReplies;
    Object.assign(cursor, next);
  };
  async function prove(records, end) {
    const fresh = await openWorkerSource(context, operation, bytes);
    try {
      await verifyCursorSource(identity, fresh, cursor);
      for (const { binding, sourceIdentity } of records) {
        await verifyRawRecordSource({ ...binding, source: fresh.source }, producerOptions(identity, operation), sourceIdentity);
      }
      return await anchor(identity, fresh, end);
    } finally { await fresh.close(); }
  }
  // What later messages depend on in a turn that is left out.
  async function past(marks) {
    let { selection, suppressReplies } = cursor, missed = false;
    for (const range of marks) {
      const binding = producerInput(options, identity, context, opened.source, range, cursor.issuedOrdinal + 1, selection);
      const selected = await prepareCaptureRecord(binding, producerOptions(identity, operation), false, undefined, { read: false });
      suppressReplies = after(selected, { suppressReplies });
      missed ||= selected.unread === true;
      selection = selectionAfter(client, { selection }, selected);
    }
    return { missed, next: { selection, suppressReplies } };
  }
  async function commitSkipped() {
    if (!skipped.length) return;
    const { offset, selection } = skipped.at(-1);
    const source = { ...cursor.source, anchor: await prove(skipped, offset) };
    await save({ ...cursor, offset, source, selection }, position().suppressReplies);
    unread ||= skipped.some(record => record.unread);
    skipped = [];
    advanced = true;
  }
  try {
    const sourceEnd = await sourceSize(opened);
    let dispatched = 0;
    const reserve = operation.remaining() - CATCH_UP_MS;
    for (let records = 0; (records < 64 && dispatched < 32) || operation.remaining() > reserve; records++) {
      operation.check();
      if (allowed && !await allowed()) return { status: 'disabled' };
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
          if (scanEnd - position().offset > RECORD_LIMIT) fault('record_limit');
          if (scanEnd < sourceEnd) break;
          throw error;
        }
        if (next.done) {
          await commitSkipped();
          ended = true;
          return { status: advanced ? 'progress' : 'ready' };
        }
        range = next.value;
      }
      if (range.start !== position().offset) fault('source_changed');
      if (!pending && range.start >= looked) {
        const turn = await restOfTurn({ client, file: opened.file, start: range.start, end: sourceEnd, endedTurn },
          producerOptions(identity, operation));
        // A later event saves a turn that is still going on. A turn that forgets or corrects a memory
        // repeats what should go, so none of it is saved. The cursor stays in front of it until
        // another turn follows, because the client can still add to it.
        if (turn.open || turn.out) {
          await commitSkipped();
          if (turn.last && !turn.whole) return { status: 'waiting', reason: 'partial_record' };
          if (turn.last) return { status: advanced ? 'progress' : 'ready' };
          const source = { ...cursor.source, anchor: await prove([], turn.end) }, { missed, next } = await past(turn.marks);
          await save({ ...cursor, offset: turn.end, source, ...next });
          unread ||= missed;
          advanced = true;
          await scan.return();
          scan = undefined;
          continue;
        }
        looked = turn.end;
        ({ apart } = turn);
      }
      const passed = !pending && apart.has(range.start);
      const binding = producerInput(options, identity, context, opened.source, range,
        pending ? pending.projection.messageOrdinal : cursor.issuedOrdinal + 1, position().selection);
      // Older pending messages committed the running version. Match the raw
      // bytes before restoring the original batch and proving it again.
      const restore = client === 'codex' && pending ? async (snapshot, raw) => {
        const matches = () => keyed(identity.key, 'source', snapshot).update(raw).digest('hex') === pending.projection.sourceIdentity;
        if (matches()) return;
        for await (const version of previousVersions(options.config)) {
          operation.check();
          // This one can name the right version. Try again when it can be read.
          if (version === undefined) fault('work_limit');
          snapshot.formatAuthority.qualifiedCreatorVersion = version;
          if (matches()) {
            binding.formatAuthority = snapshot.formatAuthority;
            return;
          }
        }
        fault('source_changed');
      } : undefined;
      selected = passed ? { disposition: 'excluded', sourceIdentity: await rawRecordSourceIdentity(binding, producerOptions(identity, operation)) }
        : await prepareCaptureRecord(binding, producerOptions(identity, operation), position().suppressReplies, restore);
      if (selected.disposition === 'excluded' && !pending) {
        skipped.push({ binding, unread: selected.unread, sourceIdentity: selected.sourceIdentity, offset: range.end,
          suppressReplies: after(selected), selection: passed ? position().selection : selectionAfter(client, position(), selected) });
        selected = undefined;
        if (skipped.length === GROUP.records || range.end - cursor.offset >= GROUP.bytes) await commitSkipped();
        continue;
      }
      await commitSkipped();
      if (selected.disposition !== 'selected') {
        const overLimit = selected.disposition === 'over_limit';
        if (pending) {
          if (!overLimit || pending.projection.sourceIdentity !== selected.sourceIdentity) fault('source_changed');
          if (pending.state !== 'prepared') fault('record_limit');
        }
        const source = { ...cursor.source, anchor: await prove([{ binding, sourceIdentity: selected.sourceIdentity }], range.end) };
        if (overLimit) {
          try { await noteRecordLimitSkip(identity, cursor, range.end); }
          catch { /* A diagnostics write failure must not stop capture. */ }
        }
        await save({ ...cursor, offset: range.end, pending: null, source, selection: selectionAfter(client, cursor, selected) }, after(selected));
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
      if (goesOn && !await goesOn()) return { status: 'disabled' };
      const started = Math.max(Date.now(), pending?.lastAttemptAt ?? 0);
      await save({ ...cursor, issuedOrdinal: projection.messageOrdinal, pending: { projection,
        attempts: (pending?.attempts ?? 0) + 1, state: 'dispatched', lastAttemptAt: started, nextEligibleAt: started + 280000 } });
      // Source proof immediately before admission and again after completion.
      const record = [{ binding, sourceIdentity: message.metadata.sourceIdentity }];
      await prove(record, cursor.offset);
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
      const source = { ...cursor.source, anchor: await prove(record, range.end) };
      await save({ ...cursor, source, offset: range.end, pending: null, selection: selectionAfter(client, cursor, selected) }, after(selected));
      advanced = saved = true;
      await message.close();
      selected = undefined;
    }
    await commitSkipped();
    return { status: 'waiting', reason: 'work_limit' };
  } catch (failure) {
    let error = failure;
    // The records before a failing one are inspected; commit them first, so that a block
    // names the failing record. Their own failure takes its place.
    if (skipped.length && !cursorWriteFailed && !['cancelled', 'work_limit'].includes(sourceReason(error, bytes))) {
      try { await commitSkipped(); } catch (earlier) { error = earlier; }
    }
    // A failed cursor write may already have renamed the new cursor into place.
    if (cursorWriteFailed) return { status: 'blocked', reason: 'state_invalid' };
    const reason = sourceReason(error, bytes);
    if (['cancelled', 'work_limit'].includes(reason) && cursor.pending?.state === 'dispatched') {
      const nextEligibleAt = Math.max(Date.now(), cursor.pending.lastAttemptAt) + 125000;
      await save({ ...cursor, pending: { ...cursor.pending, state: 'uncertain', nextEligibleAt } });
    }
    if (['partial_record', 'cancelled', 'work_limit'].includes(reason)) return { status: 'waiting', reason };
    if (clearsOnce(reason)) await markClearOnceBlock(identity, cursor, reason);
    if (client === 'codex' && reason === 'source_unavailable' && ['unsupported_format', 'raw_source_invalid'].includes(error.code))
      await noteBlockCause(identity, cursor, reason);
    if (reasonsForCursor.has(reason)) await save({ ...cursor, blockedReason: reason, pending: cursor.pending &&
      { ...cursor.pending, state: cursor.pending.attempts ? 'blocked' : 'prepared' } });
    return { status: 'blocked', reason };
  } finally {
    await selected?.message?.close();
    await scan?.return();
    // Only a run that got through to the end shows that everything can be read again.
    if (client === 'codex' && (unread || saved && ended)) await noteFormat(options.directory, unread).catch(() => {});
  }
}
const reasonsForCursor = new Set(['state_invalid', 'authority_changed', 'source_changed', 'source_unavailable', 'record_limit', 'capture_refused']);

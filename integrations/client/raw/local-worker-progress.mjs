import { createLocalCaptureTransport } from './local-transport.mjs';
import { prepareRawRecord, rawRecordSourceIdentity, verifyRawRecordSource } from './message.mjs';
import { planRawBatch, restoreRawBatch } from './planner.mjs';
import { scanRawRecordRanges } from './bounds.mjs';
import { classifyRawAcknowledgement } from './protocol.mjs';
import { fault, integer, summary } from './local-worker-input.mjs';
import { markRecordLimitBlock, noteRecordLimitSkip, validateCursor, writeCursor } from './local-worker-state.mjs';
import { RECORD_LIMIT, openWorkerSource, producerInput, producerOptions, sourceSize, verifyCursorSource, anchor, sourceReason,
  sourceSnapshot, delimitRecord } from './local-worker-source.mjs';

const clone = value => structuredClone(value);
const DISPATCH_LIMIT = 32;
const project = options => options.authority.namespace.projectId || null;
const projection = pending => {
  const { sessionId, messageId, projectId, occurredAt, ...opaque } = pending;
  return clone(opaque);
};
const preparedPending = pending => ({ projection:projection(pending),attempts:0,nextEligibleAt:null,lastAttemptAt:null,state:'prepared' });
const afterSelection = (options, cursor, selected) => options.authority.client === 'claude-code'
  ? { ownSkillTurn:selected.nextSelectionState.ownSkillTurn,
    awaitingUserBoundary:cursor.selection.awaitingUserBoundary && selected.nextSelectionState.ownSkillTurn } : {};
function timestamp(previous = 0) {
  const now = Math.max(previous ?? 0,Date.now());
  if (!integer(now) || !integer(now+280000)) fault('state_invalid');
  return now;
}

// Four full passes leave no room for three header checks and three anchors.
// Near the cap, reuse this much of the scan for the opaque identity only.
// Preparation and the independent fresh-file proof always read the source.
function scanPrefix(source, start, end) {
  const overhead = 3 * (65537 + 4096);
  if (end-start < RECORD_LIMIT-overhead) return;
  const prefix = Buffer.alloc(overhead);
  return { start, clear: () => prefix.fill(0),
    scanner: {
      async read(buffer, offset, length, position) {
        const result = await source.read(buffer,offset,length,position);
        if (position-start < prefix.length) buffer.copy(prefix,position-start,offset,offset+result.bytesRead);
        return result;
      },
    },
    replay: {
      read(buffer, offset, length, position) {
        const at = position-start;
        if (at >= prefix.length) return source.read(buffer,offset,length,position);
        return { bytesRead:prefix.copy(buffer,offset,at,at+length) };
      },
    },
  };
}

// The caller owns the per-session lock and source handle for this entire run.
export async function runProgress({ options,identity,context,opened,cursor,operation,bytes,skippedOverLimitRecords = 0 }) {
  const initialOffset = cursor.offset;
  const counts = { completedRecords:0,completedParts:0,dispatchedParts:0,savedParts:0,skippedParts:0,skippedOverLimitRecords };
  let scan, scanEnd, scanSnapshot, prefix, selected, binding, range, batch, recovery = false, persistenceFault = false, retried = false;
  const finish = (status,reason,remainingWork = false) => summary(status,reason,cursor,
    { ...counts,bytesAdvanced:cursor.offset-initialOffset,remainingWork });
  const persist = async next => {
    validateCursor(next,identity,options.authority.client);
    // A failed write may already have renamed/fsynced the new cursor. Never
    // overwrite that unknown durable outcome with our older in-memory state.
    try { await writeCursor(identity,next); }
    catch { persistenceFault = true; fault('state_invalid'); }
    Object.assign(cursor,next);
  };
  const block = async reason => {
    const next = clone(cursor); next.blockedReason = reason;
    if (next.pending?.attempts > 0) next.pending.state = 'blocked';
    if (reason === 'record_limit') {
      try { await markRecordLimitBlock(identity,cursor); }
      catch { return finish('blocked','state_invalid',true); }
    }
    await persist(next); return finish('blocked',reason,true);
  };
  const prove = async (expected, end, checkRevision = false) => {
    let fresh;
    try {
      operation.check(); fresh = await openWorkerSource(context,operation,bytes);
      await verifyCursorSource(identity,fresh,cursor);
      const revision = checkRevision ? (await sourceSnapshot(identity,fresh)).revision : null;
      await verifyRawRecordSource({ ...binding,source:fresh.source },producerOptions(identity,operation),expected);
      const result = end === cursor.offset ? cursor.source.anchor : await anchor(identity,fresh,end);
      if (checkRevision && (await sourceSnapshot(identity,fresh)).revision !== revision) fault('work_limit');
      operation.check(); return result;
    } finally { await fresh?.close(); }
  };
  const proofOverhead = (options.authority.client === 'codex' ? 65537 : 0)+8192;
  const availableProof = () => bytes.remaining >= range.end-range.start+proofOverhead;
  const advanceExcluded = async (sourceAnchor, selection) => {
    const next = clone(cursor);
    next.offset = range.end; next.source.anchor = sourceAnchor; next.selection = selection;
    await persist(next); counts.completedRecords++;
  };
  const waitForBudget = () => finish('waiting','work_limit',true);
  const blockAtRecordLimit = async () => {
    if ((await sourceSnapshot(identity,opened)).revision !== scanSnapshot.revision) return waitForBudget();
    operation.check(); return await block('record_limit');
  };
  // A fresh hook at the initial offset would repeat the same preflight reads.
  const outOfBudget = () => cursor.offset === initialOffset ? blockAtRecordLimit() : waitForBudget();
  try {
    if (cursor.blockedReason) return finish('blocked',cursor.blockedReason,true);
    while (counts.completedRecords < 64 && counts.dispatchedParts < DISPATCH_LIMIT) {
      operation.check();
      if (!selected) {
        if (cursor.pending) {
          recovery = cursor.pending.attempts > 0;
          if (cursor.pending.state === 'blocked') return finish('blocked',cursor.blockedReason ?? 'capture_refused',true);
          if (cursor.pending.attempts >= 4) return await block('recovery_exhausted');
          if (cursor.pending.nextEligibleAt !== null && Date.now() < cursor.pending.nextEligibleAt)
            return finish('waiting',cursor.pending.state === 'processing' ? 'processing' : 'uncertain',true);
          range = clone(cursor.pending.projection.range);
          binding = producerInput(options,identity,context,opened.source,range,cursor.pending.projection.messageOrdinal,cursor.selection);
          selected = await prepareRawRecord(binding,producerOptions(identity,operation));
          if (selected.disposition !== 'selected') fault('source_changed');
          const pending = { ...clone(cursor.pending.projection),sessionId:context.sessionId,messageId:selected.message.metadata.id,
            projectId:project(options),occurredAt:selected.message.metadata.occurredAt };
          batch = await restoreRawBatch({ message:selected.message,projectId:project(options),pending });
        } else {
          if (!scan) {
            scanSnapshot = await sourceSnapshot(identity,opened);
            scanEnd = cursor.offset+Math.min(scanSnapshot.size-cursor.offset,RECORD_LIMIT);
            const { limits,signal } = producerOptions(identity,operation);
            prefix?.clear();
            prefix = scanPrefix(opened.source,cursor.offset,scanEnd);
            scan = scanRawRecordRanges({ source:prefix?.scanner ?? opened.source,start:cursor.offset,end:scanEnd },{ limits,signal });
          }
          try {
            const record = await scan.next();
            if (record.done) break;
            range = record.value;
          } catch (error) {
            if (error.code !== 'raw_source_incomplete') throw error;
            scan = undefined;
            const { end,reason,overread } = await delimitRecord(opened,scanEnd,bytes);
            if (reason === 'work_limit') return await outOfBudget();
            if (reason === 'partial_record') return end-cursor.offset > RECORD_LIMIT
              ? await blockAtRecordLimit() : finish('waiting','partial_record',true);
            if (end-cursor.offset > RECORD_LIMIT) bytes.credit(overread);
            range = { start:cursor.offset,end };
          }
          if (range.start !== cursor.offset) fault('source_changed');
          binding = producerInput(options,identity,context,opened.source,range,cursor.issuedOrdinal+1,cursor.selection);
          if (range.end-range.start <= RECORD_LIMIT) {
            try { selected = await prepareRawRecord(binding,producerOptions(identity,operation)); }
            catch (error) {
              if (sourceReason(error,bytes) !== 'producer_record_limit') throw error;
              // Do not commit a replacement row after the failed parse.
              if ((await sourceSnapshot(identity,opened)).revision !== scanSnapshot.revision) return waitForBudget();
            }
          }
          if (!selected) {
            const next = clone(cursor);
            next.offset = range.end;
            // An opaque row may have started a Cairn skill turn.
            next.selection = options.authority.client === 'claude-code' ? { ownSkillTurn:true,awaitingUserBoundary:true } : {};
            try {
              const bounded = range.end-range.start <= RECORD_LIMIT;
              const source = bounded && prefix?.start === range.start ? prefix.replay : binding.source;
              const expected = await rawRecordSourceIdentity({ ...binding, source },producerOptions(identity,operation));
              if (bounded && (await sourceSnapshot(identity,opened)).revision !== scanSnapshot.revision) return waitForBudget();
              next.source.anchor = await prove(expected,range.end,true);
            } catch (error) {
              if (!bytes.exhausted) throw error;
              return await outOfBudget();
            }
            await persist(next); counts.completedRecords++;
            counts.skippedOverLimitRecords = await noteRecordLimitSkip(identity,cursor,counts.skippedOverLimitRecords);
            continue;
          }
          if (selected.disposition === 'excluded') {
            if (!availableProof()) return finish('waiting','work_limit',true);
            const sourceAnchor = await prove(selected.sourceIdentity,range.end);
            await advanceExcluded(sourceAnchor,afterSelection(options,cursor,selected));
            selected = undefined; continue;
          }
          batch = await planRawBatch({ message:selected.message,projectId:project(options),position:{ index:0,start:0 } });
          const next = clone(cursor); next.issuedOrdinal++; next.pending = preparedPending(batch.pending);
          await persist(next);
        }
      }
      if (!availableProof() || operation.remaining() < 3000) return finish('waiting','work_limit',true);
      operation.check();
      let response;
      for (let attempt = 0; attempt < 2; attempt++) {
        const startedAt = timestamp(cursor.pending.lastAttemptAt), dispatch = clone(cursor);
        // One bounded pre-delivery retry shares this durable attempt, so a
        // transient failure cannot consume the four recovery attempts faster.
        if (attempt === 0) dispatch.pending.attempts++;
        dispatch.pending.lastAttemptAt = startedAt;
        dispatch.pending.nextEligibleAt = startedAt+280000; dispatch.pending.state = 'dispatched';
        await persist(dispatch);
        try {
          operation.check();
          const remaining = operation.remaining();
          if (remaining < 3000) fault('work_limit');
          const transport = createLocalCaptureTransport({ ...options.transport,deadlineMs:remaining });
          counts.dispatchedParts++;
          response = await transport.capture(batch.body,{ signal:operation.signal });
          break;
        } catch (error) {
          const uncertain = error.uncertain === true;
          let reason = error.reason === 'cancelled' || error.reason === 'work_limit' ? error.reason : uncertain ? 'uncertain' : 'unavailable';
          let stopped = false;
          try { operation.check(); } catch (stop) { stopped = true; reason = stop.reason; }
          if (attempt === 0 && !retried && counts.dispatchedParts < DISPATCH_LIMIT && !uncertain && !stopped && !['cancelled','work_limit'].includes(reason) && operation.remaining() >= 3000) {
            retried = true; continue;
          }
          const next = clone(cursor);
          next.pending.state = uncertain ? 'uncertain' : 'unavailable';
          next.pending.nextEligibleAt = uncertain ? timestamp(next.pending.lastAttemptAt)+125000 : null;
          await persist(next);
          return finish(uncertain || ['cancelled','work_limit'].includes(reason) ? 'waiting' : 'blocked',reason,true);
        }
      }
      if (response.status === 409 && response.body.error === 'storage_busy') {
        // An explicit temporary refusal is not an uncertain dispatch or a
        // successful receipt. Keep the exact projection/ordinal ready for the
        // next hook; bounded privacy maintenance must not exhaust retry leases.
        const next = clone(cursor);
        next.pending = { ...next.pending,state:'prepared',attempts:0,lastAttemptAt:null,nextEligibleAt:null };
        await persist(next); return finish('waiting','processing',true);
      }
      const closedAt = timestamp(cursor.pending.lastAttemptAt), observed = clone(cursor);
      observed.pending.nextEligibleAt = closedAt+125000;
      await persist(observed);
      if (response.status === 202 || response.status === 200 && response.body.processing === true) {
        const next = clone(cursor); next.pending.state = 'processing'; await persist(next); return finish('waiting','processing',true);
      }
      if (response.status === 429) return await block('quota_reached');
      if (response.status !== 200) return await block(response.body.error === 'interpretation_incomplete' ? 'interpretation_incomplete'
        : ['capture_disabled','capture_evidence_closed','revision_conflict'].includes(response.body.error) ? 'authority_changed' : 'capture_refused');
      if (classifyRawAcknowledgement(response.status,response.body,batch.body).disposition !== 'complete') fault('uncertain');
      counts.savedParts += response.body.raw.parts.filter(part => part.saved).length;
      counts.skippedParts += response.body.raw.parts.filter(part => !part.saved).length;
      const final = batch.nextPosition === null;
      const sourceAnchor = await prove(selected.message.metadata.sourceIdentity,final ? range.end : cursor.offset), next = clone(cursor);
      if (final) {
        next.offset = range.end; next.source.anchor = sourceAnchor; next.selection = afterSelection(options,cursor,selected); next.pending = null;
      } else {
        batch = await planRawBatch({ message:selected.message,projectId:project(options),position:batch.nextPosition });
        next.pending = preparedPending(batch.pending);
      }
      await persist(next); counts.completedParts++;
      if (final) { counts.completedRecords++; await selected.message.close(); selected = undefined; }
      if (recovery) return finish('progress',null,cursor.pending !== null || cursor.offset < await sourceSize(opened));
    }
    const remaining = cursor.pending !== null || cursor.offset < await sourceSize(opened);
    return finish(remaining ? 'waiting' : counts.completedRecords || counts.completedParts ? 'progress' : 'ready',
      remaining ? 'work_limit' : cursor.selection.awaitingUserBoundary ? 'awaiting_user_boundary' : null,remaining);
  } catch (error) {
    if (persistenceFault) return finish('blocked','state_invalid',true);
    let reason = sourceReason(error,bytes);
    if (reason === 'producer_record_limit') reason = 'source_changed'; // Pending projection no longer reproducible.
    try { operation.check(); } catch (deadline) { reason = deadline.reason; }
    if (reason === 'work_limit' || reason === 'cancelled') {
      if (cursor.pending?.state === 'dispatched') {
        const next = clone(cursor); next.pending.state = 'uncertain'; await persist(next);
      }
      return finish('waiting',reason,true);
    }
    return await block(reason);
  } finally { await selected?.message?.close(); await scan?.return(); prefix?.clear(); }
}

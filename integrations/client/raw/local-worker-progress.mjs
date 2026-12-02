import { createLocalCaptureTransport } from './local-transport.mjs';
import { prepareRawRecord, rawRecordSourceIdentity, verifyRawRecordSource } from './message.mjs';
import { planRawBatch, restoreRawBatch } from './planner.mjs';
import { scanRawRecordRanges } from './bounds.mjs';
import { classifyRawAcknowledgement } from './protocol.mjs';
import { fault, integer, summary } from './local-worker-input.mjs';
import { validateCursor, writeCursor } from './local-worker-state.mjs';
import { RECORD_LIMIT, openWorkerSource, producerInput, producerOptions, sourceSize, verifyCursorSource, anchor, sourceReason,
  sourceSnapshot, delimitOversizedRecord } from './local-worker-source.mjs';

const clone = value => structuredClone(value);
const DISPATCH_LIMIT = 32;
const project = options => options.authority.namespace.projectId || null;
const projection = pending => {
  const { sessionId, messageId, projectId, occurredAt, ...opaque } = pending;
  return clone(opaque);
};
const preparedPending = pending => ({ projection:projection(pending),attempts:0,nextEligibleAt:null,lastAttemptAt:null,state:'prepared' });
const afterSelection = (options, cursor, selection) => options.authority.client === 'claude-code'
  ? { ownSkillTurn:selection.ownSkillTurn,awaitingUserBoundary:cursor.selection.awaitingUserBoundary && selection.ownSkillTurn } : {};
const overLimitRecord = (end,delimited,snapshot = null) => ({ end,delimited,proofAnchor:null,snapshot });
function timestamp(previous = 0) {
  const now = Math.max(previous ?? 0,Date.now());
  if (!integer(now) || !integer(now+280000)) fault('state_invalid');
  return now;
}

// The caller owns the per-session lock and source handle for this entire run.
export async function runProgress({ options,identity,context,opened,cursor,operation,bytes }) {
  const initialOffset = cursor.offset, counts = { completedRecords:0,completedParts:0,dispatchedParts:0,savedParts:0,skippedParts:0 };
  let scan, scanEnd, scanSnapshot, selected, binding, range, batch, recovery = false, persistenceFault = false, retried = false;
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
      next.recordLimitUpgradeHandled = true;
      if (next.overLimitRecord) next.overLimitRecord = null;
    }
    await persist(next); return finish('blocked',reason,true);
  };
  const prove = async (input, expected, end, revision = null) => {
    let fresh;
    try {
      operation.check(); fresh = await openWorkerSource(context,operation,bytes);
      await verifyCursorSource(identity,fresh,cursor);
      if (revision !== null && (await sourceSnapshot(identity,fresh)).revision !== revision) fault('work_limit');
      await verifyRawRecordSource({ ...input,source:fresh.source },producerOptions(identity,operation),expected);
      const result = end === cursor.offset ? cursor.source.anchor : await anchor(identity,fresh,end);
      if (revision !== null && (await sourceSnapshot(identity,fresh)).revision !== revision) fault('work_limit');
      operation.check(); return result;
    } finally { await fresh?.close(); }
  };
  const proofOverhead = (options.authority.client === 'codex' ? 65537 : 0)+8192;
  const availableProof = () => bytes.remaining >= range.end-range.start+proofOverhead;
  const advanceExcluded = async (end, sourceAnchor, selection, skippedOverLimit = false) => {
    const next = clone(cursor);
    next.offset = end; next.source.anchor = sourceAnchor; next.selection = afterSelection(options,cursor,selection);
    if (skippedOverLimit) {
      next.skippedOverLimitRecords = (next.skippedOverLimitRecords ?? 0)+1;
      next.overLimitRecord = null;
    }
    await persist(next); counts.completedRecords++;
  };
  const waitForRecord = async (record,reason) => {
    if (JSON.stringify(record) !== JSON.stringify(cursor.overLimitRecord)) await persist({ ...cursor,overLimitRecord:record });
    return finish('waiting',reason,true);
  };
  const skipOverLimit = async record => {
    if (!record.delimited) {
      const { end,reason } = await delimitOversizedRecord(opened,record.end,bytes);
      if (reason === 'partial_record' && end-cursor.offset > RECORD_LIMIT) return await block('record_limit');
      record = overLimitRecord(end,reason === null);
      if (reason) return await waitForRecord(record,reason);
    }
    const snapshot = await sourceSnapshot(identity,opened);
    if (snapshot.size < record.end) fault('source_changed');
    let proofAnchor = record.proofAnchor;
    if (record.snapshot && snapshot.revision !== record.snapshot.revision && snapshot.size <= record.snapshot.size) {
      // Recheck the limit if an already-delimited record could have been edited.
      if (record.end-cursor.offset <= RECORD_LIMIT) return await waitForRecord(null,'work_limit');
      proofAnchor = null;
    }
    // A record can exceed the entire hook budget. Retain only the anchor of
    // the prefix whose byte ranges have passed the regular source proof.
    if (proofAnchor && JSON.stringify(await anchor(identity,opened,proofAnchor.end)) !== JSON.stringify(proofAnchor))
      fault('source_changed');
    const start = proofAnchor?.end ?? cursor.offset;
    const length = Math.min(record.end-start,Math.floor((bytes.remaining-proofOverhead)/2));
    if (length <= 0) return await waitForRecord({ ...record,proofAnchor,snapshot },'work_limit');
    const end = start+length, final = end === record.end;
    const input = producerInput(options,identity,context,opened.source,{ start,end },cursor.issuedOrdinal+1,cursor.selection);
    const expected = await rawRecordSourceIdentity(input,producerOptions(identity,operation),final);
    proofAnchor = await prove(input,expected,end,snapshot.revision);
    if (!final) return await waitForRecord({ ...record,proofAnchor,snapshot },'work_limit');
    await advanceExcluded(end,proofAnchor,cursor.selection,true);
  };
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
          try { selected = await prepareRawRecord(binding,producerOptions(identity,operation)); }
          catch (error) { if (error.recordLimit) fault('source_changed'); throw error; }
          if (selected.disposition !== 'selected') fault('source_changed');
          const pending = { ...clone(cursor.pending.projection),sessionId:context.sessionId,messageId:selected.message.metadata.id,
            projectId:project(options),occurredAt:selected.message.metadata.occurredAt };
          batch = await restoreRawBatch({ message:selected.message,projectId:project(options),pending });
        } else {
          let oversized = cursor.overLimitRecord;
          if (!oversized) {
            if (!scan) {
              scanSnapshot = await sourceSnapshot(identity,opened);
              scanEnd = cursor.offset+Math.min(scanSnapshot.size-cursor.offset,RECORD_LIMIT);
              const { limits,signal } = producerOptions(identity,operation);
              scan = scanRawRecordRanges({ source:opened.source,start:cursor.offset,end:scanEnd },{ limits,signal });
            }
            let record;
            try { record = await scan.next(); }
            catch (error) {
              if (error.code !== 'raw_source_incomplete') throw error;
              if (scanEnd-cursor.offset >= RECORD_LIMIT) oversized = overLimitRecord(scanEnd,false);
              else {
                if (scanEnd >= await sourceSize(opened)) return finish('waiting','partial_record',true);
                scan = undefined; continue;
              }
            }
            if (record?.done) break;
            if (record) {
              range = record.value;
              if (range.start !== cursor.offset) fault('source_changed');
              if (range.end-range.start > RECORD_LIMIT) oversized = overLimitRecord(range.end,true);
              else {
                binding = producerInput(options,identity,context,opened.source,range,cursor.issuedOrdinal+1,cursor.selection);
                try {
                  selected = await prepareRawRecord(binding,producerOptions(identity,operation));
                  if (selected.disposition === 'selected')
                    batch = await planRawBatch({ message:selected.message,projectId:project(options),position:{ index:0,start:0 } });
                } catch (error) {
                  if (!error.recordLimit) throw error;
                  await selected?.message?.close(); selected = undefined;
                  if ((await sourceSnapshot(identity,opened)).revision !== scanSnapshot.revision) return finish('waiting','work_limit',true);
                  oversized = overLimitRecord(range.end,true,scanSnapshot);
                }
              }
            }
          }
          if (oversized) {
            await scan?.return(); scan = undefined;
            const waiting = await skipOverLimit(oversized);
            if (waiting) return waiting;
            continue;
          }
          if (selected.disposition === 'excluded') {
            if (!availableProof()) return finish('waiting','work_limit',true);
            const sourceAnchor = await prove(binding,selected.sourceIdentity,range.end);
            await advanceExcluded(range.end,sourceAnchor,selected.nextSelectionState);
            selected = undefined; continue;
          }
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
      const sourceAnchor = await prove(binding,selected.message.metadata.sourceIdentity,final ? range.end : cursor.offset), next = clone(cursor);
      if (final) {
        next.offset = range.end; next.source.anchor = sourceAnchor; next.selection = afterSelection(options,cursor,selected.nextSelectionState); next.pending = null;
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
    try { operation.check(); } catch (deadline) { reason = deadline.reason; }
    if (reason === 'work_limit' || reason === 'cancelled') {
      if (cursor.pending?.state === 'dispatched') {
        const next = clone(cursor); next.pending.state = 'uncertain'; await persist(next);
      }
      return finish('waiting',reason,true);
    }
    return await block(reason);
  } finally { await selected?.message?.close(); await scan?.return(); }
}

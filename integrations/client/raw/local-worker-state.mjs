import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { opendir } from 'node:fs/promises';
import { checkedPath, privateDirectory, privateRead, privateWrite } from '../private-state.mjs';
import { stateLock } from '../state-lock.mjs';
import { fault, exact, integer, digest, reasons, RECORD_LIMIT } from './local-worker-input.mjs';
import { ownData } from '../../../core/local-authority-input.mjs';
import { assertSessionRearm } from './local-rearm-state.mjs';

export const keyed = (key, purpose, value) => createHmac('sha256',key).update(JSON.stringify(['local-raw-worker-v1',purpose,value]));
export async function loadIdentity(options, context, operation) {
  try {
    operation.check(); await checkedPath(options.stateRoot,{ directory: true });
    const text = await privateRead(options.identityKeyPath); operation.check();
    if (!/^[a-f0-9]{64}\n?$/.test(text)) fault('key_invalid');
    const key = Buffer.from(text.trim(),'hex'), { authority } = options;
    const keyCommitment = keyed(key,'installation-key',null).digest('hex');
    const binding = [authority.storeId,authority.targetId,authority.namespace,authority.client,context.sessionId];
    const sessionKey = keyed(key,'session-state',binding).digest('hex');
    const wireSessionId = 'localv2_' + keyed(key,'wire-session',binding).digest('hex');
    const authorityCommitment = keyed(key,'authority',authority).digest('hex');
    const directory = join(options.stateRoot,'sessions');
    return { key,keyCommitment,sessionKey,wireSessionId,authorityCommitment,directory,stateRoot:options.stateRoot,
      claimPath: join(directory,sessionKey+'.claim.json'), cursorPath: join(directory,sessionKey+'.json'), lockPath: join(directory,sessionKey+'.lock') };
  } catch (error) { if (error?.reason === 'cancelled' || error?.reason === 'work_limit') throw error; fault('key_invalid'); }
}
export async function bindRoot(options, identity, initialize, operation) {
  try {
    await stateLock(join(options.stateRoot,'.root.lock'),async () => {
      operation.check(); const path = join(options.stateRoot,'root.json');
      let text = await privateRead(path,{ missing: true });
      if (text === undefined) {
        if (!initialize) fault('state_invalid');
        // A lost root cannot authorize adopting an established session tree,
        // especially after a different installation key changes every basename.
        if (await checkedPath(identity.directory,{ directory:true,missing:true })) {
          const directory = await opendir(identity.directory);
          try { if (await directory.read()) fault('state_invalid'); }
          finally { await directory.close(); }
        }
        await privateWrite(path,JSON.stringify({ version:'local-raw-state-v1',keyCommitment:identity.keyCommitment }),{ exclusive:true });
        text = await privateRead(path);
      }
      const root = exact(JSON.parse(text),['version','keyCommitment']);
      if (root.version !== 'local-raw-state-v1' || root.keyCommitment !== identity.keyCommitment) fault('key_invalid');
      if (initialize) await privateDirectory(identity.directory);
      else await checkedPath(identity.directory,{ directory:true });
      operation.check();
    });
  } catch (error) {
    if (error.message === 'state_busy') fault('state_busy');
    if (['state_invalid','key_invalid','cancelled','work_limit'].includes(error.reason)) throw error;
    fault('state_invalid');
  }
}
function validProjection(value, cursor) {
  const p = exact(value,['version','profile','client','wireSessionId','generation','epoch','range','messageOrdinal','role',
    'sourceIdentity','contentIdentity','totalUnits','totalBytes','part','eventId']);
  const range = exact(p.range,['start','end']), part = exact(p.part,['index','start','end']);
  if (p.version !== 1 || p.profile !== 'raw-producer-v1' || !['claude-code','codex'].includes(p.client) ||
      p.wireSessionId !== cursor.wireSessionId || p.epoch !== 0 || typeof p.generation !== 'string' ||
      !/^(?:initial|[a-f0-9-]{36}|legacy-[a-f0-9]{64})$/.test(p.generation) ||
      !integer(p.messageOrdinal,1) || p.messageOrdinal !== cursor.issuedOrdinal || !['user','assistant'].includes(p.role) ||
      !digest(p.sourceIdentity) || !digest(p.contentIdentity) || !digest(p.eventId) || !integer(p.totalUnits,1) || !integer(p.totalBytes,1) ||
      range.start !== cursor.offset || !integer(range.end,range.start+1) || range.end-range.start > RECORD_LIMIT ||
      !integer(part.index) || !integer(part.start) || !integer(part.end,part.start+1) || part.end > p.totalUnits ||
      part.end-part.start > 4000 || (part.index === 0 ? part.start !== 0 : part.start === 0)) fault('state_invalid');
}
export function validateCursor(value, identity, client) {
  const fields = ['version','sessionKey','wireSessionId','authorityCommitment','epoch','offset','issuedOrdinal','source','selection','pending','blockedReason'];
  const data = ownData(value,[...fields,'rearmRevision']);
  const cursor = exact(data,[...fields,...(Object.hasOwn(data,'rearmRevision') ? ['rearmRevision'] : [])]);
  if (Object.hasOwn(cursor,'rearmRevision') && !integer(cursor.rearmRevision,1)) fault('state_invalid');
  const source = exact(cursor.source,['identity','anchor']), anchor = exact(source.anchor,['start','end','commitment']);
  if (cursor.version !== 'local-raw-cursor-v1' || cursor.sessionKey !== identity.sessionKey || cursor.wireSessionId !== identity.wireSessionId ||
      cursor.epoch !== 0 || !integer(cursor.offset) || !integer(cursor.issuedOrdinal) || !digest(cursor.authorityCommitment) ||
      !digest(source.identity) || !digest(anchor.commitment) || anchor.end !== cursor.offset || anchor.start !== Math.max(0,cursor.offset-4096) ||
      cursor.blockedReason !== null && !reasons.includes(cursor.blockedReason)) fault('state_invalid');
  // Historical Codex beginning cursors (including pending dispatches) must
  // never import old turns. Preserve their identity and refuse before recovery.
  if (client === 'codex' && cursor.offset === 0) fault('codex_boundary_required');
  if (cursor.authorityCommitment !== identity.authorityCommitment) fault('authority_changed');
  const selection = exact(cursor.selection,client === 'claude-code' ? ['ownSkillTurn','awaitingUserBoundary'] : []);
  if (client === 'claude-code' && (typeof selection.ownSkillTurn !== 'boolean' || typeof selection.awaitingUserBoundary !== 'boolean')) fault('state_invalid');
  if (cursor.pending !== null) {
    const pending = exact(cursor.pending,['projection','attempts','nextEligibleAt','lastAttemptAt','state']);
    validProjection(pending.projection,cursor);
    if (pending.projection.client !== client || !integer(pending.attempts) || pending.attempts > 4 ||
        !['prepared','dispatched','processing','uncertain','unavailable','blocked'].includes(pending.state) ||
        ![pending.nextEligibleAt,pending.lastAttemptAt].every(time => time === null || integer(time)) ||
        pending.attempts === 0 && (pending.state !== 'prepared' || pending.nextEligibleAt !== null || pending.lastAttemptAt !== null) ||
        pending.attempts > 0 && pending.lastAttemptAt === null) fault('state_invalid');
    if (pending.attempts > 0) {
      const eligible = pending.nextEligibleAt !== null && pending.nextEligibleAt-pending.lastAttemptAt >= 125000;
      if (pending.state === 'prepared' || (pending.state === 'blocked') !== (cursor.blockedReason !== null) ||
          pending.state === 'unavailable' && pending.nextEligibleAt !== null ||
          ['dispatched','processing','uncertain'].includes(pending.state) && !eligible ||
          pending.state === 'blocked' && pending.nextEligibleAt !== null && !eligible) fault('state_invalid');
    }
  }
  return cursor;
}
export async function readSession(identity, client, rearming = false) {
  try {
    const claimText = await privateRead(identity.claimPath,{ missing:true }), cursorText = await privateRead(identity.cursorPath,{ missing:true });
    if (claimText === undefined && cursorText === undefined) { if (!rearming) await assertSessionRearm(identity,null); return null; }
    if (claimText === undefined || cursorText === undefined) fault('state_invalid');
    const claim = exact(JSON.parse(claimText),['version','sessionKey','wireSessionId','keyCommitment']);
    if (claim.version !== 'local-raw-claim-v1' || claim.sessionKey !== identity.sessionKey ||
        claim.wireSessionId !== identity.wireSessionId || claim.keyCommitment !== identity.keyCommitment) fault('state_invalid');
    const cursor = validateCursor(JSON.parse(cursorText),identity,client);
    if (!rearming) await assertSessionRearm(identity,cursor);
    return cursor;
  } catch (error) { if (['authority_changed','codex_boundary_required'].includes(error.reason)) throw error; fault('state_invalid'); }
}
export async function writeCursor(identity, cursor) {
  const text = JSON.stringify(cursor);
  if (Buffer.byteLength(text) >= 65536) fault('state_invalid');
  await privateWrite(identity.cursorPath,text);
}

// The core-local worker uses the same paths and formats after cutover.
const recordLimitBlockPath = identity => join(identity.directory,identity.sessionKey+'.record-limit-block');
const recordLimitPosition = (identity, cursor) => keyed(identity.key,'record-limit-block',
  [cursor.source.identity,cursor.source.anchor.commitment,cursor.offset,cursor.rearmRevision ?? 0]).digest('hex');
const recordLimitCountPath = identity => join(identity.directory,identity.sessionKey+'.record-limit.json');

export async function clearLegacyRecordLimitBlock(identity, cursor) {
  // Attempted dispatches can still have a durable result to recover.
  if (cursor.blockedReason === 'record_limit' && !cursor.pending?.attempts &&
      await privateRead(recordLimitBlockPath(identity),{ missing:true }) !== recordLimitPosition(identity,cursor)) {
    const next = { ...cursor,blockedReason:null };
    await writeCursor(identity,next);
    return next;
  }
  return cursor;
}

export async function markRecordLimitBlock(identity, cursor) {
  await privateWrite(recordLimitBlockPath(identity),recordLimitPosition(identity,cursor));
}

export async function readRecordLimitCount(identity, cursor) {
  try {
    const text = await privateRead(recordLimitCountPath(identity),{ missing:true });
    if (text === undefined) return 0;
    const previous = JSON.parse(text);
    if (previous?.sourceIdentity !== cursor.source.identity || previous.rearmRevision !== (cursor.rearmRevision ?? 0) ||
        !integer(previous.skippedOverLimitRecords,1) || !integer(previous.throughOffset,1)) return 0;
    // Older workers could count a skip before publishing its cursor.
    const { skippedOverLimitRecords,throughOffset } = previous;
    return throughOffset > cursor.offset ? skippedOverLimitRecords-1 : skippedOverLimitRecords;
  } catch { return 0; }
}

export async function noteRecordLimitSkip(identity, cursor, count) {
  const skippedOverLimitRecords = Math.min(count+1,Number.MAX_SAFE_INTEGER);
  try {
    await privateWrite(recordLimitCountPath(identity),JSON.stringify({ skippedOverLimitRecords,throughOffset:cursor.offset,
      sourceIdentity:cursor.source.identity,rearmRevision:cursor.rearmRevision ?? 0 })+'\n');
    return skippedOverLimitRecords;
  } catch { return count; }
}

export async function initializeSession(identity, cursor) {
  await privateWrite(identity.claimPath,JSON.stringify({ version:'local-raw-claim-v1',sessionKey:identity.sessionKey,
    wireSessionId:identity.wireSessionId,keyCommitment:identity.keyCommitment }),{ exclusive:true });
  const claim = exact(JSON.parse(await privateRead(identity.claimPath)),['version','sessionKey','wireSessionId','keyCommitment']);
  if (claim.version !== 'local-raw-claim-v1' || claim.sessionKey !== identity.sessionKey ||
      claim.wireSessionId !== identity.wireSessionId || claim.keyCommitment !== identity.keyCommitment) fault('state_invalid');
  await writeCursor(identity,cursor);
}

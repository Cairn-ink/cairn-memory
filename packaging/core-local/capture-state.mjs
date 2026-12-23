import { PARSER_REVISION } from '../../integrations/codex/parser.mjs';
import { Buffer } from 'node:buffer';
// Pinned cursor and claim format. Both native generations share its identity.
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { opendir } from 'node:fs/promises';
import { checkedPath, privateDirectory, privateRead, privateRemove, privateWrite } from '../../integrations/client/private-state.mjs';
import { captureLock } from './capture-lock.mjs';
import { fault, exact, integer, digest, reasons } from './capture-input.mjs';
import { ownData } from '../../core/local-authority-input.mjs';
import { assertSessionRearm } from '../../integrations/client/raw/local-rearm-state.mjs';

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
    return { client: authority.client,key,keyCommitment,sessionKey,wireSessionId,authorityCommitment,directory,stateRoot:options.stateRoot,
      claimPath: join(directory,sessionKey+'.claim.json'), cursorPath: join(directory,sessionKey+'.json'), lockPath: join(directory,sessionKey+'.lock') };
  } catch (error) { if (error?.reason === 'cancelled' || error?.reason === 'work_limit') throw error; fault('key_invalid'); }
}
export async function bindRoot(options, identity, initialize, operation) {
  try {
    await captureLock(join(options.stateRoot,'.root.lock'),async () => {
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
      range.start !== cursor.offset || !integer(range.end,range.start+1) || range.end-range.start > 33554432 ||
      !integer(part.index) || !integer(part.start) || !integer(part.end,part.start+1) || part.end > p.totalUnits ||
      part.end-part.start > 4000 || (part.index === 0 ? part.start !== 0 : part.start === 0)) fault('state_invalid');
}
export function validateCursor(value, identity, client) {
  const fields = ['version','sessionKey','wireSessionId','authorityCommitment','epoch','offset','issuedOrdinal','source','selection','pending','blockedReason'];
  const optional = client === 'codex' ? ['rearmRevision','suppressReplies'] : ['rearmRevision'];
  const data = ownData(value,[...fields,...optional]);
  const cursor = exact(data,[...fields,...optional.filter(key => Object.hasOwn(data,key))]);
  if (Object.hasOwn(cursor,'suppressReplies') && cursor.suppressReplies !== true) fault('state_invalid');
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
// Blocks that older workers persisted for a whole session and that this worker
// re-evaluates once. The record_limit file name and label are shared with the
// legacy engine's worker; keep them byte-identical.
const clearOnceBlocks = new Map([
  ['record_limit', { suffix: '.record-limit-block', label: 'record-limit-block' }],
  ['source_unavailable', { suffix: '.source-unavailable-block', label: 'source-unavailable-block' }],
]);
export const clearsOnce = reason => clearOnceBlocks.has(reason);
const blockMarkerPath = (identity, reason) => join(identity.directory, identity.sessionKey + clearOnceBlocks.get(reason).suffix);
const blockPosition = (identity, cursor, reason) => keyed(identity.key, clearOnceBlocks.get(reason).label,
  [cursor.source.identity, cursor.source.anchor.commitment, cursor.offset, cursor.rearmRevision ?? 0,
    ...(reason === 'source_unavailable' && identity.client !== 'claude-code' ? [PARSER_REVISION] : [])]).digest('hex');

export async function markClearOnceBlock(identity, cursor, reason) {
  // Publish this before the block so future readers know this worker checked it.
  await privateWrite(blockMarkerPath(identity, reason), blockPosition(identity, cursor, reason));
}

// Whether this worker still has to look at a block again. Undefined: it never does.
// Old workers store any attempted dispatch as a blocked pending entry.
// A prepared entry has no recorded dispatch to reconcile.
async function triesAgain(identity, cursor) {
  const reason = cursor.blockedReason;
  if (!clearsOnce(reason) || cursor.pending && cursor.pending.state !== 'prepared') return undefined;
  return await privateRead(blockMarkerPath(identity, reason), { missing: true }) !== blockPosition(identity, cursor, reason);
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
    if (!rearming) {
      await assertSessionRearm(identity,cursor);
      if (await triesAgain(identity, cursor)) {
        cursor.blockedReason = null;
        await writeCursor(identity,cursor);
      }
    }
    return cursor;
  } catch (error) { if (['authority_changed','codex_boundary_required'].includes(error.reason)) throw error; fault('state_invalid'); }
}
export async function writeCursor(identity, cursor) {
  const text = JSON.stringify(cursor);
  if (Buffer.byteLength(text) >= 65536) fault('state_invalid');
  await privateWrite(identity.cursorPath,text);
}
export async function noteRecordLimitSkip(identity, cursor, end) {
  const path = join(identity.directory, identity.sessionKey + '.record-limit.json');
  const text = await privateRead(path, { missing: true }).catch(error => {
    if (error.message !== 'state_too_large') throw error;
  });
  let previous;
  if (text !== undefined) {
    try { previous = JSON.parse(text); }
    catch { /* A corrupt diagnostic starts this session's count over. */ }
  }
  const sourceIdentity = cursor.source.identity, rearmRevision = cursor.rearmRevision ?? 0;
  const sameSource = previous?.sourceIdentity === sourceIdentity && previous.rearmRevision === rearmRevision;
  const count = sameSource && integer(previous.skippedOverLimitRecords, 1) && integer(previous.throughOffset, 1)
    ? previous.skippedOverLimitRecords - Number(previous.throughOffset > cursor.offset) : 0;
  // Publish before the cursor. If its write was interrupted, replace the
  // uncommitted increment on replay instead of counting the record twice.
  await privateWrite(path, JSON.stringify({ skippedOverLimitRecords: count + 1, throughOffset: end, sourceIdentity, rearmRevision }) + '\n');
}
export async function refuseCapture(identity, cursor, reason = 'capture_refused', initial = false) {
  if (clearsOnce(reason)) await markClearOnceBlock(identity, cursor, reason);
  await noteBlockCause(identity, cursor, reason);
  cursor.blockedReason = reason;
  if (cursor.pending) cursor.pending.state = cursor.pending.attempts ? 'blocked' : 'prepared';
  if (initial) await initializeSession(identity, cursor);
  else await writeCursor(identity, cursor);
  return { status: 'blocked', reason: cursor.blockedReason };
}
// A conversation that was refused before it had a transcript has no cursor yet.
const refusalPath = identity => join(identity.directory, identity.sessionKey + '.refused');
export const refusedBefore = async identity => await privateRead(refusalPath(identity), { missing: true }) !== undefined;
export async function noteRefusal(identity) {
  if (!await refusedBefore(identity)) await privateWrite(refusalPath(identity), '1');
  return { status: 'blocked', reason: 'capture_refused' };
}
export async function initializeSession(identity, cursor) {
  await privateWrite(identity.claimPath,JSON.stringify({ version:'local-raw-claim-v1',sessionKey:identity.sessionKey,
    wireSessionId:identity.wireSessionId,keyCommitment:identity.keyCommitment }),{ exclusive:true });
  const claim = exact(JSON.parse(await privateRead(identity.claimPath)),['version','sessionKey','wireSessionId','keyCommitment']);
  if (claim.version !== 'local-raw-claim-v1' || claim.sessionKey !== identity.sessionKey ||
      claim.wireSessionId !== identity.wireSessionId || claim.keyCommitment !== identity.keyCommitment) fault('state_invalid');
  await writeCursor(identity,cursor);
}

const day = 86400000;
const formatPath = directory => join(directory, 'format-skips.json');
async function formatCount(directory) {
  const value = JSON.parse(await privateRead(formatPath(directory)));
  const age = Date.now() - value.at;
  return value.version === 1 && value.revision === PARSER_REVISION && integer(value.count, 1) &&
    integer(value.at) && age >= 0 && age < 7 * day ? value.count : 0;
}
export async function noteFormat(directory, unread) {
  if (!unread) return privateRemove(formatPath(directory));
  const count = await formatCount(directory).catch(() => 0) + 1;
  await privateWrite(formatPath(directory), JSON.stringify({ version: 1, revision: PARSER_REVISION, count, at: Date.now() }));
}

// Dispatch and I/O failures can share the same reasons as hook and parser refusals.
const causePath = identity => join(identity.directory, identity.sessionKey + '.block-cause');
// A format that this version could not read says nothing about a later version.
const cause = (identity, cursor, reason) => keyed(identity.key, 'block-cause',
  [reason, cursor.source.identity, cursor.offset, cursor.rearmRevision ?? 0,
    ...(reason === 'source_unavailable' ? [PARSER_REVISION] : [])]).digest('hex');
export async function noteBlockCause(identity, cursor, reason) {
  await privateWrite(causePath(identity), cause(identity, cursor, reason)).catch(() => {});
}

export async function codexDiagnostics(directory) {
  const counts = { skips: await formatCount(directory).catch(() => 0), format: 0, refused: 0, stopped: 0 };
  const root = join(directory, '..'), state = join(root, 'state'), sessions = join(state, 'sessions');
  let key;
  try {
    for (const path of [root, state, sessions]) await checkedPath(path, { directory: true });
    key = Buffer.from((await privateRead(join(root, 'identity.key'))).trim(), 'hex');
    if (key.length !== 32) return counts;
    for await (const { name } of await opendir(sessions)) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      try {
        const path = join(sessions, name), age = Date.now() - (await checkedPath(path)).mtimeMs;
        if (age < 0 || age > 30 * day) continue;
        const cursor = JSON.parse(await privateRead(path)), reason = cursor.blockedReason;
        if (!reason || cursor.sessionKey !== name.slice(0, -5)) continue;
        const identity = { directory: sessions, key, sessionKey: cursor.sessionKey, client: 'codex' };
        const clears = await triesAgain(identity, cursor);
        // The next hook tries this one again.
        if (clears === true) continue;
        const known = await privateRead(causePath(identity), { missing: true }) === cause(identity, cursor, reason);
        if (known && reason === 'capture_refused') counts.refused++;
        else if (known && reason === 'source_unavailable' && clears === false) counts.format++;
        else counts.stopped++;
      } catch { /* Skip unreadable sessions. */ }
    }
  } catch { /* Status is best effort. */ }
  finally { key?.fill(0); }
  return counts;
}

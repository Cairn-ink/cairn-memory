import { Buffer } from 'node:buffer';
import { openLocalSource } from '../../integrations/client/raw/local-source-open.mjs';
import { checkCodexHeader, codexPolicy } from '../../integrations/client/raw/codex.mjs';
import { claudePolicy, selectClaude } from '../../integrations/client/raw/claude.mjs';
import { budget, refuse, settings, sourceReader } from '../../integrations/client/raw/bounds.mjs';
import { parseRecord } from '../../integrations/client/raw/json-stream.mjs';
import { keyed as rawKeyed, prepareRawRecord } from '../../integrations/client/raw/message.mjs';
import { SCRATCH_BUFFER_BYTES } from '../../integrations/client/raw/scratch.mjs';
import { selection } from '../../integrations/client/raw/selection.mjs';
import { keyed } from './capture-state.mjs';
import { fault } from './capture-input.mjs';

export const RECORD_LIMIT = 33554432, READ_LIMIT = 134217728;
const MESSAGE_LIMIT = 20_000;
const REDACTION_GROWTH_FACTOR = 1.25;
export const MAX_REDACTED_MESSAGE_UNITS = Math.floor(MESSAGE_LIMIT * REDACTION_GROWTH_FACTOR);
export const exceedsCaptureMessageLimit = units => units > MESSAGE_LIMIT;

export function sourceBudget(operation) {
  let consumed = 0, exhausted = false;
  return { get consumed() { return consumed; }, get remaining() { return READ_LIMIT-consumed; }, get exhausted() { return exhausted; },
    reader(file) {
      return { async read(buffer,offset,length,position) {
        operation.check();
        if (length > READ_LIMIT-consumed) { exhausted = true; fault('work_limit'); }
        const result = await file.read(buffer,offset,length,position); consumed += result.bytesRead; operation.check(); return result;
      } };
    },
  };
}
export async function openWorkerSource(context, operation, bytes) {
  let file;
  try {
    operation.check(); file = await openLocalSource(context.sourcePath); operation.check();
    // One event reads the conversation several times, always on the same disk.
    const { dev } = await file.stat({ bigint: true });
    if ((bytes.device ??= dev) !== dev) fault('source_changed');
    return { file, disk: context.disk, source: bytes.reader(file), close: () => file.close() };
  } catch (error) {
    await file?.close();
    if (error.reason) throw error;
    fault(!['linux','darwin'].includes(process.platform) ? 'platform_unavailable' : 'source_unavailable');
  }
}
export function producerOptions(identity, operation) {
  return { identityKey:identity.key, signal:operation.signal,
    limits:{ deadlineMs:Math.max(1,operation.remaining()-2000) } };
}
export function producerInput(options, identity, context, source, range, ordinal, selection) {
  return { source,range,client:options.authority.client,sessionId:context.sessionId,wireSessionId:identity.wireSessionId,
    generation:options.authority.expectedNamespaceGeneration,epoch:0,messageOrdinal:ordinal,
    selectionState:options.authority.client === 'claude-code' ? { ownSkillTurn:selection.ownSkillTurn,pluginRoot:context.pluginRoot } : {},
    formatAuthority:context.formatAuthority };
}

// The raw selector uses positional UTF-16LE scratch. Keep records that might
// be skipped in bounded in-memory buffers.
function memoryScratch(state) {
  const files = new Set();
  let total = 0;
  return {
    async create() {
      state.check();
      if (files.size >= 2) refuse('raw_source_resource_limit');
      const chunks = [];
      let size = 0;
      const file = {
        get units() { return size / 2; },
        async append(bytes) {
          if (total + bytes.length > state.limits.scratchByteLimit) refuse('raw_source_resource_limit');
          for (let at = 0; at < bytes.length;) {
            state.check();
            const index = Math.floor(size / SCRATCH_BUFFER_BYTES), offset = size % SCRATCH_BUFFER_BYTES;
            const chunk = chunks[index] ??= Buffer.alloc(SCRATCH_BUFFER_BYTES);
            const length = bytes.copy(chunk, offset, at);
            size += length;
            total += length;
            at += length;
          }
        },
        text: text => file.append(Buffer.from(text, 'utf16le')),
        async bytes(start, end) {
          const output = Buffer.alloc(end - start);
          for (let at = start; at < end;) {
            state.check();
            const offset = at % SCRATCH_BUFFER_BYTES;
            at += chunks[Math.floor(at / SCRATCH_BUFFER_BYTES)].copy(output, at - start, offset);
          }
          return output;
        },
        async copyTo(output, start = 0, end = size / 2) {
          for (let at = start * 2; at < end * 2;) {
            const next = Math.min(end * 2, at + SCRATCH_BUFFER_BYTES);
            await output.append(await file.bytes(at, next));
            at = next;
          }
        },
        async remove() {
          for (const chunk of chunks) chunk.fill(0);
          chunks.length = 0;
          total -= size;
          size = 0;
          files.delete(file);
        },
      };
      files.add(file);
      return file;
    },
    async close() { for (const file of files) await file.remove(); },
  };
}

// With `read: false`, the message is not opened: its text would go through a file in the temporary folder.
export async function prepareCaptureRecord(input, options, suppressReplies = false, restore, { read: opens = true } = {}) {
  const { source, range, ...rest } = input;
  const length = range.end - range.start;
  const claude = input.client === 'claude-code', overBytes = length > RECORD_LIMIT;
  const binding = { range: { start: range.start, end: range.end }, ...rest };
  if (!claude) {
    const { format, sessionId, creatorVersion, qualifiedCreatorVersion } = binding.formatAuthority;
    binding.formatAuthority = { format, sessionId, creatorVersion, qualifiedCreatorVersion };
  }
  // The whole record is in memory here, so its keys and numbers are only counted.
  let metadata = 0;
  const state = { ...budget(settings(options.limits), options.signal), metadata(bytes) { metadata += bytes; } };
  const read = sourceReader(source, state), raw = Buffer.alloc(length), owner = memoryScratch(state);
  try {
    if (!claude) await checkCodexHeader(read, binding, state);
    for (let at = 0; at < length;) {
      const bytes = await read(range.start + at, Math.min(state.limits.bufferBytes, length - at));
      at += bytes.copy(raw, at);
    }
    if (raw.indexOf(10) !== length - 1) fault('source_changed');
    // This can change the binding, which counts, too.
    if (restore) await restore(binding, raw);
    state.metadata(Buffer.byteLength(JSON.stringify(binding)));

    // The full range remains committed below. The parser only needs the JSON
    // body and its newline, which can be separated by megabytes of whitespace.
    let bodyEnd = length - 1;
    while (bodyEnd > 0) {
      const byte = raw[bodyEnd - 1];
      if (byte !== 9 && byte !== 13 && byte !== 32) break;
      bodyEnd--;
    }
    const policy = claude ? claudePolicy() : codexPolicy({ allowUnread: true, frozen: restore !== undefined });
    const selector = selection(owner, binding, state, policy);
    await selector.init();
    let result, view, opaque = overBytes;
    try {
      await parseRecord(async (start, size) => {
        state.check();
        const offset = start - range.start;
        return offset === bodyEnd ? raw.subarray(length - 1) : raw.subarray(offset, Math.min(bodyEnd, offset + size));
      }, { start: range.start, end: range.start + bodyEnd + 1 }, state, selector.visitor);
      view = await selector.finish();
      result = claude ? await selectClaude(view, binding, state) : policy.select(view, binding);
    } catch (error) {
      // A record that is nested too deeply can never be read. When it is the time that ran out, this check refuses.
      if (error.code === 'raw_source_resource_limit') {
        state.check();
        opaque = true;
      }
      if (!opaque || !['raw_source_invalid', 'raw_source_resource_limit', 'unsupported_format'].includes(error.code)) throw error;
      // An opaque, delimited record supplies no selection transition.
      result = { nextSelectionState: claude ? { ownSkillTurn: input.selectionState.ownSkillTurn } : {} };
    }

    const transition = !claude && result.role === 'user' ? { user: true, ...(result.unread && { unread: true }) }
      : result.unread ? { unread: true } : {};
    if (suppressReplies && result.role === 'assistant') result.reason = 'non_conversation';
    const selectedUnits = view?.file.units;
    // The producer below counts the same and refuses such a message each time.
    const overLimit = opaque || !result.reason && (exceedsCaptureMessageLimit(selectedUnits) || metadata > state.limits.metadataByteLimit);
    if (overLimit || result.reason || !opens) {
      // Use the producer's canonical source commitment for the fresh-file proof.
      const sourceIdentity = rawKeyed(options.identityKey, 'source', binding).update(raw).digest('hex');
      return { disposition: overLimit ? 'over_limit' : 'excluded', sourceIdentity,
        nextSelectionState: result.nextSelectionState, ...transition };
    }

    // Feed the checked bytes to the normal producer so a transcript rewrite
    // between the two passes cannot spill an oversized message to disk.
    await owner.close();
    const snapshot = { read(buffer, offset, size, position) {
      if (position < range.start || position + size > range.end) return source.read(buffer, offset, size, position);
      const start = position - range.start;
      return { bytesRead: raw.copy(buffer, offset, start, start + size) };
    } };
    const selected = await prepareRawRecord({ ...input, source: snapshot }, options);
    return { ...selected, ...transition, selectedUnitBound: selectedUnits };
  } finally {
    raw.fill(0);
    await owner.close();
  }
}

export async function qualifySource(options, context, opened, operation) {
  if (options.authority.client !== 'codex') return;
  const state = budget(settings({ deadlineMs:Math.max(1,operation.remaining()-2000) }),operation.signal);
  await checkCodexHeader(sourceReader(opened.source,state),{ sessionId:context.sessionId,formatAuthority:context.formatAuthority },state);
  operation.check();
}
async function sourceStat(opened) {
  const stat = await opened.file.stat({ bigint:true });
  if (!stat.isFile() || stat.size < 0n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) fault('source_unavailable');
  return stat;
}
export async function sourceSize(opened) { return Number((await sourceStat(opened)).size); }
export async function fingerprint(identity, opened) {
  const { dev, ino } = await sourceStat(opened);
  // Positions keep the device number from setup. The disk can have another one since the computer started again.
  const device = dev === opened.disk?.current ? opened.disk.recorded : String(dev);
  return keyed(identity.key,'source-file',[identity.sessionKey,device,String(ino)]).digest('hex');
}
export async function anchor(identity, opened, end) {
  const start = Math.max(0,end-4096), hash = keyed(identity.key,'source-anchor',[identity.sessionKey,start,end]);
  let at = start;
  while (at < end) {
    const buffer = Buffer.alloc(end-at), result = await opened.source.read(buffer,0,buffer.length,at);
    if (!result.bytesRead) fault('source_changed');
    hash.update(buffer.subarray(0,result.bytesRead)); at += result.bytesRead;
  }
  return { start,end,commitment:hash.digest('hex') };
}
export async function cursorSource(identity, opened, offset) {
  return { identity:await fingerprint(identity,opened),anchor:await anchor(identity,opened,offset) };
}
export async function verifyCursorSource(identity, opened, cursor) {
  const size = await sourceSize(opened);
  if (size < cursor.offset || cursor.pending && size < cursor.pending.projection.range.end ||
      await fingerprint(identity,opened) !== cursor.source.identity ||
      JSON.stringify(await anchor(identity,opened,cursor.offset)) !== JSON.stringify(cursor.source.anchor)) fault('source_changed');
}
export async function completeBoundary(opened, offset) {
  if (offset === 0) return true;
  const buffer = Buffer.alloc(1), result = await opened.source.read(buffer,0,1,offset-1);
  return result.bytesRead === 1 && buffer[0] === 10;
}
export function sourceReason(error, bytes) {
  if (error.reason) return error.reason;
  if (bytes.exhausted) return 'work_limit';
  if (error.code === 'raw_source_changed') return 'source_changed';
  if (error.code === 'raw_source_cancelled') return 'cancelled';
  if (error.code === 'raw_source_resource_limit') return 'work_limit';
  if (error.code === 'raw_source_incomplete') return 'partial_record';
  return 'source_unavailable';
}

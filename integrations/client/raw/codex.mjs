import { FORMAT, verifyHeader, classify, moderated, unknownKey, partVerdict, combineParts, unfamiliar } from '../../codex/parser.mjs';
import { hash, PROFILE } from '../common-profile.mjs';
import { refuse } from './bounds.mjs';

// `frozen`: see classify. Readers that cannot leave a record out keep the released rule too.
export function codexPolicy({ allowUnread = false, frozen = !allowUnread } = {}) {
  const mark = 'payload.item.moderation';
  const parts = { user: null, assistant: null }, unknown = new Set();
  let textPart = false;
  function omitText({ fields, kinds }) {
    if (!kinds.has(mark) || kinds.get(mark) === 'null') return false;
    return moderated({ moderated: fields.get(mark+'.moderated'), display: fields.get(mark+'.display') },
      kinds.get(mark) !== 'object' || unknown.has('moderation'));
  }
  return {
    paths: new Set(['type','timestamp','payload','payload.type','payload.thread_id','payload.turn_id','payload.item',
      'payload.item.type','payload.item.id','payload.item.phase','payload.item.delivery','payload.item.content',
      mark,mark+'.moderated',mark+'.display']),
    field(path, kind) {
      const key = path.at(-1);
      if (typeof key !== 'string') return;
      const check = scope => { if (unknownKey(scope, key, kind)) unknown.add(scope); };
      if (path.length === 1) check('row');
      else if (path[0] === 'payload') {
        if (path.length === 2) check('payload');
        else if (path[1] === 'item') {
          if (path.length === 3) { check('user'); check('assistant'); }
          else if (path.length === 4 && path[2] === 'moderation') check('moderation');
        }
      }
    },
    omitText,
    block(block) {
      textPart ||= block.type === 'text';
      parts.user = combineParts(parts.user, partVerdict(true, block));
      parts.assistant = combineParts(parts.assistant, partVerdict(false, block));
    },
    select(view, input) {
      const get = key => view.fields.get(key), kind = key => view.kinds.get(key);
      const optional = key => ['object','array'].includes(kind(key)) ? {} : get(key);
      const item = kind('payload.item') === 'object' && {
        type: get('payload.item.type'), id: get('payload.item.id'), phase: optional('payload.item.phase'),
        delivery: optional('payload.item.delivery'), content: kind('payload.item.content') === 'array' && [],
      };
      const payload = kind('payload') === 'object' && { item, type: get('payload.type'),
        thread_id: get('payload.thread_id'), turn_id: get('payload.turn_id') };
      let result;
      try {
        result = classify(kind('') === 'object' && { type: get('type'), payload }, input.sessionId, parts,
          role => unknown.has('row') || unknown.has('payload') || unknown.has(role), omitText(view), frozen);
      } catch { refuse('unsupported_format'); }
      if (result.unread && !allowUnread) refuse('unsupported_format');
      if (allowUnread) {
        const whose = unfamiliar({ row: get('type'), event: get('payload.type'), thread: get('payload.thread_id'),
          type: get('payload.item.type') }, input.sessionId, textPart, omitText(view));
        if (whose === 'user') result = { ...result, role: 'user', unread: true };
        else if (whose) result.unread = true;
      }
      return { ...result, reason: result.reason || (view.file.units ? null : 'empty_text'), nextSelectionState: {} };
    },
  };
}

export async function checkCodexHeader(read,input,state) {
  const descriptor = input.formatAuthority;
  let position = 0, count = 0;
  const buffer = Buffer.alloc(state.limits.metadataByteLimit);
  while (true) {
    const bytes = await read(position,Math.min(state.limits.bufferBytes,state.limits.metadataByteLimit-count+1));
    const newline = bytes.indexOf(10), selected = newline<0 ? bytes:bytes.subarray(0,newline);
    if (count+selected.length>state.limits.metadataByteLimit) refuse('raw_source_resource_limit');
    selected.copy(buffer,count); count += selected.length; position += bytes.length;
    if (newline>=0) break;
  }
  state.metadata(count);
  const header = buffer.subarray(0,count); let format, row;
  try {
    format = verifyHeader(header,input.sessionId,{ qualifiedCreatorVersion:descriptor.qualifiedCreatorVersion ?? undefined });
    row = JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(header));
  } catch (error) { refuse(error.message==='creator_unqualified' ? 'creator_unqualified':'unsupported_format'); }
  if (descriptor.format!==FORMAT || descriptor.format!==format || descriptor.sessionId!==input.sessionId || descriptor.creatorVersion!==row.payload.cli_version) refuse('unsupported_format');
}
export const codexMessageId = input => hash(PROFILE,'codex',input.wireSessionId,input.epoch,input.range.start,input.range.end);

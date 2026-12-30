import { sourceTimestamp } from '../client/source-time.mjs';
import { normalizeBlocks, hash, PROFILE } from '../client/common-profile.mjs';

export const CODEX_COMMIT = '36650394c5b38c2990ccf2a3457165ca3e9d9726';
export const FORMAT = 'codex-0.157.1-paginated-v1';
// Seed versions have frozen native format evidence. Other hosts require a
// binary-identity verdict; a version string never widens the parser by itself.
export const QUALIFIED_CREATORS = Object.freeze([
  '0.157.1', '0.160.1', '0.161.0', '0.162.0', '0.163.0', '0.164.0', '0.165.0',
  '0.166.0', '0.167.0', '0.167.1', '0.167.2', '0.168.0', '0.169.0', '0.169.1',
  '0.170.0', '0.171.0', '0.172.0', '0.173.0', '0.174.0', '0.175.0', '0.176.0',
  '0.176.1', '0.177.0', '0.177.1', '0.177.3', '0.177.4', '0.178.0', '0.179.0', '0.180.0-alpha.28',
  // Test builds that the VS Code extension carried.
  '0.171.0-alpha.13', '0.171.0-alpha.13.2', '0.173.0-alpha.4.1', '0.174.0-alpha.17',
  '0.176.0-alpha.10', '0.177.0-alpha.2.1', '0.178.0-alpha.5', '0.179.0-alpha.5.1',
  '0.180.0-alpha.5',
]);
export const MAX_READ = 1048576, MAX_LINE = 262144;
const rules = {
  row: ['timestamp','ordinal','type','payload','metadata'],
  payload: ['type','thread_id','turn_id','item','started_at_ms','completed_at_ms','content_token_count'],
  user: ['type','id','client_id','content'],
  assistant: ['type','id','content','phase','memory_citation','delivery','questions','moderation','file_environment'],
  moderation: ['moderated','display','promptWellbeingResults'],
  text: ['type','text','text_elements'], Text: ['type','text'],
  attachments: ['image','local_image','audio','local_audio','skill','mention'],
  // Items that never hold what the person or Codex said to each other.
  others: ['FunctionCallOutput','HookPrompt','Plan','Reasoning','CommandExecution','DynamicToolCall',
    'CollabAgentToolCall','SubAgentActivity','WebSearch','ImageView','Extension','ImageGeneration',
    'EnteredReviewMode','ExitedReviewMode','FileChange','McpToolCall','ContextCompaction'],
  deliveries: ['async'],
  phases: ['commentary','partial_answer','final_answer'],
  hook: ['hook_event_name','session_id','cwd','transcript_path','source','model','permission_mode','prompt',
    'turn_id','agent_id','agent_type','stop_hook_active','last_assistant_message','workspace_roots','trigger'],
  words: ['private','incognito','temporary','ephemeral','retention','expire','delete','redact','forget',
    'confidential','sensitive','hide','hidden','discard','purge',
    'moderat','retract','withh','suppress','censor'],
  // Known names with such a word: an event beside the mark in the reply, which is the one that
  // counts, and a setting that is off in every ordinary conversation.
  harmless: ['turn_moderation_metadata','persist_extended_history'],
  kept: ['store','persist','consent'],
  denied: ['no','not','non','none','dont','never','without','off','false','skip','skipped','deny','denied',
    'disable','disabled','refuse','refused','revoke','revoked','withdraw','withdrawn'],
};
export const set = value => value !== false && value != null && value !== 0 && value !== '' &&
  (typeof value !== 'object' || Object.keys(value).length > 0);
const wordsOf = text => text.replace(/([a-z\d])([A-Z])/gu, '$1 $2').toLowerCase().split(/[^a-z\d]+/u).filter(word => word);
const denies = words => words.some(word => rules.denied.includes(word));
// Does a name that we do not know say that something must not be kept? It is read word by
// word: "restored" or "auth_identity" say nothing. "do_not_store" says so when it is set,
// and "store" when it is off or its value says so: "none", "ephemeral".
export function telling(name, value = true) {
  const words = wordsOf(name), holds = list => words.some(word => list.some(start => word.startsWith(start)));
  if (rules.harmless.includes(words.join('_'))) return false;
  if (holds(rules.words) || /(?:^| )opt(?:ed)? ?out(?: |$)/u.test(words.join(' '))) return set(value);
  if (!holds(rules.kept)) return false;
  if (denies(words)) return set(value);
  return value === false || typeof value === 'string' && (denies(wordsOf(value)) || telling(value));
}

export function tellingInput(input, known = rules.hook) {
  return Object.getOwnPropertyNames(input).some(name => {
    if (known.includes(name)) return false;
    const field = Object.getOwnPropertyDescriptor(input, name);
    return telling(name, Object.hasOwn(field, 'value') ? field.value : true);
  });
}

const kindOf = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
export function unknownKey(scope, key, kind) {
  if (rules[scope].includes(key)) return false;
  if (scope === 'moderation') return true;
  if (kind === 'null') return false;
  return kind !== 'number' || !['row','payload'].includes(scope) || telling(key);
}
const extra = (scope, value) => Object.keys(value).some(key => unknownKey(scope, key, kindOf(value[key])));
const unsupported = () => { throw new Error('unsupported_format'); };
// Unlike a session that we leave out on purpose, this one is stopped until an update.
const formatProblem = () => { throw Object.assign(new Error('unsupported_format'), { formatProblem: true }); };

// Header evidence selects one layout. No fallback to user-role response_item.
// Codex 0.160+ runs TUI threads on the shared app-server daemon, which records
// every thread it starts as source "vscode" in the same paginated layout.
export const SOURCES = Object.freeze(['cli', 'vscode', 'exec']);
// The app-server stores each connecting client's self-declared name as the
// originator, so automation also records "vscode". Only these known interactive
// clients (TUI, VS Code extension, desktop app) make that source interactive;
// any other or missing originator is gated like exec.
export const INTERACTIVE_ORIGINATORS = Object.freeze(['codex-tui', 'codex_vscode', 'Codex Desktop']);
export const interactiveSession = ({ source, originator } = {}) => source === 'cli' ||
  (source === 'vscode' && INTERACTIVE_ORIGINATORS.includes(originator));
// Raise the first argument when changing logic outside the rule tables.
export const PARSER_REVISION = hash(4, rules, SOURCES, INTERACTIVE_ORIGINATORS);
export function verifyHeader(line, sessionId, { qualifiedCreatorVersion } = {}) {
  let row;
  try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
  catch { unsupported(); }
  const meta = row?.payload;
  // An older Codex wrote another history mode or none. Its conversations are left out.
  if (typeof row?.type === 'string' && (row.type !== 'session_meta' || typeof meta?.id !== 'string' ||
      typeof meta.cli_version !== 'string' || ![undefined, null, 'legacy', 'paginated'].includes(meta.history_mode))) formatProblem();
  if (row?.type !== 'session_meta' || typeof meta?.cli_version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/u.test(meta.cli_version) || meta.cli_version.length > 100 ||
      meta.history_mode !== 'paginated' || meta.id !== sessionId ||
      !SOURCES.includes(meta.source) || meta.history_base != null ||
      meta.forked_from_id != null || meta.parent_thread_id != null ||
      meta.subagent_history_start_ordinal != null ||
      (meta.thread_source != null && meta.thread_source !== 'user')) unsupported();
  if (tellingInput(row, rules.row) || tellingInput(meta, [])) formatProblem();
  if (!QUALIFIED_CREATORS.includes(meta.cli_version) && meta.cli_version !== qualifiedCreatorVersion) {
    const error = new Error('creator_unqualified'); error.version = meta.cli_version; throw error;
  }
  return FORMAT;
}

// Both readers reduce parts as they arrive. The discriminator may follow
// content, so retain the verdict for each role, never a list of parts.
export function partVerdict(user, { type, hasText, invalidText, invalidRich, keys, rich }) {
  if (typeof type !== 'string') return 'stop';
  if (type !== (user ? 'text' : 'Text'))
    return user && rules.attachments.includes(type) ? null : 'unread';
  if (!hasText || invalidText || (user && invalidRich)) return 'stop';
  for (const key of keys) if (!rules[type].includes(key)) return 'unread';
  return user && rich ? 'rich_input' : null;
}
export function combineParts(previous, next) {
  if (previous === 'stop' || next === 'stop') return 'stop';
  if (previous === 'unread' || next === 'unread') return 'unread';
  return previous || next;
}
export const moderated = (mark, unknown) => mark != null &&
  (unknown || mark.moderated !== false || mark.display != null);

// A message can stand in an envelope, or be an item, that a later Codex added. Returns
// whose words these seem to be, and nothing for what is known or another thread's.
export function unfamiliar({ row, event, thread, type }, sessionId, textPart, hidden) {
  if (event === 'item_started' || (typeof thread === 'string' && thread !== sessionId)) return undefined;
  const known = row === 'event_msg' && event === 'item_completed';
  if (type === 'UserMessage') return known ? undefined : 'user';
  if (type === 'AgentMessage') return known || hidden ? undefined : 'assistant';
  return event === 'item_completed' && textPart && !rules.others.includes(type) ? 'user' : undefined;
}

// `frozen`: an earlier version has begun to send this record. It read every delivery, and
// the same batch has to come out again. Only a reply has a phase and a delivery; on a message
// of the person they are unknown keys.
export function classify(row, sessionId, parts, unknown, omit, frozen = false) {
  const typeOf = value => {
    if (kindOf(value) !== 'object' || typeof value.type !== 'string' || telling(value.type)) unsupported();
    return value.type;
  };
  const skip = { reason: 'non_conversation' };
  if (typeOf(row) !== 'event_msg') return skip;
  const p = row.payload;
  if (typeOf(p) !== 'item_completed') return skip;
  const item = p.item, type = typeOf(item);
  if (type !== 'UserMessage' && type !== 'AgentMessage') return skip;
  const user = type === 'UserMessage', role = user ? 'user' : 'assistant';
  if (typeof p.thread_id !== 'string' || p.thread_id !== sessionId || typeof p.turn_id !== 'string') unsupported();
  if (!user && omit) return skip; // Codex hid this reply. Nothing else in it is read.
  const phase = user ? null : item.phase, delivery = user || frozen ? null : item.delivery;
  if (typeof item.id !== 'string' || !Array.isArray(item.content) || parts[role] === 'stop' ||
      phase != null && typeof phase !== 'string' ||
      delivery != null && typeof delivery !== 'string') unsupported();
  if (unknown(role) || parts[role] === 'unread' ||
      delivery != null && !rules.deliveries.includes(delivery) ||
      phase != null && !rules.phases.includes(phase))
    return { ...skip, role, unread: true };
  return { role, reason: parts[role] };
}

// `leftOut` tells which turns of this conversation are never sent. Nothing in them is read, and
// what follows waits for the next message of the person.
export function parseLine(bytes, { sessionId, wireSessionId, epoch, start, end, onUser, frozen, leftOut }) {
  let row;
  try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return { start, end, reason: 'malformed' }; }
  const p = row?.payload, item = p?.item, user = item?.type === 'UserMessage';
  if (leftOut?.(p?.turn_id)) {
    onUser?.(true);
    return { start, end, reason: 'non_conversation', leftOut: true };
  }
  const texts = [], parts = { user: null, assistant: null };
  const role = user ? 'user' : 'assistant';
  if (Array.isArray(item?.content)) for (const part of item.content) {
    const type = part?.type;
    const verdict = partVerdict(user, { type, hasText: typeof part?.text === 'string',
      invalidRich: part?.text_elements != null && !Array.isArray(part.text_elements),
      keys: Object.keys(part ?? {}).filter(key => part[key] !== null), rich: part?.text_elements?.length });
    // An earlier version looked no further than the first part that it left out.
    parts[role] = frozen ? parts[role] || verdict : combineParts(parts[role], verdict);
    if (type === (user ? 'text' : 'Text')) texts.push(part.text);
  }
  const mark = item?.moderation, hidden = moderated(mark, mark != null && extra('moderation', mark));
  const decision = classify(row, sessionId, parts,
    scope => extra('row', row) || extra('payload', p) || extra(scope, item), hidden, frozen);
  const whose = frozen ? undefined : unfamiliar({ row: row.type, event: p?.type, thread: p?.thread_id, type: item?.type }, sessionId,
    Array.isArray(item?.content) && item.content.some(part => part?.type === 'text'), hidden);
  if (whose === 'assistant') decision.unread = true;
  if (whose === 'user' || decision.role === 'user') onUser?.(whose === 'user' || decision.unread === true);
  const excluded = reason => ({ start, end, reason });
  if (decision.reason) return { ...excluded(decision.reason), ...(decision.unread && { unread: true }) };
  const clean = normalizeBlocks(texts);
  if (clean.reason) return excluded(clean.reason);
  const completed = typeof p.completed_at_ms === 'number' && Number.isFinite(p.completed_at_ms) ?
    new Date(p.completed_at_ms) : null;
  const occurredAt = sourceTimestamp(row.timestamp) ? row.timestamp :
    completed && Number.isFinite(completed.getTime()) && sourceTimestamp(completed.toISOString()) ? completed.toISOString() : undefined;
  return { start, end, ...clean,
    ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
    message: { id: hash(PROFILE,'codex',wireSessionId,epoch,start,end),
      role: user ? 'user' : 'assistant', content: clean.content } };
}

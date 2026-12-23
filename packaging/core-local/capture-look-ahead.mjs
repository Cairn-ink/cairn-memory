import { Buffer } from 'node:buffer';
import { machineUserRecord } from '../../plugins/cairn-memory/lib/transcript.mjs';
import { scanRawRecordRanges } from '../../integrations/client/raw/bounds.mjs';
import { RECORD_LIMIT } from './capture-source.mjs';
import { fault } from './capture-input.mjs';

// The tools that forget or correct a memory, here and in Cairn's cloud.
const edits = new Set(['forget_memory', 'correct_memory', 'forget_in_cairn']);
const editing = name => edits.has(`${name}`.split('__').at(-1));
// One look goes no further without such a tool. The next part of the turn is then judged by itself.
const REACH = 67108864;
// What Claude Code writes at the start of a turn when the person did not type a prompt.
const opener = /^\s*<(?:command-name|command-message|bash-input|task-notification)>/u;
const plain = content => [content ?? []].flat().map(block => typeof block === 'string' ? block : block?.text ?? '').join('\n');

async function parsed(file, { start, end }) {
  if (end - start > RECORD_LIMIT) return null;
  const bytes = Buffer.alloc(end - start), { bytesRead } = await file.read(bytes, 0, bytes.length, start);
  if (bytesRead !== bytes.length) fault('source_changed');
  // The reader that saves reports a record that is not JSON.
  try { return JSON.parse(bytes.toString()); } catch { return null; }
}

// What one record says about its turn: which one it is, whether it begins one, whether the turn
// is over with it, and whether nothing of the turn may be saved: because it calls a tool that
// forgets or corrects, or because `codex exec` ran it. `turn` is what the records before it said.
const signs = {
  'claude-code'(row, turn) {
    const { type, entrypoint, message, promptId: id } = row ?? {};
    // `claude -p` can write into a conversation at any time. Its records are no part of the person's turn.
    if (/^sdk-/u.test(entrypoint ?? '')) return { apart: true };
    if (type === 'assistant') {
      const reason = message?.stop_reason, calls = [message?.content ?? []].flat().filter(block => block?.type === 'tool_use');
      return { over: typeof reason === 'string' && !['tool_use', 'pause_turn'].includes(reason),
        out: calls.some(({ name }) => editing(name)), marks: calls.some(({ name }) => name === 'Skill') };
    }
    if (type !== 'user') return {};
    // The result of a tool and the summary of a compaction belong to the turn they come in, whatever their ID.
    const machine = machineUserRecord(row);
    if (['tool-result', 'compact-summary'].includes(machine)) return { id, over: false };
    // The result of a tool can already have the ID of the next turn. After an answer, only the text says that this turn begins.
    const opens = opener.test(plain(message?.content)), known = id && turn.ids.size && !(turn.over && opens);
    return { id, first: id, over: false, marks: true,
      begins: machine === null ? !id || id !== turn.id : known ? !turn.ids.has(id) : opens };
  },
  codex({ type, payload } = {}, turn) {
    // A turn that was stopped half way can have the call without its item. Code that calls the tool leaves only the item.
    if (type === 'response_item') return { out: payload?.type === 'function_call' && editing(payload.name) };
    const { type: event, turn_id: named, item, turn_attribution: attribution } = payload ?? {};
    // The replies to a message that could not be read are left out, too, until the next message. A later
    // Codex can write a message in another way. The reader that saves decides, so all that look like one count.
    const marks = item?.type === 'UserMessage' || [item?.content ?? []].flat().some(part => part?.type === 'text');
    if (type !== 'event_msg') return { marks };
    // An item of an earlier turn can still come in a later one, so only a start begins a turn.
    return { id: turn.id ?? named, first: named, begins: ['task_started', 'turn_started'].includes(event) && named !== turn.id,
      over: ['task_complete', 'turn_complete', 'turn_aborted'].includes(event) || undefined,
      out: attribution?.turn_trigger === 'exec' || item?.type === 'McpToolCall' && editing(item.tool), marks };
  },
};

/**
 * Reads a turn from the record at `start` to its end, before any of it is saved.
 * `endedTurn` is the turn that the client reports as finished: its ID, null when no
 * turn has finished, undefined when the client does not say which one.
 * Returns where the turn ends in the file; `last` when nothing follows it there; `whole`
 * unless the file ends inside a record; `open` when the turn can still go on; `out` when
 * nothing of it may be saved; `apart`, the records in it that a program wrote; and `marks`,
 * the records that later messages depend on.
 */
export async function restOfTurn({ client, file, start, end, endedTurn }, { limits, signal }) {
  const turn = { id: undefined, ids: new Set(), over: false }, apart = new Set(), marks = [];
  let at = start, id, out = false, whole = true;
  try {
    for await (const range of scanRawRecordRanges({ source: file, start, end }, { limits, signal })) {
      const sign = signs[client](await parsed(file, range) ?? undefined, turn);
      if (range.start > start && (sign.begins || !out && range.end - start > REACH)) {
        return { end: range.start, last: false, whole, open: false, out, apart, marks };
      }
      at = range.end;
      if (sign.apart) apart.add(range.start);
      turn.id ??= sign.first;
      if (sign.id) turn.ids.add(id = sign.id);
      turn.over = sign.over ?? turn.over;
      out ||= sign.out === true;
      if (sign.marks) marks.push(range);
    }
  } catch (error) {
    if (error.code !== 'raw_source_incomplete') throw error;
    whole = false;
  }
  const open = !turn.over && (id !== undefined && endedTurn !== undefined ? endedTurn !== id : endedTurn === null);
  return { end: at, last: true, whole, open, out, apart, marks };
}

// The messages of one save: what lib/transcript.mjs finds, and what the person
// said while the turn was running (lib/turn-input.mjs), in the order of the file.
//
// lib/transcript.mjs also belongs to local mode and stays as it is. Every record
// goes through its rules here too, one at a time, so what is kept, masked and
// withheld is the same, and so are the ids.

import { createHash } from "node:crypto";
import { redactSecrets } from "./redact.mjs";
import { machineUserRecord, transcriptWindow, TYPED_PROMPT_SOURCES } from "./transcript.mjs";
import { answeredQuestions, interjection, noteQuestions } from "./turn-input.mjs";
import { turnKey, wordsKey } from "./turns-seen.mjs";

// Every record names what started Claude Code. The Agent SDK and print mode are
// programs; the terminal, the editors and the desktop app are used by a person.
// `promptSource` cannot tell: an editor writes "sdk" for what a person types.
const writtenForProgram = (record) => /^sdk-/.test(record.entrypoint ?? "");

// A turn begins with what the person sent, or with what woke the assistant: a
// notification, a schedule, another session. Everything else belongs to the
// running turn, such as tool results, expanded skills and hook feedback.
const opensTurn = (record) => record.type === "user" && record.isSidechain !== true &&
  !["tool-result", "compact-summary"].includes(machineUserRecord({ ...record, isMeta: false })) &&
  (record.promptSource !== undefined || record.origin !== undefined || machineUserRecord(record) === null);

const firstText = ({ message }) => typeof message?.content === "string" ? message.content :
  `${(Array.isArray(message?.content) ? message.content : []).find((block) => block?.type === "text")?.text ?? ""}`;

// The tools that forget or correct something in Cairn, whichever connection they
// come from. The turn that calls one names the very thing that has to be gone.
const FORGETS = new Set(["forget_in_cairn", "forget_memory", "correct_memory"]);
const forgets = (record) => record.type === "assistant" && Array.isArray(record.message?.content) &&
  record.message.content.some((block) => block?.type === "tool_use" && FORGETS.has(`${block.name}`.split("__").at(-1)));

// Escape stops a turn and begins none, although Claude Code writes that down like
// words of the person.
const stopped = (record) => record.type === "user" && record.promptSource === undefined &&
  firstText(record).startsWith("[Request interrupted by user");

// What another agent of a team wrote wakes the assistant like a notification, and is not
// the person's. Not every version of Claude Code says so outside its text.
function read(line) {
  const record = JSON.parse(line);
  if (record?.type !== "user" || record.origin?.kind === "human" || TYPED_PROMPT_SOURCES.includes(record.promptSource) ||
      !firstText(record).trimStart().startsWith("<teammate-message ")) return { record, line };
  Object.assign(record, { isMeta: true, origin: { kind: "peer" } });
  return { record, line: JSON.stringify(record) };
}

// The record of a command does not always say who sent it. Only the person can type one with `!`.
const commandText = (record) => record.type === "user" && machineUserRecord(record) === "machine-wrapper" ? firstText(record).trimStart() : "";
// What Claude Code does itself, like /model, has its name first. The assistant answers some of
// these, too, like /plan with words. Then the output names the turn that begins with it. Versions
// before 2.1.330 do not say so, but there the hooks noted it.
const ownCommand = (record) => commandText(record).startsWith("<command-name>") && !opensTurn(record);
const answeredOutput = (record, turns) => commandText(record).startsWith("<local-command-stdout>") &&
  (record.turnPromptId !== undefined || turns?.notes.turns.has(turnKey(record.promptId)) === true);
const answeredCommand = (record, turns) => /^<(?:bash-input|command-message)>/.test(commandText(record)) || answeredOutput(record, turns);

// Which turn a line is from. A fork begins with a copy of another conversation, and Claude Code writes the id
// of the turn that runs on every line of that copy. `turnPromptId` still names the turn that a line is from.
// Where it is missing (older versions, a command with !), several turns there have the same id, and
// the hooks saw only the last of them.
function ownKey(record, line, last) {
  const { promptId, turnPromptId } = record, key = turnKey(turnPromptId ?? promptId);
  if (turnPromptId !== undefined || key === undefined) return key;
  const { at, uuid } = last().get(promptId) ?? {};
  return at > line && uuid !== record.uuid ? undefined : key;
}
// Where the last turn with an id begins, for every id in these lines. Read once, and only when it is asked for.
function lastBeginnings(lines) {
  let last;
  return () => {
    if (last) return last;
    last = new Map();
    for (const [at, line] of lines.entries()) {
      if (!line.includes('romptId"')) continue;
      let record;
      try { ({ record } = read(line)); } catch { continue; }
      if (record?.type !== "user" || record.isSidechain === true || stopped(record)) continue;
      const begins = opensTurn(record) || ownCommand(record) || answeredCommand(record);
      for (const id of [record.turnPromptId, begins ? record.promptId : undefined]) if (id !== undefined) last.set(id, { at, uuid: record.uuid });
    }
    return last;
  };
}

// What comes while the assistant answers can begin the next turn: what the person types, a
// notification, a message of another session, also several of them together. Each is a
// record of its own. The hooks know only the id of the last one.
const byPerson = (record) => record.origin === undefined ?
  machineUserRecord(record) === null || /^<(?:bash-input|local-command-stdout)>/.test(commandText(record)) : record.origin?.kind === "human";
const waited = (record) => record.promptSource === "queued" || !byPerson(record);
function beganTogether(record, lines, line, offset) {
  const prompts = [{ record, line, offset }];
  for (let at = line + 1, from = offset + Buffer.byteLength(lines[line]) + 1; waited(record) && at < lines.length;
    from += Buffer.byteLength(lines[at]) + 1, at += 1) {
    let next;
    try { next = read(lines[at]).record; } catch { continue; }
    if (!next || next.isSidechain === true) continue;
    if (next.type === "assistant" || ownCommand(next) || (opensTurn(next) && (stopped(next) || !waited(next)))) break;
    if (opensTurn(next)) prompts.push({ record: next, line: at, offset: from });
  }
  return prompts;
}

// Takes the note that was made when these words were typed, and returns its size. Whatever was noted
// of them before a prompt that did not wait is over with that one.
function useWords(turns, session, text, position, { waited, again = false }) {
  const key = wordsKey(session, text), sizes = turns.notes.words.get(key) ?? [];
  const fits = sizes.filter((size) => size <= position && (!waited || size >= turns.wordsFrom)).sort((a, b) => b - a);
  const used = waited ? fits.slice(0, 1) : fits;
  turns.notes.words.set(key, sizes.filter((size) => !used.includes(size)));
  if (!again) for (const size of used) turns.used.push([key, size]);
  return used[0];
}

// Whether a hook saw this turn while it was to be saved (lib/turns-seen.mjs), and which of
// its prompts are sent in any case. A note is enough when the transcript had not reached
// the turn's first line yet: then the prompt was being sent. Any other note was made later
// in the turn. It counts only where the position of the save proves that there was no pause
// since that line. A turn that was seen proves this for all that follows, because the number
// of a pause never comes back.
//
// A prompt that waited was typed during an earlier turn, and no hook of its own turn tells
// when. So its words must have been noted, too, with the size that the transcript had then.
// The number of the pause in that note is the proof that there was none since. People type
// the same words again, so a note counts for one prompt only: the one that comes next.
//
// No hook tells the id of a prompt that waited when its turn is stopped with Escape, fails,
// or loses its window. The note of its words is enough for them, unless a command came since
// that can have turned saving off. Nothing tells whether the answer was to be saved.
function judge(turns, prompts, keys, session, saved) {
  const [{ record: first, offset }] = prompts;
  for (const key of keys) turns.judged.add(key);
  turns.last = keys.findLast((key) => turns.notes.turns.has(key)) ?? keys.at(-1);
  const at = turns.notes.turns.get(turns.last), noted = typeof at === "number";
  const waiting = prompts.filter(({ record }) => byPerson(record) && record.promptSource === "queued");
  // Nothing waited when a prompt was typed that did not have to. Notes from before are over. Older
  // versions do not say where words come from, and never that they waited; a command says neither.
  if (first.promptSource === undefined ? byPerson(first) && commandText(first) === "" : TYPED_PROMPT_SOURCES.includes(first.promptSource)) turns.wordsFrom = Math.min(offset, noted ? at : offset);
  // Saving may have been off since. A message that was taken back can have left a note from before.
  // A command with ! has no hook at its beginning, so without a note it tells nothing.
  else if (!noted && waiting.length === 0 && !commandText(first).startsWith("<bash-input>")) turns.wordsFrom = offset;
  const typed = new Map(), found = new Map();
  for (const { record, line, offset: position } of prompts.filter((prompt) => byPerson(prompt.record))) {
    // A prompt behind the end of this save is looked at again by the next one.
    const text = firstText(record), size = useWords(turns, session, text, position, { waited: waiting.some((one) => one.line === line), again: line >= saved });
    // Two that were sent at the same moment have one note.
    if (size !== undefined) found.set(text, size);
    typed.set(line, found.get(text));
  }
  const seen = noted && (waiting.length > 0 ? waiting.every(({ line }) => typed.get(line) !== undefined) : at <= offset || offset >= turns.provenFrom);
  if (seen) turns.provenFrom = Math.min(turns.provenFrom, offset);
  const words = new Set(seen || at === "off" ? [] : waiting.map(({ line }) => line).filter((line) => typed.get(line) > (turns.commandAt ?? -1)));
  return { seen, words, allWords: words.size > 0 && words.size === waiting.length,
    person: prompts.some(({ record }) => byPerson(record)), end: prompts.at(-1).line };
}

/**
 * Where the next turn or a compaction begins in these bytes of a transcript, or
 * undefined. `prompt` names the turn that is ending, whose own first line may
 * be among them.
 */
export function nextTurn(bytes, prompt) {
  for (let at = 0; at < bytes.length;) {
    const newline = bytes.indexOf(0x0a, at);
    const end = newline < 0 ? bytes.length : newline;
    try {
      const record = JSON.parse(bytes.subarray(at, end).toString("utf8"));
      if (record && ((prompt === undefined ? opensTurn(record) :
          (opensTurn(record) || answeredCommand(record)) && ![undefined, prompt].includes(record.promptId)) ||
          (record.type === "system" && record.subtype === "compact_boundary"))) return at;
    } catch { /* Not a whole record. */ }
    at = end + 1;
  }
}

/** Recognises an answer without keeping it. */
export const answerHash = (text) => typeof text === "string" && text.trim() !== ""
  ? createHash("sha256").update(text.trim()).digest("hex") : undefined;

/**
 * Whether the last thing said in these bytes of a transcript is the answer with
 * this hash. The turn before can have ended with the same words, so what the
 * person sent has to belong to `prompt`. Undefined: nothing here tells whose it is.
 */
export function endsWithAnswer(bytes, hash, prompt) {
  if (bytes.at(-1) !== 0x0a) return false; // The last line is not complete.
  const parts = [];
  let message, found = false;
  for (const line of bytes.toString("utf8").split("\n").reverse()) {
    let record;
    try { record = JSON.parse(line); } catch { continue; } // Not a whole record.
    if (!["user", "assistant"].includes(record?.type) || record.isSidechain === true) continue;
    if (found) {
      if (record.type === "user" && record.promptId !== undefined && prompt !== undefined) return record.promptId === prompt;
      continue;
    }
    // One answer can take several records; all of them name the same message.
    if (record.type === "user" || (parts.length > 0 && record.message?.id !== message)) return false;
    message = record.message?.id;
    const { content } = record.message ?? {};
    parts.unshift(...(typeof content === "string" ? [content] :
      (Array.isArray(content) ? content : []).filter((block) => block?.type === "text").map(({ text }) => text)));
    found = answerHash(parts.join("\n")) === hash;
  }
  return found ? undefined : false;
}

// Claude Code calls its hooks first and writes the last lines of the turn about a
// quarter of a second later. A save waits for them, or the answer would be missing.
const LAST_LINES_MS = 3_000, LAST_LINES_POLL_MS = 50, LAST_LINES_QUIET_MS = 500, ANSWER_BYTES = 1_048_576;
const realTime = { now: () => performance.now(), wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/**
 * Where the turn ends that a save is for, or undefined. The next one can begin
 * while the save is still starting, and its first lines belong to its own save.
 * `turn_size` is what the launcher measured, before the last lines of this one.
 * `file` answers `size()` and `read(from, to)`.
 */
export async function endOfTurn(file, { turn_size: measured, prompt_id: prompt, answer, hook_event_name: hook }, time = realTime) {
  if (!Number.isSafeInteger(measured) || measured < 0) return undefined;
  const started = time.now();
  try {
    for (let size, grown, perhaps;; await time.wait(LAST_LINES_POLL_MS)) {
      const length = await file.size();
      if (length !== size) {
        size = length;
        grown = time.now();
        const next = size > measured ? nextTurn(await file.read(measured, size), prompt) : undefined;
        if (next !== undefined) return measured + next;
        const found = answer ? endsWithAnswer(await file.read(Math.max(0, size - ANSWER_BYTES), size), answer, prompt) : false;
        if (found) return size;
        perhaps = found === undefined;
      }
      // Before a compaction no answer is named: there the file has to be quiet, and also
      // when nothing tells whose answer it is. An older Claude Code names none at all,
      // and its save starts at once as before.
      const quiet = time.now() - grown >= LAST_LINES_QUIET_MS;
      if (hook === "PreCompact" || perhaps ? quiet : !answer) return size;
      if (time.now() - started >= LAST_LINES_MS) return size;
    }
  } catch { return measured; } // It cannot be read just now. What came later is for the next save.
}

/**
 * Like `transcriptWindow` with `includeOffsets`, and:
 * - what the person says during a turn, marked `during_turn`;
 * - the turns of a run that a program started are withheld;
 * - a turn in which the assistant forgets something in Cairn is withheld, also
 *   when it does so in `later`, what the transcript holds after these lines;
 * - what a subagent wrote is left out, also when it is in the same file;
 * - with `turns`, a turn that no hook saw while it was to be saved is withheld. There
 *   `offset` is where these lines begin, `notes` are the turns that hooks noted, and
 *   `last` is the turn that was running, `unseen` whether it is left out, undefined when none began yet, and
 *   `commandAt` where a command stands that can have turned saving off.
 *   `judged` tells afterwards which turns began here, `last` which of them did so last,
 *   `wordsFrom` up to where nothing that was typed can still wait, `used` which notes of words counted,
 *   and `leftOut` how many of the person's own were left out;
 * - `turnState.finished` tells whether the assistant ended the person's last turn.
 */
export function turnWindow(jsonl, sessionId, { turnState = {}, pluginRoot, later = "", turns, offset = 0 } = {}) {
  const messages = [], questions = new Map(), sent = new Set(), byProgram = new Set(), lines = jsonl.split("\n");
  const all = lines.concat(later.split("\n")), last = lastBeginnings(all);
  // A program can write into the same conversation at the same time. Its turns are its own.
  const programState = {};
  let state = turnState, kept;
  const messageOf = (line) => transcriptWindow(line, sessionId, { turnState: state, pluginRoot })[0];
  // What is said during a turn never ends one of our own skills. In such a turn
  // it is withheld like the rest, for example the words given to a forget.
  const readDuring = ({ id, role, texts, at, during_turn }) => {
    const own = state.ownSkillTurn === true;
    // Text that a hook put beside the words of the person is not theirs. Every
    // part is masked, and once more when they are together.
    const content = redactSecrets(texts.filter((text) => typeof text === "string").filter((text, index) =>
      index === 0 || machineUserRecord({ message: { content: text } }) === null).map(redactSecrets).join("\n"));
    const message = messageOf(JSON.stringify({ type: role, uuid: id, timestamp: at, message: { content } }));
    state.ownSkillTurn ||= own;
    return message && { ...message, ...(during_turn ? { during_turn } : {}), withheld: message.withheld || own };
  };
  let nextOffset = 0, turnStart = 0;
  // Whether something came after the last prompt, what is known about the turn, whether the last
  // one of the person was left out, whether only the words of this one are sent, and whether
  // nobody knows what the assistant says next. `over` is a turn that was stopped, `named` one
  // of a version whose lines say which turn they begin.
  let answered = true, known, held = turns?.unseen === true, onlyWords = false, over = false, named = false, unanswerable = false;
  const running = new Set([turns?.last]);
  for (let [lineIndex, line] of all.entries()) {
    if (lineIndex === lines.length) {
      // From here on it only matters whether the turn that was running forgets something.
      kept = messages.length;
      turnState = { ...turnState };
    }
    const recordOffset = nextOffset;
    nextOffset += Buffer.byteLength(line) + 1;
    let record;
    try { ({ record, line } = read(line)); } catch { continue; }
    if (!record || typeof record !== "object" || record.isSidechain === true) continue;
    // When a person goes on after a program that was cut off, Claude Code first closes
    // the program's turn with records of its own, which no longer name the program.
    const program = writtenForProgram(record) || (byProgram.has(record.parentUuid) && !opensTurn(record));
    if (program && record.uuid) byProgram.add(record.uuid);
    state = program ? programState : turnState;
    // A command that the assistant answers begins a turn, and has an id of its own. Without an
    // id nobody knows whose command it is. After an answer it begins a turn.
    const command = !program && commandText(record) !== "", key = command ? ownKey(record, lineIndex, last) : undefined;
    const ownTurn = turns !== undefined && !program && answeredCommand(record, turns) && key !== undefined && !running.has(key);
    let typedBefore = false;
    if (turns && !program && ownCommand(record)) {
      // An option or the plugin changes only through such a command, or when Claude Code starts.
      // It begins no turn, but what comes after a turn that is over is not part of that one.
      if (kept === undefined) turns.commandAt = offset + recordOffset;
      unanswerable = kept === undefined && (turnState.finished !== false || over || (!answered && !named));
      answered = true;
    } else if (!program && (opensTurn(record) || ownTurn || (command && (turns === undefined || key === undefined) &&
        (turnState.finished === true || (turns && kept === undefined && turnState.finished === undefined))))) {
      if (kept !== undefined) break; // The next turn says nothing about this one.
      const together = !answered && waited(record);
      over = stopped(record);
      if (!together) turnStart = messages.length;
      answered = over;
      if (turns && !over) {
        unanswerable = false;
        named = record.turnPromptId !== undefined;
        if (!together) running.clear();
        if (!(lineIndex <= known?.end)) {
          const prompts = beganTogether(record, all, lineIndex, offset + recordOffset);
          const keys = prompts.map(({ record: prompt, line: at }) => ownKey(prompt, at, last)).filter((one) => one !== undefined);
          for (const one of keys) running.add(one);
          known = judge(turns, prompts, keys, sessionId, lines.length);
          onlyWords = known.allWords;
          // What a fork copied is older than the conversation, or its id is not the one of its turn. It was not left out here.
          if (!known.seen && !onlyWords && known.person && Date.parse(record.timestamp) >= turns.since &&
              (record.promptId === undefined || keys[0] === turnKey(record.promptId))) turns.leftOut += 1;
        }
        typedBefore = known.words.has(lineIndex);
        // What a notification brings back can be the work of a turn that was left out.
        if (byPerson(record)) held = !known.seen;
        turns.unseen = held || !known.seen;
      }
    } else if (!program && record.type === "assistant") {
      answered = true;
      if (unanswerable) turns.unseen = held = true;
    }
    if (!program && forgets(record)) {
      // What was said before the call, and like one of our own skills all that follows.
      for (const message of messages.slice(turnStart)) message.withheld = true;
      turnState.ownSkillTurn = true;
    }
    const add = (...found) => {
      for (const message of found) {
        // The words of this turn are sent, and what the assistant said is not.
        if (onlyWords && message.role === "assistant" && !message.withheld && record.isApiErrorMessage !== true) {
          turns.leftOut += 1;
          onlyWords = false;
        }
        messages.push({ ...message, recordOffset,
          withheld: message.withheld || program || (turns !== undefined && turns.unseen !== false && !typedBefore) || sent.has(message.id) });
        // Left out only with a program's turn, the same words can still open one of the person's own.
        if (message.role === "user" && (!program || message.withheld)) sent.add(message.id);
      }
    };

    const typed = interjection(record);
    if (typed) {
      const { id, content } = typed;
      if (turns && !program && kept === undefined) useWords(turns, sessionId, firstText({ message: { content } }), offset + recordOffset, { waited: true });
      const message = readDuring({ id, role: "user", at: record.timestamp, during_turn: "interjection",
        texts: typeof content === "string" ? [content] :
          (Array.isArray(content) ? content : []).filter((block) => block?.type === "text").map(({ text }) => text) });
      if (message) add(message);
    }
    for (const pair of answeredQuestions(record, questions)) {
      const both = pair.map(readDuring);
      // The question or the answer alone would say something else.
      if (both.every((message) => message && !message.withheld)) add(...both);
    }
    if (!program) noteQuestions(record, questions);

    const own = state.ownSkillTurn === true;
    const message = ["user", "assistant"].includes(record.type) ? messageOf(line) : undefined;
    if (own && message && stopped(record)) state.ownSkillTurn = message.withheld = true;
    if (message) {
      if (typeof record.uuid !== "string" || !record.uuid) message.id = createHash("sha256")
        .update(`${sessionId}\0${lineIndex}\0${message.role}\0${message.content}`).digest("hex");
      add(message);
    }
    if (opensTurn(record) || (!program && ownTurn)) state.finished = false;
    else if (record.type === "assistant")
      state.finished = ![undefined, null, "tool_use", "pause_turn"].includes(record.message?.stop_reason);
  }
  return messages.slice(0, kept);
}

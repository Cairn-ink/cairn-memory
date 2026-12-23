// The messages of one save: what lib/transcript.mjs finds, and what the person
// said while the turn was running (lib/turn-input.mjs), in the order of the file.
//
// lib/transcript.mjs also belongs to local mode and stays as it is. Every record
// goes through its rules here too, one at a time, so what is kept, masked and
// withheld is the same, and so are the ids.

import { createHash } from "node:crypto";
import { redactSecrets } from "./redact.mjs";
import { machineUserRecord, transcriptWindow } from "./transcript.mjs";
import { answeredQuestions, interjection, noteQuestions } from "./turn-input.mjs";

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

// The tools that forget or correct something in Cairn, whichever connection they
// come from. The turn that calls one names the very thing that has to be gone.
const FORGETS = new Set(["forget_in_cairn", "forget_memory", "correct_memory"]);
const forgets = (record) => record.type === "assistant" && Array.isArray(record.message?.content) &&
  record.message.content.some((block) => block?.type === "tool_use" && FORGETS.has(`${block.name}`.split("__").at(-1)));

// Escape stops a turn and begins none, although Claude Code writes that down like
// words of the person.
const stopped = (record, message) => message?.role === "user" && record.promptSource === undefined &&
  message.content.startsWith("[Request interrupted by user");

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
      if (record && ((opensTurn(record) && (prompt === undefined || ![undefined, prompt].includes(record.promptId))) ||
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
 * - `turnState.finished` tells whether the assistant ended the person's last turn.
 */
export function turnWindow(jsonl, sessionId, { turnState = {}, pluginRoot, later = "" } = {}) {
  const messages = [], questions = new Map(), sent = new Set(), byProgram = new Set(), lines = jsonl.split("\n");
  // A program can write into the same conversation at the same time. Its turns are its own.
  const programState = {};
  let state = turnState, kept;
  const read = (line) => transcriptWindow(line, sessionId, { turnState: state, pluginRoot })[0];
  // What is said during a turn never ends one of our own skills. In such a turn
  // it is withheld like the rest, for example the words given to a forget.
  const readDuring = ({ id, role, texts, at, during_turn }) => {
    const own = state.ownSkillTurn === true;
    // Text that a hook put beside the words of the person is not theirs. Every
    // part is masked, and once more when they are together.
    const content = redactSecrets(texts.filter((text) => typeof text === "string").filter((text, index) =>
      index === 0 || machineUserRecord({ message: { content: text } }) === null).map(redactSecrets).join("\n"));
    const message = read(JSON.stringify({ type: role, uuid: id, timestamp: at, message: { content } }));
    state.ownSkillTurn ||= own;
    return message && { ...message, ...(during_turn ? { during_turn } : {}), withheld: message.withheld || own };
  };
  let nextOffset = 0, turnStart = 0;
  for (const [lineIndex, line] of lines.concat(later.split("\n")).entries()) {
    if (lineIndex === lines.length) {
      // From here on it only matters whether the turn that was running forgets something.
      kept = messages.length;
      turnState = { ...turnState };
    }
    const recordOffset = nextOffset;
    nextOffset += Buffer.byteLength(line) + 1;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object" || record.isSidechain === true) continue;
    // When a person goes on after a program that was cut off, Claude Code first closes
    // the program's turn with records of its own, which no longer name the program.
    const program = writtenForProgram(record) || (byProgram.has(record.parentUuid) && !opensTurn(record));
    if (program && record.uuid) byProgram.add(record.uuid);
    state = program ? programState : turnState;
    // The record of a slash command does not say who began it. After an answer it begins a turn.
    if (!program && (opensTurn(record) || (turnState.finished === true && record.type === "user" &&
        machineUserRecord(record) === "machine-wrapper"))) {
      if (kept !== undefined) break; // The next turn says nothing about this one.
      turnStart = messages.length;
    }
    if (!program && forgets(record)) {
      // What was said before the call, and like one of our own skills all that follows.
      for (const message of messages.slice(turnStart)) message.withheld = true;
      turnState.ownSkillTurn = true;
    }
    const add = (...found) => {
      for (const message of found) {
        messages.push({ ...message, recordOffset, withheld: message.withheld || program || sent.has(message.id) });
        // Left out only with a program's turn, the same words can still open one of the person's own.
        if (message.role === "user" && (!program || message.withheld)) sent.add(message.id);
      }
    };

    const typed = interjection(record);
    if (typed) {
      const { id, content } = typed;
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
    const message = ["user", "assistant"].includes(record.type) ? read(line) : undefined;
    if (own && stopped(record, message)) state.ownSkillTurn = message.withheld = true;
    if (message) {
      if (typeof record.uuid !== "string" || !record.uuid) message.id = createHash("sha256")
        .update(`${sessionId}\0${lineIndex}\0${message.role}\0${message.content}`).digest("hex");
      add(message);
    }
    if (opensTurn(record)) state.finished = false;
    else if (record.type === "assistant")
      state.finished = ![undefined, null, "tool_use", "pause_turn"].includes(record.message?.stop_reason);
  }
  return messages.slice(0, kept);
}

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

/** Where the next turn or a compaction begins in these bytes of a transcript, or undefined. */
export function nextTurn(bytes) {
  for (let at = 0; at < bytes.length;) {
    const newline = bytes.indexOf(0x0a, at);
    const end = newline < 0 ? bytes.length : newline;
    try {
      const record = JSON.parse(bytes.subarray(at, end).toString("utf8"));
      if (record && (opensTurn(record) || (record.type === "system" && record.subtype === "compact_boundary"))) return at;
    } catch { /* Not a whole record. */ }
    at = end + 1;
  }
}

/**
 * Like `transcriptWindow` with `includeOffsets`, and:
 * - what the person says during a turn, marked `during_turn`;
 * - records from a run that a program started are withheld;
 * - `turnState.finished` tells whether the assistant ended the last turn.
 */
export function turnWindow(jsonl, sessionId, { turnState = {}, pluginRoot } = {}) {
  const messages = [], questions = new Map(), sent = new Set();
  const read = (line) => transcriptWindow(line, sessionId, { turnState, pluginRoot })[0];
  // What is said during a turn never ends one of our own skills. In such a turn
  // it is withheld like the rest, for example the words given to a forget.
  const readDuring = ({ id, role, texts, at, during_turn }) => {
    const own = turnState.ownSkillTurn === true;
    // Every part is masked, and once more when they are together.
    const content = redactSecrets(texts.filter((text) => typeof text === "string").map(redactSecrets).join("\n"));
    const message = read(JSON.stringify({ type: role, uuid: id, timestamp: at, message: { content } }));
    turnState.ownSkillTurn ||= own;
    return message && { ...message, ...(during_turn ? { during_turn } : {}), withheld: message.withheld || own };
  };
  let nextOffset = 0;
  for (const [lineIndex, line] of jsonl.split("\n").entries()) {
    const recordOffset = nextOffset;
    nextOffset += Buffer.byteLength(line) + 1;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object") continue;
    const add = (...found) => messages.push(...found.map((message) => ({ ...message, recordOffset,
      withheld: message.withheld || writtenForProgram(record) || sent.has(message.id) })));

    const typed = interjection(record);
    if (typed) {
      const { id, content } = typed;
      const message = readDuring({ id, role: "user", at: record.timestamp, during_turn: "interjection",
        texts: typeof content === "string" ? [content] :
          (Array.isArray(content) ? content : []).filter((block) => block?.type === "text").map(({ text }) => text) });
      if (message) { add(message); sent.add(message.id); }
    }
    for (const pair of answeredQuestions(record, questions)) {
      const both = pair.map(readDuring);
      // The question or the answer alone would say something else.
      if (both.every((message) => message && !message.withheld)) add(...both);
    }
    noteQuestions(record, questions);

    const message = ["user", "assistant"].includes(record.type) ? read(line) : undefined;
    if (message) {
      if (typeof record.uuid !== "string" || !record.uuid) message.id = createHash("sha256")
        .update(`${sessionId}\0${lineIndex}\0${message.role}\0${message.content}`).digest("hex");
      add(message);
      if (message.role === "user") sent.add(message.id);
    }
    if (opensTurn(record)) turnState.finished = false;
    else if (record.type === "assistant" && record.isSidechain !== true)
      turnState.finished = ![undefined, null, "tool_use", "pause_turn"].includes(record.message?.stop_reason);
  }
  return messages;
}

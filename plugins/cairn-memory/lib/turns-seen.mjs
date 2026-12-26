// The turns that a hook saw while they were to be saved. A save sends no other turn,
// so what is said while saving is off, without a token or under another account is
// never sent later. Nothing has to notice that saving is off: while the plugin itself
// is off, no hook runs that could.
//
// The notes are empty directories under the plugin data directory, like those of
// lib/capture-due.mjs: no file is opened, and no text, path or id is stored. A name in
// "turns-seen" holds a hash of the session id, a hash of the turn's id, and a hash of
// the pause generation and account at that moment. The note of a prompt ends with the
// size of the transcript: Claude Code adds the prompt to it only after this hook.
//
// What the person types while the assistant answers waits, and begins a turn of its own
// later. The hook runs when it is typed, with the id of the turn that is running then. So
// each prompt leaves a second note, with "w" and a hash of the session id and its words in
// place of the turn's id. It goes with the save of that prompt, or, when that never comes,
// with the next save of one that did not wait.
//
// Claude Code applies an option, or a change of the plugin, before a hook of the next prompt
// at the latest. (A command typed with ! has no such hook: there it can still change until the
// turn ends.) A variable from its settings file changes at once. "off" in place of the last
// hash says that CAIRN_MEMORY_CAPTURE turned saving off during a part of the turn.
// A name in "turns-left-out" holds the time of a save and how many turns it left out.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dueAuthority, dueSession, makeRecord, recordNames, recordTime, removeRecord } from "./capture-due.mjs";

const SEEN = /^([a-f0-9]{32})\.(w?[a-f0-9]{32})\.([a-f0-9]{32}|off)(?:\.(\d{1,16}))?$/;
const LEFT_OUT = /^([1-9]\d{12})-([1-9]\d{0,8})-[a-f0-9-]{36}$/;
const SEEN_DAYS = 30; // Claude Code itself removes transcripts after 30 days by default.
const LEFT_OUT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const seenDirectory = (root) => join(root, "turns-seen");
const leftOutDirectory = (root) => join(root, "turns-left-out");
export const STARTED = dueSession("started"); // In place of a turn: when the conversation began.
// Undefined where Claude Code gives a turn no id: older versions do not.
export const turnKey = (promptId) => typeof promptId === "string" && promptId ? dueSession(promptId) : undefined;
export const wordsKey = (session, words) => "w" + dueSession(JSON.stringify([session, words.trim()]));
// Under what a turn is noted, and under what a save is owed that sends only noted turns.
export const turnAuthority = (generation, account) => dueAuthority(generation, account, "turns");

const note = (root, session, key, authority, size) =>
  makeRecord(root, seenDirectory, [dueSession(session), key, authority, ...(size === undefined ? [] : [size])].join("."));

/** Notes that this turn is to be saved. `size` is the transcript's when its prompt was sent. */
export async function noteTurn(root, { session_id: session, prompt_id: turn }, authority, size) {
  await note(root, session, turnKey(turn), authority, size);
}

/**
 * The same at the end of a turn or in its middle. What waited has an id that only these hooks give. But the
 * one before /compact has the id of that, which has no line yet, and which a fork writes on every line that it copied.
 */
export const noteLater = async (root, event, authority) =>
  event.hook_event_name === "PreCompact" && event.trigger !== "auto" ? undefined : noteTurn(root, event, authority);

/**
 * Notes that these words were typed while they were to be saved, in case they have to wait.
 * People type the same words again, so a note without a size would say nothing.
 */
export async function noteWords(root, { session_id: session, prompt: words }, authority, size) {
  if (typeof words === "string" && words.trim() && size !== undefined) await note(root, session, wordsKey(session, words), authority, size);
}

/**
 * Notes when a conversation began, where nothing else could record it. The time lets nothing be sent.
 * It tells what is older than the conversation, and stands in place of a size.
 */
export const noteStart = (root, { session_id: session }, at) => note(root, session, STARTED, STARTED, at);

/** Notes that this turn must not be sent, whatever else is noted about it, nor the words typed now. */
export async function leaveTurnOut(root, event) {
  const session = dueSession(event.session_id), turn = turnKey(event.prompt_id);
  await noteTurn(root, event, "off");
  // An earlier turn is over. One that was never to be saved needs no note to stay out.
  const earlier = (await recordNames(root, seenDirectory)).map((name) => SEEN.exec(name) ?? [])
    .filter(([, of, before]) => of === session && before !== turn);
  const saved = new Set(earlier.filter(([, , , by]) => by !== "off").map(([, , before]) => before));
  await forgetTurns(root, session, [...earlier.map(([, , before]) => before).filter((before) => !saved.has(before)),
    ...(typeof event.prompt === "string" ? [wordsKey(event.session_id, event.prompt)] : [])]);
}

export const anyTurnNoted = async (root) => (await recordNames(root, seenDirectory)).some((name) => !name.includes(STARTED));

/**
 * What is noted about a conversation. `turns`: "off", or the smallest size that a note
 * with `exact` holds, or Infinity when only `authority` is known. `words`: every size with
 * which they were noted under `exact`. `started`: when it began, if that is noted here.
 */
export async function seenTurns(root, session, authority, exact) {
  const turns = new Map(), words = new Map();
  let started;
  for (const name of await recordNames(root, seenDirectory)) {
    const [, of, turn, by, size] = SEEN.exec(name) ?? [];
    if (of !== session || turns.get(turn) === "off") continue;
    if (turn === STARTED) started = Number(size);
    else if (turn.startsWith("w")) {
      if (by === exact) words.set(turn, [...words.get(turn) ?? [], Number(size)]);
    } else if (by === "off") turns.set(turn, "off");
    else if (by === authority || by === exact)
      turns.set(turn, Math.min(turns.get(turn) ?? Infinity, by === exact && size !== undefined ? Number(size) : Infinity));
  }
  return { turns, words, started };
}

/**
 * Nothing more is asked about these turns: they were saved, or are never sent. Nor about
 * the words that were `used`, or typed before the transcript had the size `before`.
 */
export async function forgetTurns(root, session, turns, { used = [], before = 0 } = {}) {
  const done = new Set(turns), words = new Set(used.map((one) => one.join()));
  if (done.size === 0 && words.size === 0 && before === 0) return;
  for (const name of await recordNames(root, seenDirectory)) {
    const [, of, turn, , size] = SEEN.exec(name) ?? [];
    if (of === session && (done.has(turn) || words.has(`${turn},${size}`) || (turn.startsWith("w") && Number(size) < before)))
      await removeRecord(root, seenDirectory, name);
  }
}

/** Removes the notes of turns that no save has asked about for a month. */
export async function forgetOldTurns(root, now = Date.now()) {
  for (const name of await recordNames(root, seenDirectory)) {
    if (!SEEN.test(name)) continue;
    if (now - await recordTime(root, seenDirectory, name) > SEEN_DAYS * DAY_MS) await removeRecord(root, seenDirectory, name);
  }
}

/** Counts turns that were left out because no hook had seen them. */
export async function noteLeftOut(root, count, now = Date.now()) {
  if (count > 0) await makeRecord(root, leftOutDirectory, `${now}-${count}-${randomUUID()}`);
}

/** How many turns were left out in the last days. Older records are removed. */
export async function leftOutTurns(root, now = Date.now()) {
  let count = 0;
  for (const name of await recordNames(root, leftOutDirectory)) {
    const [, at, turns] = LEFT_OUT.exec(name) ?? [];
    if (at === undefined) continue;
    if (now - Number(at) > LEFT_OUT_DAYS * DAY_MS) await removeRecord(root, leftOutDirectory, name);
    else count += Number(turns);
  }
  return count;
}

// Saves that are still owed, so that a turn which could not be saved is made up
// later, and a save that never started leaves a trace.
//
// The records are empty directories under the plugin data directory: no file is
// opened, and no text, path or session id is stored. A name in "capture-due"
// holds a hash of the session id, the transcript's size when the turn was due,
// and a hash of the pause generation and account at that moment. The size bounds
// what may be made up: text typed after it, for example while capture was off,
// is never part of it. After a pause, or under another account, the last hash no
// longer matches and nothing is made up.
// A name in "capture-missed" holds only the time of a save that never started.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rmdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const DUE = /^([a-f0-9]{32})\.([1-9]\d{0,15})\.([a-f0-9]{32})$/;
const MISSED = /^([1-9]\d{12})-[a-f0-9-]{36}$/;
const DUE_DAYS = 30; // Claude Code itself removes transcripts after 30 days by default.
const MISSED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const dueDirectory = (root) => join(root, "capture-due");
const missedDirectory = (root) => join(root, "capture-missed");
const shortHash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 32);
// A relative data path must never create anything in the user's project.
export const recordNames = (root, directory) => root && isAbsolute(root) ? readdir(directory(root)).catch(() => []) : [];
export const makeRecord = async (root, directory, name) => {
  if (root && isAbsolute(root)) await mkdir(join(directory(root), name), { recursive: true, mode: 0o700 });
};

export const removeRecord = (root, directory, name) => rmdir(join(directory(root), name)).catch(() => {});
export const recordTime = (root, directory, name) => stat(join(directory(root), name)).then(({ mtimeMs }) => mtimeMs, () => undefined);

export const dueSession = (sessionId) => shortHash(sessionId);
export const dueAuthority = (generation, account, ...more) => shortHash(JSON.stringify([generation, account, ...more]));

/** How long a transcript is now, or undefined. */
export const transcriptSize = (event) => stat(event.transcript_path).then(({ size }) => size, () => undefined);

/** Records that the transcript is due up to `end`, by default all of it. Returns that end. */
export async function markDue(root, event, authority, end) {
  end ??= (await stat(event.transcript_path)).size;
  if (end > 0) await makeRecord(root, dueDirectory, `${dueSession(event.session_id)}.${end}.${authority}`);
  return end;
}

/**
 * Everything due up to `end` was saved, or was refused for good. What is owed under
 * another authority stays: a late save of one account settles nothing for another.
 */
export async function settleDue(root, session, end, authority) {
  for (const name of await recordNames(root, dueDirectory)) {
    const due = DUE.exec(name);
    if (due?.[1] === session && Number(due[2]) <= end && [undefined, due[3]].includes(authority))
      await removeRecord(root, dueDirectory, name);
  }
}

/** The latest due record of each session under each authority, newest first. */
export async function dueSaves(root, now = Date.now()) {
  const latest = new Map();
  for (const name of await recordNames(root, dueDirectory)) {
    const due = DUE.exec(name);
    if (!due) continue;
    const at = await recordTime(root, dueDirectory, name);
    if (at === undefined) continue; // Settled meanwhile.
    if (now - at > DUE_DAYS * DAY_MS) { await removeRecord(root, dueDirectory, name); continue; }
    const [, session, size, authority] = due, end = Number(size), key = session + authority;
    if (!(latest.get(key)?.end >= end)) latest.set(key, { session, end, authority, at });
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

/** Records a save that never started, for example on a very busy computer. */
export async function noteMissed(root, now = Date.now()) {
  await makeRecord(root, missedDirectory, `${now}-${randomUUID()}`);
  await missedSaves(root, now);
}

/** How many saves never started in the last days. Older records are removed. */
export async function missedSaves(root, now = Date.now()) {
  let count = 0;
  for (const name of await recordNames(root, missedDirectory)) {
    const at = MISSED.exec(name)?.[1];
    if (at === undefined) continue;
    if (now - Number(at) > MISSED_DAYS * DAY_MS) await removeRecord(root, missedDirectory, name);
    else count += 1;
  }
  return count;
}

import { AsyncLocalStorage } from "node:async_hooks";
import { recordLastCapture, recordUnread } from "./installed-state.mjs";
import { randomBytes } from "node:crypto";
import { completeHostedPauseRotation } from '../client/hosted-pause.mjs';
import { transcriptDigest } from "./digest.mjs";
import { checkedPath } from "../client/private-state.mjs";
import { stateLock } from "../client/state-lock.mjs";
import { hash, planBatches } from "../client/common-profile.mjs";
import { cursorPath, readCursor, publishCursor, initialCursor, leaveTurnOut, turnsLeftOut } from "./cursor.mjs";
import { MAX_LINE, MAX_READ, PARSER_REVISION, verifyHeader, parseLine } from "./parser.mjs";
import { openSource, readBytes } from "./source.mjs";
import { codexControl, startIfArmed } from "./tripwire.mjs";

// Stubs only in CX-3. Installed transport enablement belongs to CX-4/LAC/CX-5.
// The hook may consume an unread prefix before it freezes a worker range.
const hookScan = new AsyncLocalStorage();
export const withHookScan = (summary, work) => hookScan.run(summary, work);
const WINDOW = MAX_READ - MAX_LINE - 1024; // header + anchor + boundary tail checks fit read budget
const terminal = new Set(["complete", "duplicate", "empty"]);
const closed = (x, allowed) =>
  x &&
  typeof x === "object" &&
  !Array.isArray(x) &&
  Object.keys(x).every((k) => allowed.includes(k));
export const fileId = (stat, path) => hash(path, stat.dev, stat.ino);
// What a hook sees of its file: no content.
export async function seenSource(path) {
  const source = await openSource(path);
  try {
    const stat = await source.stat();
    return { size: stat.size, file: fileId(stat, path) };
  } finally {
    await source.close();
  }
}
const wireBinding = (b) => ({
  projectId: b.projectId,
  sessionId: hash("wire-session-v1", "codex", b.sessionId),
});
export const bindingId = binding => hash(binding.targetId, binding.projectId, wireBinding(binding).sessionId);
function account(s, records, start, end) {
  for (const r of records.filter((r) => r.start >= start && r.end <= end)) {
    if (r.user) {
      if (r.unread || r.leftOut) s.suppressReplies = true;
      else delete s.suppressReplies;
    }
    if (r.message) {
      s.accepted += r.end - r.start;
      s.truncated += Number(r.truncated);
      s.normalizedUnits += r.normalizedUnits;
      s.submittedUnits += r.submittedUnits;
    } else s.skipped[r.reason] += r.end - r.start;
  }
  s.offset = end;
}
export const stopped = cursor => cursor?.status === "unsupported_format" &&
  (!cursor.parserRevision || cursor.parserRevision === PARSER_REVISION);

// `frozen`: these bytes are a range that is being sent, perhaps begun by an earlier version.
// `leftOut`: tells which turns to leave out. A frozen range stays as it was.
function scan(bytes, start, binding, { epoch, discard, discardReason, suppressReplies: suppress = false }, { frozen = false, leftOut } = {}) {
  let messages = false, directEnd = start;
  const records = [];
  let at = 0;
  while (at < bytes.length) {
    const nl = bytes.indexOf(10, at);
    if (discard) {
      const end = nl < 0 ? bytes.length : nl + 1;
      records.push({ start: start + at, end: start + end, reason: discardReason });
      at = end;
      discard = nl < 0;
      if (discard) break;
      discardReason = null;
      continue;
    }
    if (nl < 0 && bytes.length - at <= MAX_LINE) break;
    const end = nl < 0 ? bytes.length : nl + 1;
    if (end - at > MAX_LINE) {
      records.push({ start: start + at, end: start + end, reason: "oversized" });
      discard = nl < 0;
      discardReason = discard ? "oversized" : null;
    } else {
      let record, user = false;
      try {
        record = parseLine(bytes.subarray(at, nl), {
          sessionId: binding.sessionId,
          wireSessionId: wireBinding(binding).sessionId,
          epoch, frozen, leftOut, start: start + at, end: start + end,
          onUser: unread => { user = true; suppress = unread; },
        });
      } catch (error) {
        // Keep an already excluded prefix excluded across a parser update.
        if (directEnd > start && error.message === "unsupported_format")
          return { records, directEnd, stopped: true };
        throw error;
      }
      // A later parser may understand this record. Keep it out of any
      // replayable manifest, even when no message preceded it.
      if (user) {
        record.user = true;
        if (suppress && !record.leftOut) record.unread = true;
      }
      if ((record.unread || record.leftOut) && messages) break;
      if (suppress && record.message) {
        records.push({ start: record.start, end: record.end, reason: "non_conversation" });
      } else records.push(record);
      if (record.unread || suppress) directEnd = record.end;
      if (records.at(-1).message) messages = true;
    }
    at = end;
  }
  return { records, end: start + at, discard, discardReason, directEnd };
}

// The tools that forget or correct something in Cairn. The Claude Code plugin and local mode
// have the same list.
const EDITS = ["forget_memory", "correct_memory", "forget_in_cairn"];
const edits = (name) => typeof name === "string" && EDITS.includes(name.split("__").at(-1));
const LOOK = 64 * 1024 * 1024;

// The turn of a row in which Codex calls such a tool. A call that was stopped leaves no item,
// and one that a script makes leaves only the script. Words that name a tool are no call.
function forgettingTurn(line, sessionId) {
  let row;
  try { row = JSON.parse(line); } catch { return undefined; }
  const p = row?.payload;
  if (row?.type === "event_msg")
    return p?.type === "item_completed" && p.thread_id === sessionId &&
      p.item?.type === "McpToolCall" && edits(p.item.tool) ? p.turn_id : undefined;
  if (row?.type !== "response_item") return undefined;
  const names = p?.type === "function_call" ? [p.name]
    : p?.type === "custom_tool_call" && typeof p.input === "string"
      ? Array.from(p.input.matchAll(/\btools\s*[?.[]+\s*["'`]?(\w+)/g), (m) => m[1]) : [];
  return names.some(edits) ? p.internal_chat_message_metadata_passthrough?.turn_id : undefined;
}

// The turns from `start` on in which something is forgotten. Such a turn names what has to go.
// The call comes after the words that ask for it, often past the end that the hook released, so
// this looks on to the end of the file. Past 64 MiB the next window looks; the words may have
// been sent by then.
async function forgettingTurns(file, start, size, sessionId) {
  const turns = new Set(), end = Math.min(size, start + LOOK);
  const buffer = Buffer.alloc(Math.min(MAX_READ, end - start));
  for (let at = start; at < end; ) {
    const piece = buffer.subarray(0, end - at);
    let read = 0;
    for (let more = 1; more && read < piece.length; read += more)
      more = (await file.read(piece, read, piece.length - read, at + read)).bytesRead;
    if (read < piece.length) break; // The reader deals with a file that has become shorter.
    const lines = piece.subarray(0, piece.lastIndexOf(10) + 1);
    for (const name of EDITS) {
      for (let hit = 0; (hit = lines.indexOf(name, hit)) >= 0; ) {
        const from = lines.lastIndexOf(10, hit) + 1;
        hit = lines.indexOf(10, hit);
        if (hit - from < MAX_LINE) turns.add(forgettingTurn(lines.toString("utf8", from, hit), sessionId));
      }
    }
    // The next piece begins with the line that this one cuts off, unless that line is too long.
    at += lines.length || piece.length;
  }
  return turns;
}

async function prepared(binding, options, action) {
  const { root, targetId, sessionId, projectId, path } = binding;
  if (
    !/^[a-f0-9]{64}$/.test(targetId) ||
    !/^[a-f0-9]{64}$/.test(projectId) ||
    typeof sessionId !== "string" ||
    !sessionId ||
    sessionId.length > 200 ||
    !sessionId.isWellFormed()
  )
    throw new Error("invalid_binding");
  await checkedPath(root, { directory: true });
  // Hosted cursor adoption uses the root's repaired generation on every target.
  // Stub/local workers retain their released behavior and do not read hosted state.
  if (options.hosted) await completeHostedPauseRotation({ root },
    { signal: options.signal, deadlineMs: options.deadlineMs });
  const cp = cursorPath(root, targetId, sessionId);
  return stateLock(
    cp.replace(/\.json$/, ".lock"),
    async () => {
      // A launched worker reads what the hooks have released of its own file. Only a hook
      // moves the session to another file, sets a boundary or moves the end forward. A worker
      // with "release" does the last one for a hook that could not write in time, and only for
      // the file and to the end that this hook saw.
      const { launched } = options;
      if (launched) launched.entered = true;
      let s = await readCursor(cp, { recover: options.reset });
      let prior = s ? structuredClone(s) : null;
      const save = async () => {
        if (s.version === 1) return;
        await publishCursor(cp, s, prior);
        prior = structuredClone(s);
      };
      const stop = async () => {
        s.status = "unsupported_format";
        s.parserRevision = PARSER_REVISION;
        await save();
        return { status: s.status, state: s };
      };
      if (stopped(s) && (!options.reset || s.hookRefused)) return { status: s.status, state: s };
      if (s?.parserRevision) {
        delete s.parserRevision;
        s.status = s.pending ? "pending" : "idle";
      }
      const control = await codexControl(root);
      const opaque = bindingId(binding);
      if (
        options.byteEnd !== undefined &&
        (!Number.isSafeInteger(options.byteEnd) || options.byteEnd < 0)
      )
        throw new Error("invalid_byte_end");
      if (
        !options.reset &&
        options.byteEnd !== undefined &&
        s &&
        (s.binding !== opaque || options.byteEnd < s.offset)
      )
        return { status: "superseded", state: s };
      if (
        !options.reset &&
        (s?.status === "invalid_reply" || (s?.status === "digest_key_reset" && !s.anchor))
      )
        return { status: s.status, state: s };
      if (!options.reset && (control.paused || !control.valid))
        return { status: "paused", state: s };
      let file;
      try {
        file = await openSource(path);
      } catch (error) {
        if (s && !launched) {
          s.status = "source_unavailable";
          s.unconfirmedTail = true;
          await save();
        }
        return { status: "source_unavailable", state: s };
      }
      try {
        const stat = await file.stat();
        const size = stat.size;
        const id = fileId(stat, path);
        const end = Math.min(options.byteEnd ?? size, launched && launched.release !== id ? (s?.observedEnd ?? 0) : size, size);
        if (!Number.isSafeInteger(end) || end < 0) throw new Error("invalid_byte_end");
        let digest;
        try {
          digest = await transcriptDigest(binding);
        } catch (error) {
          if (!options.reset || !["digest_key_invalid", "state_too_large"].includes(error.message))
            throw error;
        }
        if (!s) s = initialCursor(opaque, id, control.generation, control.arm);
        if (launched && s.file !== id) return { status: "superseded", state: s };
        async function boundary(reason, newEpoch = false) {
          if (launched) return { status: "superseded", state: s };
          const quotaRefusal = s.quotaRefusal;
          if (newEpoch) {
            s = initialCursor(opaque, id, control.generation, control.arm);
            if (prior?.suppressReplies) s.suppressReplies = true;
            s.epoch = (prior?.epoch ?? randomBytes(6).readUIntBE(0, 6)) + 1;
          }
          s.skipped[reason] += size - s.offset;
          s.offset = size;
          s.observedEnd = size;
          s.generation =
            control.paused || !control.valid
              ? "legacy-" + hash("paused-reset", control.generation)
              : control.generation;
          s.arm = control.arm;
          s.pending = null;
          s.quotaRefusal = quotaRefusal;
          s.notBefore = 0;
          s.discard = size > 0 && (await readBytes(file, size - 1, size))[0] !== 10;
          s.discardReason = s.discard ? reason : null;
          s.status = reason;
          s.unconfirmedTail = true;
          const start = Math.max(0, size - 256);
          s.anchor = digest
            ? { start, end: size, digest: digest(await readBytes(file, start, size)) }
            : null;
          await save();
          return { status: reason, state: s };
        }
        if (options.reset) {
          const generation =
            control.paused || !control.valid
              ? "legacy-" + hash("paused-reset", control.generation)
              : control.generation;
          const sameBoundary =
            prior?.version === 2 &&
            s.binding === opaque &&
            s.file === id &&
            s.offset === size &&
            s.generation === generation &&
            s.arm === control.arm &&
            !s.pending;
          if (!digest || (s.status === "digest_key_reset" && !s.anchor)) {
            // Publish content-free EOF intent BEFORE replacing the corrupt root key.
            if (!(sameBoundary && s.status === "digest_key_reset" && !s.anchor))
              await boundary("digest_key_reset", true);
            digest ??= await transcriptDigest(binding, { repair: true });
            const start = Math.max(0, size - 256);
            s.anchor = { start, end: size, digest: digest(await readBytes(file, start, size)) };
            await save();
            return { status: "digest_key_reset", state: s };
          }
          if (
            prior?.version === 2 &&
            ["state_reset", "digest_key_reset"].includes(s.status) &&
            s.binding === opaque &&
            s.file === id &&
            s.offset === size &&
            s.generation === generation &&
            s.arm === control.arm &&
            !s.pending &&
            s.anchor &&
            digest(await readBytes(file, s.anchor.start, s.anchor.end)) === s.anchor.digest
          )
            return { status: s.status, state: s };
          return await boundary("state_reset", true);
        }
        if (s.version === 1) return await boundary("digest_migrated", true);
        if (s.binding !== opaque) return await boundary("binding_changed", true);
        if (s.status === "invalid_reply")
          return { status: s.status, state: s };
        if (options.byteEnd !== undefined && end < s.offset)
          return { status: "superseded", state: s };
        const header = await readBytes(file, 0, Math.min(size, MAX_LINE));
        const nl = header.indexOf(10);
        if (nl < 0) {
          if (size > MAX_LINE) return await stop();
          return { status: "partial_tail", state: s };
        }
        try {
          verifyHeader(header.subarray(0, nl), sessionId, options);
        } catch (error) {
          if (error.message === "creator_unqualified") {
            if (await options.qualifyCreator?.(error.version) !== true)
              return { status: "creator_unqualified", state: s };
            verifyHeader(header.subarray(0, nl), sessionId, { qualifiedCreatorVersion: error.version });
          } else {
            if (error.formatProblem) return await stop();
            s.status = "unsupported_format";
            await save();
            return { status: s.status, state: s };
          }
        }

        if (s.file !== id || size < s.offset || (s.pending && size < s.pending.end))
          return await boundary("source_changed", true);
        if (
          s.anchor &&
          digest(await readBytes(file, s.anchor.start, s.anchor.end)) !== s.anchor.digest
        )
          return await boundary("source_changed", true);
        // A session's first observation, and the first after any pause, resume or broken
        // tripwire, is its boundary: nothing written before it is sent.
        if (!prior || s.generation !== control.generation || s.arm !== control.arm)
          return await boundary("pause_boundary");
        if (s.pending && options.byteEnd !== undefined && options.byteEnd < s.pending.end)
          return { status: "pending", state: s };
        // A hook releases the text up to the size that it sees. A shorter file lowers the end.
        s.observedEnd = Math.max(end, Math.min(s.observedEnd, size));
        s.unconfirmedTail = true;
        let bytes, scanned, batches;
        if (s.pending) {
          bytes = await readBytes(file, s.pending.start, s.pending.end);
          if (digest(bytes) !== s.pending.digest) return await boundary("source_changed", true);
          scanned = scan(bytes, s.pending.start, binding, s, { frozen: true });
          // discard applies only at the pending start; acknowledgement stores its final value on
          // completion.
          batches = planBatches(
            scanned.records,
            wireBinding(binding),
            s.epoch,
            s.pending.start,
            scanned.end,
          );
          if (
            hash(batches.map((b) => ({ end: b.end, eventId: b.eventId }))) !==
            hash(s.pending.batches)
          )
            throw new Error("cursor_manifest_mismatch");
          // Keep the end that this hook saw; its worker goes on from the frozen range.
          if (!action) await save();
        } else {
          let start = s.offset;
          bytes = await readBytes(file, start, Math.min(end, start + WINDOW));
          // Both after the text was read: the hook of a program's turn wrote its line before that
          // text. The list keeps the rest of a turn out when it is read without the call.
          const known = await turnsLeftOut(cp);
          for (const turn of await forgettingTurns(file, start, size, sessionId))
            if (!known?.(turn)) await leaveTurnOut(cp, turn);
          const leftOut = await turnsLeftOut(cp);
          try {
            scanned = scan(bytes, start, binding, s, { leftOut });
          } catch {
            return await stop();
          }
          if (scanned.directEnd > start) {
            const through = scanned.directEnd;
            const summary = options.summary ?? hookScan.getStore();
            if (summary && scanned.records.some(r => r.unread && r.end <= through)) summary.unread = true;
            account(s, scanned.records, start, through);
            const anchorStart = Math.max(start, through - 256);
            s.anchor = { start: anchorStart, end: through,
              digest: digest(bytes.subarray(anchorStart - start, through - start)) };
            s.discard = false;
            s.discardReason = null;
            s.status = "excluded";
            if (scanned.stopped) return await stop();
            scanned.records = scanned.records.filter(record => record.start >= through);
            bytes = bytes.subarray(through - start);
            start = through;
            if (!scanned.records.length) {
              await save();
              // The hook only hands off pending.end. No range is frozen on
              // disk when the next window begins exactly at this position.
              if (!action && (summary?.unread || (start < end && bytes.length + through < end)))
                return { status: "pending", state: { ...s, pending: { end: through } } };
              return { status: s.status, state: s };
            }
          }
          batches = planBatches(scanned.records, wireBinding(binding), s.epoch, start, scanned.end);
          if (!batches.length) {
            s.status =
              start < end
                ? "partial_tail"
                : [
                      "pause_boundary",
                      "source_changed",
                      "state_reset",
                      "binding_changed",
                      "digest_migrated",
                      "digest_key_reset",
                      "excluded",
                    ].includes(s.status)
                  ? s.status
                  : "idle";
            await save();
            return { status: s.status, state: s };
          }
          s.pending = {
            start,
            end: scanned.end,
            digest: digest(bytes.subarray(0, scanned.end - start)),
            batches: batches.map((b) => ({ end: b.end, eventId: b.eventId })),
            next: 0,
            discard: scanned.discard,
            discardReason: scanned.discardReason,
          };
          s.status = "pending";
          // Freeze before launcher/worker dispatch. No source text is persisted.
          await save();
        }
        return action
          ? await action({ s, save, batches, records: scanned.records, bytes, stat, digest })
          : { status: "pending", state: s };
      } finally {
        await file.close();
      }
    },
    options,
  );
}

// Hook privacy signals override even an existing, retryable format stop.
// Never parse the transcript to establish this refusal.
export async function stopCapture(binding, permanent) {
  const { root, targetId, sessionId, projectId, path } = binding;
  const cp = cursorPath(root, targetId, sessionId);
  await checkedPath(root, { directory: true });
  return stateLock(cp.replace(/\.json$/, ".lock"), async () => {
    const previous = await readCursor(cp);
    if (stopped(previous) && (!permanent || previous.hookRefused)) return;
    let cursor = previous && { ...previous, version: 2 };
    if (!cursor) {
      const control = await codexControl(root);
      const begin = file => initialCursor(bindingId(binding), file, control.generation, control.arm);
      let file;
      try { file = path ? await openSource(path) : undefined; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!file) {
        // The refusal also holds for a transcript that comes later.
        if (!permanent) return;
        cursor = begin(hash("no-transcript"));
      } else try {
        const stat = await file.stat();
        cursor = begin(fileId(stat, path));
        cursor.skipped.pause_boundary = cursor.offset = cursor.observedEnd = stat.size;
        cursor.discard = stat.size > 0 && (await readBytes(file, stat.size - 1, stat.size))[0] !== 10;
        cursor.discardReason = cursor.discard ? "pause_boundary" : null;
      } finally { await file.close(); }
    }
    cursor.status = "unsupported_format";
    if (permanent) { delete cursor.parserRevision; cursor.hookRefused = true; }
    else cursor.parserRevision = PARSER_REVISION;
    await publishCursor(cp, cursor, previous);
  });
}

export const prepareCapture = (binding, options = {}) => prepared(binding, options);
// SessionStart needs a pause boundary, not a transcript parse/history upload.
export async function establishPauseBoundary(binding, options = {}) {
  const cp = cursorPath(binding.root, binding.targetId, binding.sessionId);
  await checkedPath(binding.root, { directory: true });
  return stateLock(
    cp.replace(/\.json$/, ".lock"),
    async () => {
      const control = await codexControl(binding.root),
        previous = await readCursor(cp);
      if (
        previous?.status === "invalid_reply" || stopped(previous) ||
        (previous?.status === "digest_key_reset" && !previous.anchor)
      )
        return { status: previous.status, state: previous };
      if (control.paused || !control.valid) return { status: "paused" };
      const opaque = bindingId(binding);
      const changed = previous && previous.binding !== opaque;
      const migration = previous?.version === 1;
      const source = await openSource(binding.path);
      try {
        const stat = await source.stat(),
          id = fileId(stat, binding.path);
        if (!changed && !migration && previous?.generation === control.generation &&
            previous.arm === control.arm && (previous.file === id || previous.pending))
          return { status: "context_unavailable" };
        const digest = await transcriptDigest(binding);
        const replaced =
          previous && (changed || migration || previous.file !== id || stat.size < previous.offset);
        const s =
          !previous || replaced
            ? initialCursor(opaque, id, control.generation, control.arm)
            : structuredClone(previous);
        delete s.parserRevision;
        if (previous?.suppressReplies) s.suppressReplies = true;
        if (replaced) s.epoch = previous.epoch + 1;
        const reason = changed
          ? "binding_changed"
          : migration
            ? "digest_migrated"
            : replaced
              ? "source_changed"
              : "pause_boundary";
        s.skipped[reason] += stat.size - s.offset;
        s.offset = stat.size;
        s.observedEnd = stat.size;
        s.generation = control.generation;
        s.arm = control.arm;
        s.pending = null;
        s.quotaRefusal = previous?.quotaRefusal ?? null;
        s.notBefore = 0;
        s.status = reason;
        const tail = stat.size
          ? await readBytes(source, stat.size - 1, stat.size)
          : Buffer.alloc(0);
        s.discard = stat.size > 0 && tail[0] !== 10;
        s.discardReason = s.discard ? reason : null;
        s.anchor = stat.size
          ? { start: stat.size - 1, end: stat.size, digest: digest(tail) }
          : null;
        await publishCursor(cp, s, previous);
        return { status: reason, state: s };
      } finally {
        await source.close();
      }
    },
    options,
  );
}
export function resetCapture(binding, { hostsStopped, confirm, ...options } = {}) {
  if (hostsStopped !== true || confirm !== true) throw new Error("reset_requires_stopped_workers");
  return prepared(binding, { ...options, reset: true });
}

const CAPTURE_WINDOW_SLICES = 4096;

/** Stub seam: capture(body,{signal}) plus synchronous confirmed-termination query.
 * Every real local/hosted adapter must implement cancellation and idempotency.
 */
export async function runWorker(
  binding,
  {
    transport,
    guard,
    mode = "hosted-stub",
    now = Date.now,
    requestMs,
    overallMs,
    beforeDispatch,
    // Internal seam for bounded synthetic window tests.
    captureWindowSlices = CAPTURE_WINDOW_SLICES,
    ...options
  } = {},
) {
  if (!["hosted", "hosted-stub", "local-stub"].includes(mode) || !transport || !guard)
    return { status: "transport_unavailable" };
  if (!Number.isSafeInteger(captureWindowSlices) || captureWindowSlices < 1 ||
      captureWindowSlices > CAPTURE_WINDOW_SLICES) throw new Error("invalid_window_limit");
  requestMs ??= mode === "local-stub" ? 150000 : 25000;
  overallMs ??= mode === "local-stub" ? 155000 : 60000;
  if (
    requestMs < 1 ||
    requestMs > (mode === "local-stub" ? 150000 : 25000) ||
    overallMs < 1 ||
    overallMs > (mode === "local-stub" ? 155000 : 60000)
  )
    throw new Error("invalid_worker_deadline");
  const started = now();
  const deadlineMs = Math.min(options.deadlineMs ?? Infinity, performance.now() + overallMs);
  let lastCapture;
  const summary = { unread: options.unread === true };
  const readWindow = (byteEnd, launched) => prepared(binding, { ...options, summary, byteEnd, launched, deadlineMs, hosted: mode === 'hosted' }, async ({ s, save, batches, records, bytes, stat, digest }) => {
    if (records.some(r => r.message)) summary.messages = true;
    if (s.quotaRefusal && !s.quotaRefusal.latched) {
      try {
        const latch = await guard.refuse({ resetAt: s.quotaRefusal.resetAt });
        s.quotaRefusal.latched = latch?.code === "quota_reached";
      } catch {
        /* Keep the durable refusal intent; never dispatch before its latch. */
      }
      if (s.quotaRefusal.reservationId && s.quotaRefusal.terminated) {
        try {
          await guard.release(s.quotaRefusal.reservationId, { terminated: true });
          s.quotaRefusal.reservationId = null;
        } catch {
          /* A confirmed termination can be retried without billing refund. */
        }
      }
      s.status = "quota_reached";
      await save();
      return { status: s.status, state: s };
    }
    if (s.quotaRefusal?.reservationId && s.quotaRefusal.terminated) {
      await guard.release(s.quotaRefusal.reservationId, { terminated: true });
      s.quotaRefusal.reservationId = null;
      await save();
    }
    if (s.notBefore > now()) return { status: s.status, state: s };
    // Number only sent batches. Metadata windows may split a large frozen
    // range, but the existing manifests, event IDs and batch boundaries stay.
    const sent = batches.filter(batch => batch.body);
    // Time is a record attribute, attached only after the legacy byte-size
    // planner has frozen boundaries. It must not split an existing batch.
    const times = new Map(records.filter(record => record.message && record.occurred_at !== undefined)
      .map(record => [record.message.id, record.occurred_at]));
    let dispatched = 0;
    while (s.pending.next < batches.length) {
      const b = batches[s.pending.next];
      if (b.body) {
        if (now() - started + requestMs > overallMs) {
          s.status = "deadline";
          await save();
          return { status: s.status, state: s };
        }
        if (mode === "local-stub" && dispatched) {
          s.status = "batch_limit";
          await save();
          return { status: s.status, state: s };
        }
        await beforeDispatch?.(b);
        // Re-open the authorized name just before sending; file replacement cannot reuse the frozen
        // range.
        const check = await openSource(binding.path);
        try {
          const current = await check.stat();
          // Identity/metadata fencing after the bounded digest read. A concurrent
          // append or mutation defers further dispatch to a fresh authorized hook.
          if (
            fileId(current, binding.path) !== s.file ||
            current.size < s.pending.end ||
            current.mtimeMs !== stat.mtimeMs ||
            current.ctimeMs !== stat.ctimeMs
          ) {
            s.status = "source_changed";
            await save();
            return { status: s.status, state: s };
          }
        } finally {
          await check.close();
        }
        const permit = await guard.reserve();
        if (!permit.ok) {
          s.status = permit.code;
          await save();
          return { status: s.status, state: s };
        }
        const abort = new AbortController();
        let timer,
          began = false,
          reply,
          failure = null,
          refusalObserved = false;
        try {
          const gate = await guard.dispatch(permit.id, () =>
            startIfArmed(binding.root, s.generation, s.arm, () => {
              if (now() - started + requestMs > overallMs) throw new Error("deadline");
              began = true;
              const requestDeadlineMs = Math.min(deadlineMs, performance.now() + requestMs);
              const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => {
                  abort.abort();
                  reject(new Error("timeout"));
                }, requestMs);
              });
              const index = sent.indexOf(b), group = Math.floor(index / captureWindowSlices) * captureWindowSlices;
              const body = { ...b.body,
                messages: b.body.messages.map(message => times.has(message.id) ?
                  { ...message, occurred_at: times.get(message.id) } : message),
                window: {
                  id: hash(wireBinding(binding).sessionId, group === 0 ? s.pending.start : sent[group].start),
                  slice: index - group + 1,
                  slices: Math.min(captureWindowSlices, sent.length - group),
                  // Every admitted Codex session already has an EOF boundary.
                  initial: false,
                },
                sent_at: new Date(now()).toISOString(),
              };
              return Promise.race([transport.capture(body, { signal: abort.signal,
                ...(mode === 'hosted' ? { generation: s.generation, deadlineMs: requestDeadlineMs } : {}) }), timeout]);
            }),
          );
          if (!gate.ok) {
            s.status = gate.code;
            await save();
            return { status: s.status, state: s };
          }
          const dispatch = gate.dispatch;
          if (!dispatch.started) {
            s.status = "paused";
            await save();
            return { status: s.status, state: s };
          }
          dispatched++;
          reply = await dispatch.operation;
          if (
            closed(reply, ["status", "code", "resetAt"]) &&
            reply.status === "refused" &&
            reply.code === "quota_reached" &&
            (reply.resetAt === undefined ||
              (Number.isSafeInteger(reply.resetAt) && reply.resetAt >= 0))
          ) {
            refusalObserved = true;
            s.quotaRefusal = {
              resetAt: reply.resetAt ?? null,
              latched: false,
              reservationId: permit.id,
              terminated: transport.terminated() === true,
            };
            s.status = "quota_reached";
            await save();
            try {
              const latch = await guard.refuse({
                code: reply.code,
                resetAt: s.quotaRefusal.resetAt,
              });
              s.quotaRefusal.latched = latch?.code === "quota_reached";
            } catch {
              /* The cursor retains the refusal even if the usage lock is busy. */
            }
          }
        } catch (error) {
          if (!refusalObserved) failure = error.message === "deadline" ? "deadline" : "timeout";
          else throw error;
        } finally {
          clearTimeout(timer);
          // A noncooperating/unknown child retains its reservation; no age-based refund.
          try {
            const released = await guard.release(permit.id, {
              terminated: !began || transport.terminated() === true,
              accepted:
                closed(reply, ["status", "eventId"]) &&
                reply.eventId === b.eventId &&
                terminal.has(reply.status),
            });
            if (released.ok && s.quotaRefusal?.reservationId === permit.id)
              s.quotaRefusal.reservationId = null;
          } catch (error) {
            if (!refusalObserved) throw error;
          }
        }
        if (failure) {
          s.status = failure;
          if (mode === "local-stub") s.notBefore = now() + 125000;
          await save();
          return { status: s.status, state: s };
        }
        if (
          closed(reply, ["status", "code", "resetAt"]) &&
          reply.status === "refused" &&
          reply.code === "quota_reached" &&
          (reply.resetAt === undefined ||
            (Number.isSafeInteger(reply.resetAt) && reply.resetAt >= 0))
        ) {
          s.status = "quota_reached";
          await save();
          return { status: s.status, state: s };
        }
        if (
          closed(reply, ["status", "eventId"]) &&
          reply.eventId === b.eventId &&
          reply.status === "processing"
        ) {
          s.status = "processing";
          if (mode === "local-stub") s.notBefore = now() + 125000;
          await save();
          return { status: s.status, state: s };
        }
        if (
          !closed(reply, ["status", "eventId"]) ||
          reply.eventId !== b.eventId ||
          !terminal.has(reply.status)
        ) {
          s.status = "invalid_reply";
          await save();
          return { status: s.status, state: s };
        }
      }
      s.quotaRefusal = null;
      const submittedBefore = s.submittedUnits;
      account(s, records, b.start, b.end);
      s.pending.next++;
      s.status = b.body ? "pending" : "excluded";
      s.notBefore = 0;
      await save();
      if (mode === "hosted" && s.submittedUnits > submittedBefore)
        lastCapture = { at: now(), count: s.submittedUnits - submittedBefore };
    }
    s.discard = s.pending.discard;
    s.discardReason = s.pending.discardReason;
    const start = Math.max(s.pending.start, s.offset - 256);
    s.anchor = {
      start,
      end: s.offset,
      digest: digest(bytes.subarray(start - s.pending.start, s.offset - s.pending.start)),
    };
    s.pending = null;
    s.status = s.status === "excluded" ? "excluded" : "idle";
    await save();
    return { status: s.status, state: s };
  });
  // Is there time for a full request, on both clocks?
  const again = () => !options.signal?.aborted && now() - started + requestMs <= overallMs &&
    performance.now() + requestMs <= deadlineMs;
  const launchedWindow = async (byteEnd, release) => {
    for (;;) {
      const launched = { release };
      try { return await readWindow(byteEnd, launched); } catch (error) {
        // Another worker of this session holds the cursor, for one window at a time.
        if (launched.entered || error.message !== "state_busy") throw error;
        if (again()) await new Promise(resolve => setTimeout(resolve, 50));
        if (!again()) throw error;
      }
    }
  };
  let result;
  if (options.byteEnd === undefined) result = await readWindow();
  else {
    // The hook froze one window. A turn with much tool output holds several, so a launched
    // worker goes on to the end of the file that the last hook saw. Every window repeats
    // the pause, source, binding and usage checks; all windows share one deadline.
    result = await launchedWindow(options.byteEnd, options.release);
    // "superseded" and "pending" are about this range alone. The next window looks under the
    // lock for released text that is left. Each window must get something done.
    for (let last; again() && ["idle", "excluded", "superseded", "pending"].includes(result.status);) {
      const { offset, observedEnd, pending } = result.state, position = `${offset} ${pending === null}`;
      if (offset >= observedEnd || position === last) break;
      last = position;
      result = await launchedWindow();
    }
  }
  // Publish only after capture work and its locks finish. A failed diagnostic
  // write cannot hold up dispatch of any remaining batches.
  // Only a run that got through to the end shows that everything can be read again.
  if (mode === "hosted") await recordUnread(binding.root,
    { unread: summary.unread, messages: summary.messages && ["idle", "excluded"].includes(result.status) }, now());
  if (lastCapture) await recordLastCapture(binding.root, lastCapture.at, lastCapture.count);
  return result;
}

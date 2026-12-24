import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { checkedPath, privateRead, privateWrite } from "../client/private-state.mjs";
import { hash, PROFILE } from "../client/common-profile.mjs";
import { FORMAT } from "./parser.mjs";

export const REASONS = [
  "non_conversation",
  "malformed",
  "oversized",
  "rich_input",
  "invalid_text",
  "pause_boundary",
  "source_changed",
  "state_reset",
  "binding_changed",
  "digest_migrated",
  "digest_key_reset",
];
export const STATUSES = [
  "idle",
  "pending",
  "partial_tail",
  "excluded",
  "timeout",
  "processing",
  "invalid_reply",
  "quota_reached",
  "paused",
  "pause_boundary",
  "source_changed",
  "source_unavailable",
  "unsupported_format",
  "batch_limit",
  "concurrency_limited",
  "daily_cap_reached",
  "automatic_cap_unconfigured",
  "plan_threshold",
  "worker_liveness_unknown",
  "deadline",
  "state_reset",
  "binding_changed",
  "digest_migrated",
  "superseded",
  "reservation_invalidated",
  "reservation_already_dispatched",
  "digest_key_reset",
  "policy_conflict",
];
const int = (x) => Number.isSafeInteger(x) && x >= 0;
const digest = (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const closed = (x, keys) =>
  x &&
  typeof x === "object" &&
  !Array.isArray(x) &&
  Object.keys(x).length === keys.length &&
  Object.keys(x).every((k) => keys.includes(k));
export const cursorPath = (root, targetId, sessionId) =>
  join(root, "codex-cursors", `${hash(targetId, "codex", sessionId)}.json`);

// The turns of a conversation that are never sent, one line with a hash for each: a program ran
// them, or Codex forgot something in Cairn in them. The hook of a program adds its turn before
// Codex writes it, and does not wait for a worker that is sending. A conversation without a
// position begins at its end, so it needs no list.
const leftOutPath = (path) => path.replace(/\.json$/, ".left-out");
const MAX_LEFT_OUT = 4 * 1024 * 1024;
export async function leaveTurnOut(path, turn) {
  if (typeof turn !== "string" || !(await checkedPath(path, { missing: true }))) return;
  const file = await open(leftOutPath(path),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.appendFile(hash("turn", turn) + "\n");
  } finally {
    await file.close();
  }
}
/** Tells of a turn whether it is on the list. */
export async function turnsLeftOut(path) {
  const list = leftOutPath(path);
  if (!(await checkedPath(list, { missing: true }))) return undefined;
  const file = await open(list, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if ((await file.stat()).size > MAX_LEFT_OUT) throw new Error("state_too_large");
    const turns = new Set((await file.readFile("utf8")).split("\n"));
    return (turn) => typeof turn === "string" && turns.has(hash("turn", turn));
  } finally {
    await file.close();
  }
}

export function validateCursor(s) {
  if (
    !closed(s, [
      "version",
      "format",
      "profile",
      "binding",
      "epoch",
      "file",
      "offset",
      "generation",
      "discard",
      "discardReason",
      "accepted",
      "skipped",
      "truncated",
      "normalizedUnits",
      "submittedUnits",
      "pending",
      "observedEnd",
      "unconfirmedTail",
      "status",
      "notBefore",
      "anchor",
      "quotaRefusal",
      "arm",
      ...(s?.status === "unsupported_format" && s.hookRefused === true &&
        !Object.hasOwn(s, "parserRevision") ? ["hookRefused"] : []),
      ...(s?.suppressReplies === true ? ["suppressReplies"] : []),
      ...(s?.status === "unsupported_format" && digest(s.parserRevision) ? ["parserRevision"] : []),
    ]) ||
    s.version !== 2 ||
    s.format !== FORMAT ||
    s.profile !== PROFILE ||
    !digest(s.binding) ||
    !int(s.epoch) ||
    !digest(s.file) ||
    !int(s.offset) ||
    !/^(initial|[a-f0-9-]{36}|legacy-[a-f0-9]{64})$/.test(s.generation) ||
    !(s.arm === null || /^[a-f0-9]{32}$/.test(s.arm)) ||
    typeof s.discard !== "boolean" ||
    (s.discard ? !REASONS.includes(s.discardReason) : s.discardReason !== null) ||
    !int(s.accepted) ||
    !closed(s.skipped, REASONS) ||
    Object.values(s.skipped).some((x) => !int(x)) ||
    !int(s.truncated) ||
    !int(s.normalizedUnits) ||
    !int(s.submittedUnits) ||
    s.submittedUnits > s.normalizedUnits ||
    !int(s.observedEnd) ||
    s.observedEnd < s.offset ||
    typeof s.unconfirmedTail !== "boolean" ||
    !STATUSES.includes(s.status) ||
    !int(s.notBefore) ||
    s.accepted + Object.values(s.skipped).reduce((n, x) => n + x, 0) !== s.offset
  )
    throw new Error("cursor_state_invalid");
  if (
    s.quotaRefusal !== null &&
    (!closed(s.quotaRefusal, ["resetAt", "latched", "reservationId", "terminated"]) ||
      !(s.quotaRefusal.resetAt === null || int(s.quotaRefusal.resetAt)) ||
      typeof s.quotaRefusal.latched !== "boolean" ||
      typeof s.quotaRefusal.terminated !== "boolean" ||
      !(
        s.quotaRefusal.reservationId === null ||
        /^[a-f0-9-]{36}$/.test(s.quotaRefusal.reservationId)
      ))
  )
    throw new Error("cursor_state_invalid");
  if (
    s.anchor !== null &&
    (!closed(s.anchor, ["start", "end", "digest"]) ||
      !int(s.anchor.start) ||
      !int(s.anchor.end) ||
      s.anchor.end < s.anchor.start ||
      s.anchor.end > s.observedEnd ||
      s.anchor.end - s.anchor.start > 256 ||
      !digest(s.anchor.digest))
  )
    throw new Error("cursor_state_invalid");
  if (s.pending !== null) {
    const p = s.pending;
    if (
      !closed(p, ["start", "end", "digest", "batches", "next", "discard", "discardReason"]) ||
      !int(p.start) ||
      !int(p.end) ||
      p.end <= p.start ||
      p.end - p.start > 1048576 ||
      !digest(p.digest) ||
      !Array.isArray(p.batches) ||
      !p.batches.length ||
      p.batches.length > 4096 ||
      !int(p.next) ||
      p.next > p.batches.length ||
      typeof p.discard !== "boolean" ||
      (p.discard ? !REASONS.includes(p.discardReason) : p.discardReason !== null)
    )
      throw new Error("cursor_state_invalid");
    let end = p.start;
    for (const b of p.batches) {
      if (
        !closed(b, ["end", "eventId"]) ||
        !int(b.end) ||
        b.end <= end ||
        b.end > p.end ||
        !digest(b.eventId)
      )
        throw new Error("cursor_state_invalid");
      end = b.end;
    }
    if (
      end !== p.end ||
      s.offset !== (p.next ? p.batches[p.next - 1].end : p.start) ||
      p.end > s.observedEnd
    )
      throw new Error("cursor_state_invalid");
  }
  return s;
}
export async function readCursor(path, { recover = false } = {}) {
  const bytes = await privateRead(path, { missing: true });
  if (bytes === undefined) return null;
  try {
    const value = JSON.parse(bytes);
    if (value.version === 1) {
      const current = initialCursor(value.binding, value.file, value.generation);
      const oldKeys = Object.keys(current).filter((k) => !["quotaRefusal", "arm"].includes(k));
      const oldReasons = REASONS.filter(
        (k) => !["binding_changed", "digest_migrated", "digest_key_reset"].includes(k),
      );
      if (!closed(value, oldKeys) || !closed(value.skipped, oldReasons))
        throw new Error("cursor_state_invalid");
      const migrated = validateCursor({
        ...value,
        version: 2,
        quotaRefusal: null,
        arm: null,
        skipped: { ...current.skipped, ...value.skipped },
      });
      return { ...migrated, version: 1 }; // EOF epoch migration requires an authorized source.
    }
    if (
      value.version === 2 &&
      closed(
        value.skipped,
        REASONS.filter((reason) => reason !== "digest_key_reset"),
      )
    )
      value.skipped.digest_key_reset = 0;
    // Cursors from before the tripwire carry no arm token: their next observation is a boundary.
    if (value.version === 2 && !("arm" in value)) value.arm = null;
    return validateCursor(value);
  } catch {
    if (recover) return null;
    throw new Error("cursor_state_invalid");
  }
}
export async function publishCursor(path, next, previous) {
  validateCursor(next);
  if (
    previous &&
    (next.epoch < previous.epoch ||
      (next.epoch === previous.epoch && next.offset < previous.offset))
  )
    throw new Error("cursor_backwards");
  if (
    previous &&
    next.epoch !== previous.epoch &&
    (next.epoch !== previous.epoch + 1 ||
      ![
        "source_changed",
        "state_reset",
        "binding_changed",
        "digest_migrated",
        "digest_key_reset",
      ].includes(next.status))
  )
    throw new Error("cursor_epoch_invalid");
  await privateWrite(path, JSON.stringify(next));
}
export function initialCursor(binding, file, generation, arm = null) {
  return {
    version: 2,
    format: FORMAT,
    profile: PROFILE,
    binding,
    epoch: 0,
    file,
    offset: 0,
    generation,
    discard: false,
    discardReason: null,
    accepted: 0,
    skipped: Object.fromEntries(REASONS.map((x) => [x, 0])),
    truncated: 0,
    normalizedUnits: 0,
    submittedUnits: 0,
    quotaRefusal: null,
    pending: null,
    observedEnd: 0,
    unconfirmedTail: true,
    status: "idle",
    notBefore: 0,
    anchor: null,
    arm,
  };
}

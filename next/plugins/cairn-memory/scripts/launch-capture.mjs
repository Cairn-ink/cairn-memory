#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { accountFingerprint } from "../lib/account.mjs";
import { captureEvent } from "../lib/capture-event.mjs";
import { readHookInput } from "../lib/hook-input.mjs";
import { normalizeEndpoint } from "../lib/config.mjs";
import { resolveClient, parsePairingRecord } from "../lib/pairing.mjs";
import { readControlState } from "../lib/control-state.mjs";
import { automaticMemoryEnabled, startedByProgram } from "../lib/automatic-memory.mjs";
import { dueAuthority, markDue, noteMissed, transcriptSize } from "../lib/capture-due.mjs";
import { answerHash } from "../lib/turn-window.mjs";
import { anyTurnNoted, leaveTurnOut, noteLater, turnAuthority, turnKey } from "../lib/turns-seen.mjs";

let dataDir;
let endpoint;
let workerEnv;
const token = process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN ?? "";

// Automatic memory stays off until the user turns on the automatic_memory option.
const automaticMemoryOn = automaticMemoryEnabled(process.env);
if (!automaticMemoryOn || !token) process.exit(0);
// What a program asks Claude Code to do is not the person's conversation.
if (startedByProgram(process.env)) process.exit(0);
if (process.env.CAIRN_MEMORY_CAPTURE === "off") {
  // Saving can have been on when this turn began.
  if (await anyTurnNoted(process.env.CLAUDE_PLUGIN_DATA)) {
    try {
      const turn = JSON.parse(await readHookInput(process.stdin, undefined, { deadlineMs: 5_000 }));
      if (captureEvent(turn) && turnKey(turn.prompt_id)) await leaveTurnOut(process.env.CLAUDE_PLUGIN_DATA, turn);
    } catch { /* Nothing to note, or no place for it. */ }
  }
  process.exit(0);
}
try {
  endpoint = normalizeEndpoint(
    process.env.CLAUDE_PLUGIN_OPTION_API_ENDPOINT ?? "https://cairn.ink",
  );
} catch {
  process.exit(0);
}
try {
  const { pairingRecord, rest } = parsePairingRecord(process.argv.slice(2));
  if (rest.length) throw new Error("unexpected_arguments");
  const binding = await resolveClient({ client: "claude", pairingRecord });
  if (!binding.enabled) process.exit(0);
  dataDir = binding.root;
  workerEnv = binding.workerEnv;
  if (pairingRecord) workerEnv.CLAUDE_PLUGIN_OPTION_PAIRING_RECORD = pairingRecord;
} catch { process.exit(0); }
const control = await readControlState(dataDir);
if (control.paused) process.exit(0);

// Leave headroom inside the host's ten-second launcher timeout, including
// startup and binding resolution. On a busy computer startup alone can take
// seconds while the input already waits in the pipe, so reading it always gets
// its own second. Expiry discards input, launches no worker and leaves a record.
const LAUNCH_READ_END_MS = 5_000;
const LAUNCH_READ_MIN_MS = 1_000;
const recordDir = process.env.CLAUDE_PLUGIN_DATA ?? dataDir;
const input = await readHookInput(process.stdin, undefined,
  { deadlineMs: Math.max(LAUNCH_READ_MIN_MS, LAUNCH_READ_END_MS - performance.now()) });
if (!input) {
  if (!process.stdin.readableEnded) await noteMissed(recordDir).catch(() => {});
  process.exit(0);
}
let event, turn;
try {
  const value = JSON.parse(input);
  event = captureEvent(value);
  // Claude Code calls this hook before it has written the answer. A hash of the
  // answer lets the worker recognise it in the transcript; the text stays there.
  turn = { hook_event_name: value.hook_event_name, trigger: value.trigger, prompt_id: value.prompt_id, answer: answerHash(value.last_assistant_message) };
} catch {
  process.exit(0);
}
if (!event) process.exit(0);
// Claude Code waits for this process, so the next turn cannot begin before this
// point of the transcript. The worker, which runs later, ends its save there.
const turnSize = await transcriptSize(event);
// Recorded before the worker starts: it stays until the worker settles it.
await accountFingerprint(endpoint, token).then(async (account) => {
  const byTurn = turnKey(turn.prompt_id) !== undefined;
  const authority = (byTurn ? turnAuthority : dueAuthority)(control.generation, account);
  if (byTurn) await noteLater(recordDir, { ...event, ...turn }, authority).catch(() => {});
  await markDue(recordDir, event, authority, turnSize);
}).catch(() => {});
const payload = JSON.stringify({
  ...event,
  capture_generation: control.generation,
  turn_size: turnSize,
  ...turn,
});

try {
  const worker = spawn(
    process.execPath,
    [fileURLToPath(new URL("./hook.mjs", import.meta.url)), "capture-detached"],
    {
      detached: true,
      env: workerEnv,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    },
  );
  await new Promise((resolve) => {
    const finish = () => resolve();
    worker.once("error", finish);
    worker.stdin.once("error", finish);
    worker.stdin.end(payload, finish);
  });
  worker.unref();
} catch {
  // Capture is fail-open. A launcher failure must never block Claude.
}

// Automatic memory stays off until the user turns on the automatic_memory
// plugin option. Installs from before 0.3.13 had no such option: a user who
// had saved a Cairn token was already using automatic memory. The first
// session start after the upgrade saves the option as on for them, once, so
// the upgrade does not switch automatic memory off. Claude Code applies a
// saved option from the next session start, and the session that saves it
// keeps automatic memory off: its capture start point was never recorded, so
// turning capture on partway through could send the whole earlier transcript.
// After that the saved option is the only switch, and turning it off keeps it
// off.
//
// The records are empty directories under the plugin data directory, so no
// file is opened. "automatic-memory-migrated" says the one-time step is done.
// "automatic-memory-pending" says a save failed and the next start retries it.
// An install that first started at 0.3.13 already has the
// "automatic-memory-off" marker that the start hook leaves while the option is
// off, and is never moved.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const ON = /^(?:1|true|yes|on)$/i;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}@[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DEFAULT_PLUGIN_ID = "cairn-memory@cairn-memory";

const dataRoot = (env) => {
  const root = env.CLAUDE_PLUGIN_DATA;
  return root && isAbsolute(root) ? root : undefined;
};
const migratedRecord = (root) => join(root, "automatic-memory-migrated");
const pendingRecord = (root) => join(root, "automatic-memory-pending");
const offMarker = (root) => join(root, "automatic-memory-off");
const reminderRecord = (root) => join(root, "automatic-memory-reminder");

export function automaticMemoryEnabled(env = process.env) {
  return ON.test(env.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY ?? "false");
}

function runClaude(env, args, input, timeout) {
  const childEnv = { ...env };
  delete childEnv.CLAUDE_PLUGIN_OPTION_API_TOKEN;
  return spawnSync("claude", args, {
    input,
    env: childEnv,
    stdio: ["pipe", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout,
    windowsHide: true,
    shell: process.platform === "win32",
  });
}

const samePath = (a, b) => {
  try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); }
};

// Claude Code runs a plugin from its cache, or straight from the folder of a
// local folder marketplace, so the id cannot be read from the path. The
// installed plugin whose cache or source folder is this plugin root names it.
function pluginId(env, timeout) {
  const root = env.CLAUDE_PLUGIN_ROOT;
  if (!root || !isAbsolute(root)) return DEFAULT_PLUGIN_ID;
  const listed = runClaude(env, ["plugin", "list", "--json"], "", timeout);
  if (listed.error || listed.status !== 0) return DEFAULT_PLUGIN_ID;
  let plugins;
  try { plugins = JSON.parse(listed.stdout); } catch { return DEFAULT_PLUGIN_ID; }
  if (!Array.isArray(plugins)) return DEFAULT_PLUGIN_ID;
  const match = plugins.find((plugin) => typeof plugin?.id === "string" && PLUGIN_ID.test(plugin.id)
    && [plugin.installPath, plugin.readFromFolder].some((path) => typeof path === "string" && isAbsolute(path) && samePath(path, root)));
  return match ? match.id : DEFAULT_PLUGIN_ID;
}

// Saves automatic_memory as on unless the user already saved a value for it.
// Returns "saved", "chosen" (the user already chose) or "failed".
function saveOptionOn(env, timeout) {
  const id = pluginId(env, timeout);
  const current = runClaude(env, ["plugin", "configure", id, "--json"], "", timeout);
  if (current.error || current.status !== 0) return "failed";
  let configured;
  try { configured = JSON.parse(current.stdout).configured; } catch { return "failed"; }
  if (!Array.isArray(configured)) return "failed";
  if (configured.includes("automatic_memory")) return "chosen";
  const saved = runClaude(env, ["plugin", "configure", id, "--values-stdin"],
    JSON.stringify({ automatic_memory: "true" }), timeout);
  return !saved.error && saved.status === 0 ? "saved" : "failed";
}

// Runs at session start. Returns whether automatic memory is on for this
// session, which is the option Claude Code passed in: a value saved here
// applies from the next start.
export function migrateAutomaticMemory(env = process.env, { save = saveOptionOn, timeout = 30_000 } = {}) {
  const optionOn = automaticMemoryEnabled(env);
  const root = dataRoot(env);
  if (!root) return optionOn;
  try {
    if (optionOn || existsSync(migratedRecord(root))) return optionOn;
    if (!env.CLAUDE_PLUGIN_OPTION_API_TOKEN) return false;
    if (existsSync(offMarker(root)) && !existsSync(pendingRecord(root))) return false;
    const outcome = save(env, timeout);
    if (outcome === "failed") {
      mkdirSync(pendingRecord(root), { recursive: true, mode: 0o700 });
      return false;
    }
    mkdirSync(migratedRecord(root), { recursive: true, mode: 0o700 });
    rmSync(pendingRecord(root), { recursive: true, force: true });
    return false;
  } catch {
    return false;
  }
}

const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;
const NOTICES = {
  gone: {
    en: "Cairn's sign-in on this computer is gone, so this conversation is not being saved. " +
      "(Signing out of Claude Code deletes it, and signing in again does not bring it back.) " +
      "To turn saving back on, run npx @cairn-ink/memory setup in a terminal, then restart Claude Code.",
    zh: "Cairn 在這台電腦的登入不見了，現在的對話不會保存（登出 Claude Code 會把它一起刪掉，再登入也不會回來）。" +
      "在終端機跑一次 npx @cairn-ink/memory setup，再重開 Claude Code，就會恢復。",
  },
  never: {
    en: "Cairn's automatic memory is not set up yet, so this conversation is not being saved. " +
      "To start, run npx @cairn-ink/memory setup in a terminal, then restart Claude Code.",
    zh: "Cairn 的自動記憶還沒有設定，現在的對話不會保存。" +
      "在終端機跑一次 npx @cairn-ink/memory setup，再重開 Claude Code，就會開始。",
  },
};
// The setup command chooses its language the same way.
const language = (env) => /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG ||
  Intl.DateTimeFormat().resolvedOptions().locale) ? "zh" : "en";

// The line for a session start that has no token, so that automatic memory
// never stops without a word: at the first such start, then at most once a day.
// A start that has a token clears the record, so the next loss is told at once.
// Nobody would see it in a run that a program started (claude -p or the Agent
// SDK), so such a run does not use up the day's one either. Whoever turned
// automatic memory off is not told that nothing is saved.
export function missingTokenLine(env = process.env, { usedWithToken = false, now = Date.now() } = {}) {
  const root = dataRoot(env);
  if (!root) return undefined;
  try {
    const record = reminderRecord(root);
    const last = statSync(record, { throwIfNoEntry: false })?.mtimeMs;
    if (env.CLAUDE_PLUGIN_OPTION_API_TOKEN) {
      if (last !== undefined) rmSync(record, { recursive: true, force: true });
      return undefined;
    }
    if (/^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT ?? "")) return undefined;
    if (!automaticMemoryEnabled(env) && existsSync(migratedRecord(root))) return undefined;
    if (last !== undefined && Math.abs(now - last) < REMIND_EVERY_MS) return undefined;
    rmSync(record, { recursive: true, force: true });
    mkdirSync(record, { recursive: true, mode: 0o700 });
    return NOTICES[automaticMemoryEnabled(env) || usedWithToken ? "gone" : "never"][language(env)];
  } catch {
    return undefined;
  }
}

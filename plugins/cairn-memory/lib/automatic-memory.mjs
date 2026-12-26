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
// file is opened. "automatic-memory-migrated" says the one-time step is done,
// or was never needed because the option was already on at a session start.
// "automatic-memory-pending" says a save failed and the next start retries it.
// An install that first started at 0.3.13 already has the
// "automatic-memory-off" marker that the start hook leaves while the option is
// off, and is never moved. The marker alone does not say so: an update that
// found no token leaves it too, because signing out of Claude Code removes the
// token. The caller tells them apart: usedWithToken says that a save or recall
// ran here with a token.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync } from "node:fs";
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
const oldNodeRecord = (root) => join(root, "automatic-memory-old-node");

export function automaticMemoryEnabled(env = process.env) {
  return ON.test(env.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY ?? "false");
}

// The path of the program that runs this session. Claude Code gives its hooks
// only its process number.
let ownProgram;
function sessionProgram(env, timeout) {
  if (ownProgram !== undefined) return ownProgram;
  ownProgram = "";
  const pid = env.CLAUDE_PID ?? "";
  if (!/^[1-9]\d{0,9}$/.test(pid)) return ownProgram;
  if (process.platform === "linux") {
    try { ownProgram = readlinkSync(`/proc/${pid}/exe`); } catch { /* It has no such program. */ }
    return ownProgram;
  }
  const windows = process.platform === "win32";
  const asked = windows ? spawnSync(join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    // Base64, because a console garbles a folder name in another script.
    ["-NoProfile", "-NonInteractive", "-Command",
      `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Process -Id ${pid}).Path))`],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout, windowsHide: true }) :
    spawnSync("/bin/ps", ["-ww", "-o", "comm=", "-p", pid],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout });
  const said = asked.status === 0 ? asked.stdout.trim() : "";
  ownProgram = windows ? Buffer.from(said, "base64").toString("utf8") : said;
  return ownProgram;
}

function runClaude(env, args, input, timeout) {
  const childEnv = { ...env };
  delete childEnv.CLAUDE_PLUGIN_OPTION_API_TOKEN;
  const options = {
    input,
    env: childEnv,
    stdio: ["pipe", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout,
    windowsHide: true,
  };
  const result = spawnSync("claude", args, { ...options, shell: process.platform === "win32" });
  if (!result.error && result.status === 0) return result;
  // The editor extension and the desktop app bring their own Claude Code and
  // put no claude command on the search path. The session's own program can do
  // it. It runs in the plugin's data folder: a program that is not Claude Code
  // but Node would otherwise look for a script of that name in the project.
  const program = sessionProgram(childEnv, timeout);
  return isAbsolute(program) ? spawnSync(program, args, { ...options, cwd: dataRoot(env) }) : result;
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
export function migrateAutomaticMemory(env = process.env, { save = saveOptionOn, timeout = 30_000, usedWithToken = false } = {}) {
  const optionOn = automaticMemoryEnabled(env);
  const root = dataRoot(env);
  if (!root) return optionOn;
  try {
    if (existsSync(migratedRecord(root))) return optionOn;
    if (optionOn) {
      // Whoever has it on has chosen. Turning it off later is final, however
      // Claude Code stores that.
      mkdirSync(migratedRecord(root), { recursive: true, mode: 0o700 });
      return true;
    }
    if (!env.CLAUDE_PLUGIN_OPTION_API_TOKEN) return false;
    if (existsSync(offMarker(root)) && !existsSync(pendingRecord(root)) && !usedWithToken) return false;
    const outcome = save(env, timeout);
    if (outcome === "failed") {
      mkdirSync(pendingRecord(root), { recursive: true, mode: 0o700 });
      return false;
    }
    mkdirSync(migratedRecord(root), { recursive: true, mode: 0o700 });
    rmSync(pendingRecord(root), { recursive: true, force: true });
    return false;
  } catch {
    return optionOn;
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
const OLD_NODE = {
  en: "Cairn cannot save this conversation: Claude Code starts it with Node.js {version}, which is too old. " +
    "Make Node.js 22.16 or later the default on this computer (with nvm: nvm alias default node), " +
    "then restart Claude Code from a new terminal.",
  zh: "Cairn 存不了現在的對話：Claude Code 用來啟動它的 Node.js 是 {version}，太舊了。" +
    "把這台電腦預設的 Node.js 換成 22.16 以上（用 nvm 的話，打 nvm alias default node），再從新的終端機重開 Claude Code。",
};
// The setup command chooses its language the same way.
const language = (env) => /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG ||
  Intl.DateTimeFormat().resolvedOptions().locale) ? "zh" : "en";

// claude -p and the Agent SDK: a run that a program started, not a person.
export const startedByProgram = (env) => /^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT ?? "");

// The hook that says the line below. The terminal shows what a session start
// says. The editor's panel does not, but it shows what a prompt's hook says.
export const noticeAction = (env) => ["", "cli"].includes(env.CLAUDE_CODE_ENTRYPOINT ?? "") ? "start-boundary" : "recall";

// Saving and looking up need both. Node.js has them since 18.17 and 20.3. Without them each save and each lookup
// fails, and nobody sees why. Setup refuses such a version, but a version manager can load a new Node.js for one
// terminal and leave an old one as the default, which is what starts the plugin.
const nodeIsOld = () => typeof fetch !== "function" || typeof AbortSignal.any !== "function";

// Runs before anybody has looked at the folder. So only an empty directory counts as the record, and whatever
// else stands under its name is left alone.
function oldNodeSince(root) {
  try {
    const record = oldNodeRecord(root), info = lstatSync(record);
    return info.isDirectory() && readdirSync(record).length === 0 ? info.mtimeMs : undefined;
  } catch { return undefined; }
}

// The line about it, at most once a day, and `told` for after it is written: a hook that is stopped before that
// leaves the line to the next one. The record also tells status, which Claude runs with Bash, where another
// Node.js can be the default. The first session or prompt with a newer one removes it.
export function oldNodeNotice(env = process.env, { now = Date.now() } = {}) {
  const root = dataRoot(env);
  if (!root) return undefined;
  try {
    const last = oldNodeSince(root), forget = () => { if (last !== undefined) rmdirSync(oldNodeRecord(root)); };
    if (!nodeIsOld() || !automaticMemoryEnabled(env)) {
      forget();
      return undefined;
    }
    if (env.CAIRN_MEMORY_CAPTURE === "off" || startedByProgram(env) || env.CLAUDE_CODE_REMOTE === "true") return undefined;
    if (last !== undefined && Math.abs(now - last) < REMIND_EVERY_MS) return undefined;
    return { line: OLD_NODE[language(env)].replace("{version}", process.versions.node), told() {
      try {
        forget();
        mkdirSync(oldNodeRecord(root), { recursive: true, mode: 0o700 });
      } catch { /* It is said again. */ }
    } };
  } catch {
    return undefined;
  }
}

export const oldNodeNote = (root) => root && isAbsolute(root) && oldNodeSince(root) !== undefined
  ? "; nothing is saved or found, because Claude Code starts Cairn with an old Node.js (make 22.16 or later the default, " +
    "then restart Claude Code from a new terminal)" : "";

// The line for a session start that has no token, so that automatic memory
// never stops without a word: at the first such start, then at most once a day.
// Whoever never set it up may want it that way, and is told only once.
// A start that has a token clears the record, so the next loss is told at once.
// Nobody would see it in a run that a program started, so such a run does not
// use up the day's one either. Whoever turned automatic memory off is not told
// that nothing is saved. A cloud session is a new computer every time, where
// setup cannot be run: it would say so in every conversation, for nothing.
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
    if (startedByProgram(env) || env.CLAUDE_CODE_REMOTE === "true") return undefined;
    if (!automaticMemoryEnabled(env) && existsSync(migratedRecord(root))) return undefined;
    const notice = automaticMemoryEnabled(env) || usedWithToken ? "gone" : "never";
    if (last !== undefined && (notice === "never" || Math.abs(now - last) < REMIND_EVERY_MS)) return undefined;
    rmSync(record, { recursive: true, force: true });
    mkdirSync(record, { recursive: true, mode: 0o700 });
    return NOTICES[notice][language(env)];
  } catch {
    return undefined;
  }
}

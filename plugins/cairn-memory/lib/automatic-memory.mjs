// Automatic memory stays off until the user turns on the automatic_memory
// plugin option. Installs from before 0.3.13 had no such option: a user who
// had saved a Cairn token was already using automatic memory. The first
// session start after the upgrade saves the option as on for them, once, so
// the upgrade does not switch automatic memory off. After that the saved
// option is the only switch, and turning it off keeps it off.
//
// The records are empty directories under the plugin data directory, so no
// file is opened. "automatic-memory-migrated" says the one-time step is done.
// "automatic-memory-pending" says a save failed and the next start retries it.
// "automatic-memory-migrating" keeps automatic memory on for the rest of the
// session that saved it, because Claude Code applies a saved option only after
// a restart; the next session start removes it. An install that first started
// at 0.3.13 already has the "automatic-memory-off" marker that the start hook
// leaves while the option is off, and is never moved.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const ON = /^(?:1|true|yes|on)$/i;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}@[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DEFAULT_PLUGIN_ID = "cairn-memory@cairn-memory";

const dataRoot = (env) => {
  const root = env.CLAUDE_PLUGIN_DATA;
  return root && isAbsolute(root) ? root : undefined;
};
const migratedRecord = (root) => join(root, "automatic-memory-migrated");
const migratingRecord = (root) => join(root, "automatic-memory-migrating");
const pendingRecord = (root) => join(root, "automatic-memory-pending");
const offMarker = (root) => join(root, "automatic-memory-off");

export function automaticMemoryEnabled(env = process.env) {
  if (ON.test(env.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY ?? "false")) return true;
  const root = dataRoot(env);
  try { return Boolean(root) && existsSync(migratingRecord(root)); } catch { return false; }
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

// Runs at session start. Returns whether automatic memory is on for this session.
export function migrateAutomaticMemory(env = process.env, { save = saveOptionOn, timeout = 30_000 } = {}) {
  const optionOn = ON.test(env.CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY ?? "false");
  const root = dataRoot(env);
  if (!root) return optionOn;
  try {
    rmSync(migratingRecord(root), { recursive: true, force: true });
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
    if (outcome !== "saved") return false;
    mkdirSync(migratingRecord(root), { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

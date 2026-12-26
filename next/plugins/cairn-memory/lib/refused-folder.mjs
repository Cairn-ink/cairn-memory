import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { hostDirectory } from "./private-state.mjs";

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

// For status: why every save is refused when others can write to the folder, and what to do. It asks
// the same check that a save goes through. A folder that is another account's as a whole is not named here.
// The order of the steps matters: each one keeps Cairn from sending what was said before.
// `note` tells what else is switched off. Somebody who paused is told so and stays paused.
export async function refusedFolder(path, paused, note) {
  let reason;
  try {
    await lstat(path);
    await hostDirectory(path, { create: false });
    return;
  } catch (error) { reason = error.message; }
  if (reason !== "state_permissions") return;
  let foreign = false;
  try {
    for (const name of await readdir(path)) {
      // A lock that is gone by now was no hindrance.
      const entry = await lstat(join(path, name)).catch((error) => { if (error.code !== "ENOENT") throw error; });
      if (entry) foreign ||= entry.uid !== process.getuid() || entry.isSymbolicLink();
    }
  } catch { foreign = true; }
  // To take the permission away would accept what another account put there.
  if (foreign) return ", because its folder holds a link, or something that another account on this computer put there. " +
    "To begin with an empty folder: 1. close Claude Code everywhere  " +
    `2. in a terminal, run: mv ${quote(path)} ${quote(path + ".old")}  ` +
    "3. start Claude Code and, before anything else, run /cairn-memory:pause, because moving the folder also removes what " +
    `Cairn knows about your pauses  4. run /cairn-memory:resume when Cairn should save again${note}.` +
    (paused ? " It is also paused." : "");
  return " yet, because other accounts on this computer can change its folder. Cairn changes that itself with your next message in " +
    "Claude Code. If you still see this after that" + (paused
    ? `, in a terminal, run: chmod go-w ${quote(path)}  It is also paused${note}.`
    : `: 1. run /cairn-memory:pause  2. in a terminal, run: chmod go-w ${quote(path)}  ` +
      `3. run /cairn-memory:resume so that Cairn saves again${note}.`);
}

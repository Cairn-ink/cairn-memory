import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, rmdir, unlink, lstat } from "node:fs/promises";
import { createSecretFileAtomic } from "openclaw/plugin-sdk/secret-file";
import { getMemoryCapabilityRegistration } from "openclaw/plugin-sdk/memory-host-core";
import { DEFAULT_ENDPOINT, DEFAULT_TIMEOUT_MS, OFF_SWITCH, PAUSE_NOTICE, WINDOWS_NOTICE, activeMemoryBudget, mergedRecallTools, recallPrompt, worstCaseBlockingMs, endpointOrigin, mergeSetup, timeoutValue } from "./config.mjs";
import { checkCredential } from "./hosted.mjs";
import { createTerminal } from "./terminal.mjs";
import { advice, withSetupPermit } from "./privacy.mjs";

export function runSetup(api, { io, timeoutMs } = {}) {
  const print = (line) => io ? io.print(line) : process.stderr.write(line + "\n");
  async function confirm(entries) {
    try { io ??= createTerminal(); } catch {}
    print("OpenClaw treats these accounts as the owner:");
    for (const entry of entries) print(`- ${entry}`);
    try {
      const answer = await io?.ask("Are all of these your own accounts? [y/N]");
      if (["y", "yes"].includes(answer?.trim().toLowerCase())) return true;
    } catch {}
    print("Cairn was not set up: the owner list was not confirmed.");
    print("Nothing saved.");
    return false;
  }
  return withSetupPermit(api, confirm, (permit, snapshot, owners) => configure(api, { io, timeoutMs }, permit, snapshot, owners), (failures) => {
    print("Cairn was not set up: someone other than the owner could reach this agent, or a setting does not show that nobody can.");
    for (const rule of failures) print(`- ${rule}: ${advice[rule]}`);
    print("These checks cannot stop someone you add later from reading the token before the next check. Revoke the token before you let anyone else use this agent.");
    print("If someone else can already reach this agent, revoke the token at cairn.ink → Settings → Tokens.");
    print("Nothing saved.");
    return false;
  });
}
async function configure(api, { io, timeoutMs = api.pluginConfig?.activeMemoryTimeoutMs ?? DEFAULT_TIMEOUT_MS }, permit, snapshot, ownerAccounts) {
  let secretPath, secretCreated = false, directory, directoryCreated = false, published = false;
  try {
    io ??= createTerminal();
    if (process.platform === "win32") io.print(WINDOWS_NOTICE);
    timeoutMs = timeoutValue(timeoutMs);
    const endpoint = endpointOrigin((await io.ask(`Cairn endpoint [${DEFAULT_ENDPOINT}]:`)).trim() || DEFAULT_ENDPOINT);
    const token = await io.ask("Memory-only token:", true);
    const checked = await checkCredential(endpoint, token, permit);
    if (!checked.ok) { io.print(checked.message); return false; }
    io.print("Memory-only token accepted.");
    const budget = activeMemoryBudget(snapshot, timeoutMs);
    const answer = await io.ask(recallPrompt(budget.timeoutMs, budget.setupGraceTimeoutMs, budget.cliTimeoutMs));
    io.print(OFF_SWITCH);
    io.print(PAUSE_NOTICE);
    if (!["", "y", "yes", "n", "no"].includes(answer.trim().toLowerCase())) throw 0;
    const automatic = !["n", "no"].includes(answer.trim().toLowerCase());
    const memoryRegistration = automatic ? getMemoryCapabilityRegistration() : undefined;
    if (automatic) mergedRecallTools(snapshot, memoryRegistration);
    io.print(`Recall-work budget: ${budget.timeoutMs} ms; documented worst-case blocking: ${worstCaseBlockingMs(budget.timeoutMs, budget.setupGraceTimeoutMs)} ms.`);
    if (budget.cliTimeoutMs) io.print(`With no explicit timeout, OpenClaw uses ${budget.cliTimeoutMs} ms for CLI-backend models; worst-case blocking: ${worstCaseBlockingMs(budget.cliTimeoutMs, budget.setupGraceTimeoutMs)} ms.`);
    // Unique immutable secret + one transactional host config write. Existing secrets are never overwritten.
    const root = api.runtime.state.resolveStateDir();
    directory = join(root, "cairn-secrets");
    try { await mkdir(directory, { mode: 0o700 }); directoryCreated = true; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() ||
        (process.getuid && info.uid !== process.getuid()) ||
        (process.platform !== "win32" && (info.mode & 0o777) !== 0o700)) throw 0;
    const suffix = randomUUID();
    const provider = `cairn-${suffix}`;
    secretPath = join(directory, `${suffix}.token`);
    await createSecretFileAtomic({ rootDir: directory, filePath: secretPath, content: token, mode: 0o600, dirMode: 0o700, durable: true });
    secretCreated = true;
    await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: "none", reason: "Local Cairn setup: operator restarts the Gateway after completion." },
      mutate(draft) {
        if (automatic && JSON.stringify(activeMemoryBudget(draft, timeoutMs)) !== JSON.stringify(budget)) throw new Error("cairn_setup_conflict");
        mergeSetup(draft, { endpoint, ownerAccounts, provider, secretPath, automatic, timeoutMs, memoryRegistration });
      },
    });
    published = true;
    if (automatic && snapshot.plugins?.entries?.["active-memory"]?.config?.enabled === false) {
      io.print("Automatic recall had been turned off globally and is now on.");
    }
    io.print("Cairn configured through OpenClaw's transactional config API. Restart the Gateway and start a new session.");
    io.print("Before anyone else can message this agent, revoke the Cairn token. In OpenClaw, anyone who can send the agent a message can make it use its tools. A person you approve for direct messages, or a member of a group you open to the agent, can make it read your Cairn token from the Gateway host and read the Cairn notes that came up in your conversations. Other ways of giving someone access to the agent, including a paired device that can send messages, can carry the same risk. With the token they can read, save and forget your Cairn memory from anywhere. To revoke it, open cairn.ink → Settings → Tokens, open the actions menu on the token's row, choose Revoke and confirm. Once revoked, the token no longer authorizes new Cairn requests. Revoking does not remove Cairn notes that are already in the agent's conversation history.");
    io.print("Cairn turns itself off when these settings no longer show that only you can reach this agent.");
    return true;
  } catch (error) {
    // Output failure after an accepted config write must never remove its live credential.
    if (published) return true;
    let rollbackOk = true;
    if (secretCreated) try { await unlink(secretPath); } catch { rollbackOk = false; }
    if (directoryCreated) try { await rmdir(directory); } catch { rollbackOk = false; }
    const message = rollbackOk ? (error?.message === "cairn_memory_provider_unresolved" ?
      "Cannot determine the selected memory provider's recall tools. Nothing saved; run setup with that provider loaded or configure Active Memory toolsAllow explicitly." : "Cairn setup failed. Nothing saved.") :
      "Cairn setup failed; secret cleanup failed. Check the private cairn-secrets directory before retrying.";
    if (io) io.print(message); else process.stderr.write("Cairn setup needs a terminal with hidden input. Nothing saved.\n");
    return false;
  }
}

import { registerMemoryCapability } from "openclaw/plugin-sdk/memory-host-core";
import { createHostedClient as hosted } from "../src/hosted.mjs";
import { withToolPermit } from "../src/privacy.mjs";
import { runSetup as setup } from "../src/setup.mjs";
import { context as cloudContext, TOKEN } from "./cloud.mjs";

registerMemoryCapability("knowledge", { providerRuntime: {} });

export function onboard(initial = {}) {
  return { gateway: { bind: "loopback", tailscale: { mode: "off" }, auth: { mode: "token" } },
    tools: { profile: "full" }, ...initial,
    plugins: { slots: { memory: "knowledge" }, ...initial.plugins } };
}
export function runtimeConfig(state) {
  return onboard({ plugins: { entries: { "cairn-memory": { config: { endpoint: state.endpoint, token: TOKEN } } } } });
}

// Transport tests exercise individual calls without the recall pause observer.
export function createHostedClient(options) {
  return { call(name, args, context, signal) {
    const runtime = { channel, state: { resolveStateDir: () => process.env.OPENCLAW_STATE_DIR } };
    return withToolPermit({ runtime },
      { ...context, messageChannel: "webchat", getRuntimeConfig: () => runtimeConfig(options) },
      (permit) => hosted({ ...options, permit }).call(name, args, context, signal),
      (rules) => { throw new Error(rules.join(",")); });
  } };
}

export const context = (...args) => ({ ...cloudContext(...args), messageChannel: "webchat" });
export const channel = { pairing: { async readAllowFromStore() { return []; } } };
// Representative rows from the 2026.12.7 inventory, including every channel and catalog offer.
function bundled(id, state, runtime, group, category) {
  return { id, origin: "bundled", installed: true, enabled: state === "enabled", state,
    runtime: { state: runtime }, categories: [group], ...(category ? { category } : {}) };
}
export async function callGateway(method) {
  if (method === "channels.status") return {
    ts: 1797120000000,
    eventLoop: { degraded: false, reasons: [], intervalMs: 1000, delayP99Ms: 2, delayMaxMs: 3,
      utilization: 0.1, cpuCoreRatio: 0.1 },
    channelAccounts: {}, channels: {}, channelLabels: {},
    channelDefaultAccountId: {}, channelDetailLabels: {}, channelSystemImages: {}, channelOrder: [], channelMeta: [], statusIssues: [] };
  if (method === "plugins.list") return {
    generation: 2, mutationAllowed: true,
    diagnostics: [{ level: "warn", message: "Official plugin catalog fallback: catalog refresh pending; refresh the plugin list to see completed enrichment" }],
    plugins: [
    bundled("anthropic", "enabled", "unloaded", "models", "provider"),
    bundled("mcp-relay", "disabled", "unloaded", "infrastructure"),
    bundled("device-pair", "enabled", "unloaded", "security"),
    bundled("browser", "enabled", "active", "web", "tool"),
    bundled("llm-task", "disabled", "unloaded", "agent-orchestration", "tool"),
    bundled("openai", "enabled", "active", "models", "provider"),
    ...["diffs", "lobster", "tokenjuice", "memory-lancedb"].map((id) => ({
      id, origin: "official", installed: false, enabled: false, state: "not-installed", runtime: { state: "unloaded" },
    })),
    ...["a2a", "reef", "telegram", "x"].map((id) =>
      bundled(id, "disabled", "unloaded", id === "x" || id === "telegram" ? "channels" : "agent-orchestration", "channel")),
    bundled("linux-node", "enabled", "active", "infrastructure"),
    bundled("agent-guidance", "needs-setup", "unloaded", "other"),
    bundled("apple-fm", "disabled", "unloaded", "models", "provider"),
    { id: "cairn-memory", origin: "global", installed: true, enabled: true,
      state: "enabled", runtime: { state: "active" }, category: "tool" },
    bundled("knowledge", "enabled", "active", "memory", "memory"),
    bundled("mcp-events", "needs-setup", "unloaded", "scheduling", "tool"),
    bundled("memory-core", "disabled", "active", "memory", "memory"),
  ] };
  throw new Error("unexpected method");
}
export const runSetup = (api, options) => setup(api, { callGateway, ...options });

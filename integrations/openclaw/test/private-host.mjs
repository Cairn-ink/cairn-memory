import { registerMemoryCapability } from "openclaw/plugin-sdk/memory-host-core";
import { createHostedClient as hosted } from "../src/hosted.mjs";
import { withToolPermit } from "../src/privacy.mjs";
import { TOKEN } from "./cloud.mjs";

registerMemoryCapability("knowledge", { providerRuntime: {} });

export function onboard(initial = {}) {
  return { gateway: { bind: "loopback", tailscale: { mode: "off" } },
    tools: { profile: "full", sessions: { visibility: "tree" } }, ...initial,
    plugins: { slots: { memory: "knowledge" }, ...initial.plugins } };
}
export function runtimeConfig(state) {
  return onboard({ plugins: { entries: { "cairn-memory": { config: { endpoint: state.endpoint, token: TOKEN, ownerAccounts: [] } } } } });
}

// Transport tests exercise individual calls without the recall pause observer.
export function createHostedClient(options) {
  return { call(name, args, context, signal) {
    return withToolPermit({}, { ...context, getRuntimeConfig: () => runtimeConfig(options) },
      (permit) => hosted({ ...options, permit }).call(name, args, context, signal),
      (rules) => { throw new Error(rules.join(",")); });
  } };
}

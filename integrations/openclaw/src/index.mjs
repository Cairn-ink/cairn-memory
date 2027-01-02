import { observeIngress, factoryFailures, runtimeFailures, withToolPermit } from "./privacy.mjs";
import { definePluginEntry, buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { join } from "node:path";
import { configSchema, DEFAULT_ENDPOINT, PLUGIN_ID, removeAutomaticRecall } from "./config.mjs";
import { createHostedClient, failure } from "./hosted.mjs";
import { promptGuidance, toolSchemas } from "./tools.mjs";
import { runSetup } from "./setup.mjs";
import { withRecallPause } from "./pause.mjs";
export default definePluginEntry({
  id: PLUGIN_ID, name: "Cairn memory", description: "Owner-private hosted Cairn memory tools",
  configSchema: buildJsonPluginConfigSchema(configSchema),
  register(api) {
    observeIngress(api);
    for (const schema of toolSchemas) api.registerTool({ contextVersion: 2,
      create(context) {
        if (factoryFailures(api, context).length) return null;
        return { ...schema, workspaceAccess: false,
          async execute(_toolCallId, params, signal) {
            let details, unsure = false;
            try {
              // Once a save may have reached Cairn, a refusal must not read as "not saved".
              const refuse = () => unsure ? failure("cairn_transport_failed", true) : failure("cairn_agent_not_private");
              details = await withToolPermit(api, context, async (permit, current) => {
                const config = current.plugins?.entries?.[PLUGIN_ID]?.config;
                const client = createHostedClient({ permit, endpoint: config?.endpoint ?? DEFAULT_ENDPOINT, token: config?.token });
                const call = (boundedSignal = signal) => client.call(schema.name, params, context, boundedSignal);
                const result = schema.name === "cairn_recall_memory" ? await withRecallPause({
                  permit, endpoint: config?.endpoint ?? DEFAULT_ENDPOINT,
                  root: join(api.runtime.state.resolveStateDir(), "plugins", PLUGIN_ID),
                }, config?.token, context, signal, call) : await call();
                unsure = schema.name === "cairn_remember_memory" &&
                  (result.ok || ["cairn_transport_failed", "cairn_tool_failed", "cairn_unavailable"].includes(result.error.code));
                if ((await runtimeFailures(api, context)).length) return refuse();
                if (result.ok) {
                  context.assertInvocationCurrent();
                  context.assertMemoryAudienceCurrent?.();
                  signal?.throwIfAborted();
                }
                return result;
              }, refuse);
            } catch { details = failure("cairn_transport_failed", true); }
            return { content: [{ type: "text", text: details.ok && schema.name === "cairn_recall_memory" ?
              details.value.text : JSON.stringify(details) }], details };
          },
        };
      },
    }, { name: schema.name, optional: true, promptGuidance });
    api.registerCli(({ program }) => {
      const cairn = program.command("cairn").description("Configure hosted Cairn memory");
      cairn.command("setup").description("Validate and save a memory-only credential")
        .option("--active-memory-timeout-ms <ms>", "Active Memory recall-work budget (default 5000 ms)")
        .action(async (options) => {
          if (!await runSetup(api, { ...(options.activeMemoryTimeoutMs === undefined ? {} :
            { timeoutMs: Number(options.activeMemoryTimeoutMs) }) })) throw new Error("Cairn setup did not complete.");
        });
      cairn.command("auto-recall").description("Control Cairn automatic recall")
        .command("off").description("Remove only Cairn from Active Memory's recall tools")
        .action(async () => {
          await api.runtime.config.mutateConfigFile({
            afterWrite: { mode: "none", reason: "Cairn auto-recall off: operator restarts the Gateway." },
            mutate: removeAutomaticRecall,
          });
          process.stdout.write("Cairn automatic recall removed. Restart the Gateway and start a new session.\n");
        });
    }, { descriptors: [{ name: "cairn", description: "Configure hosted Cairn memory", hasSubcommands: true }] });
  },
});

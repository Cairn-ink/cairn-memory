import { CoreError } from "../../core/src/index.mjs";
import { validateObject } from "../../core/src/capture/validate.mjs";
import { inputText, invalid } from "./memory-input.mjs";

/** @import { ContextAssemblyValue, ContextCompactAssemblyItem, ContextReadFormatRef, MemoryService } from "../../core/src/ports/index.d.ts" */
/** @import { HostedCompactMemory, HostedContextRead } from "./index.d.mts" */

const MAX_ITEMS = 24;
const COMPACT_MAX_TOKENS = 1500;

/** @param {ContextCompactAssemblyItem} item @param {ContextReadFormatRef} ref
 * @returns {HostedCompactMemory} */
function hostedMemory({ date, body }, { id }) {
  // The engine supplies UTC timestamps projected from authorized evidence.
  return { id, text: body, date: date?.slice(0, 10) ?? null, scope: "personal" };
}

/** @param {Pick<ContextAssemblyValue<ContextCompactAssemblyItem>, "items">} value
 * @param {readonly ContextReadFormatRef[]} [refs] */
export function formatHostedCompactContext({ items }, refs) {
  if (!items.length) return "";
  if (refs?.length !== items.length) throw new CoreError("token_count_unavailable");
  return items.map((item, i) => {
    const { id, scope, date, text } = hostedMemory(item, refs[i]);
    return `- [${id}] (${scope}, ${date ?? "undated"}) ${text}`;
  }).join("\n");
}

/** @param {unknown} value @param {number} minimum @param {number} maximum */
function boundedInteger(value, minimum, maximum) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}

/** @param {Pick<MemoryService, "readContext">} service @returns {HostedContextRead} */
export function createHostedContextRead(service) {
  return async function contextRead(owner, input, { signal } = {}) {
    if (signal?.aborted) throw new CoreError("index_unavailable");
    const { query, projectId, sessionIdHash, maxItems, maxTokens } = validateObject(input,
      ["query", "projectId", "sessionIdHash", "maxItems", "maxTokens"]);
    const text = inputText(query);
    if (!text.length || [...text].length > 4000 ||
        (projectId !== undefined && typeof projectId !== "string") ||
        (sessionIdHash !== undefined && typeof sessionIdHash !== "string")) invalid();

    const budget = { maxItems: boundedInteger(maxItems, 1, MAX_ITEMS),
      maxTokens: Math.min(boundedInteger(maxTokens, 500, 6000), COMPACT_MAX_TOKENS) };
    if (!service.readContext) throw new CoreError("capability_unavailable");
    // The hosted v1 read set is personal. Project and session hints do not change it.
    try {
      const { assembly, diagnostics } = await service.readContext({ owner, namespaces: [null], accessGenerations: [1] }, {
        query: text, representation: "memory-compact-v1", raw: false, intent: "current", types: ["memory"], budget,
      }, { signal });
      const { channels: { lexical, semantic }, coverage } = diagnostics.candidates;
      // An embedding timeout surfaces as semantic "unavailable" and still permits lexical delivery.
      if (signal?.aborted || diagnostics.stops.deadline || coverage.stops.deadline ||
          lexical.state === "timeout" || lexical.causes.includes("timeout") || semantic.state === "timeout") {
        throw new CoreError("index_unavailable");
      }
      return {
        memories: assembly.items.map((item, i) => hostedMemory(item, diagnostics.items[i].ref)),
        mode: semantic.state === "ready" ? "semantic" : "lexical",
        ...(semantic.state === "unavailable" && { degraded: "semantic_unavailable" }),
        internal: { coverage: coverage.status === "partial" ? "partial" : "complete" },
      };
    } catch (error) {
      if (signal?.aborted) throw new CoreError("index_unavailable");
      throw error;
    }
  };
}

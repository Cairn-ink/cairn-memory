import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { captureMaskingHooksTest, captureMaskingTests } from "../../core/test/helpers/service-capture-masking.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

function open(_t, { capabilities, hooks }) {
  const clock = assemblyClock();
  const storage = createMemoryAdapter({ now: clock.nowMs, capabilities, hostWriteHooks: !!hooks });
  return { storage, clock, async stored() {
    const rows = (await storage.harness.dump()).flatMap(owner => owner.rawRows);
    return Object.fromEntries(rows.map(({ messageId, content }) => [messageId, content]));
  } };
}

captureMaskingTests(test, "Memory", open);
captureMaskingHooksTest(test, open, syntheticHooks);

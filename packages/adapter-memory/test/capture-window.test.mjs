import test from "node:test";
import { checkWindow, windowCases } from "@cairn-ink/conformance/capture-window";
import { createMemoryAdapter } from "../src/index.mjs";

for (const name of windowCases) test("memory " + name, async () => {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: true, documentCards: true, contextRead: true, placement: true, semanticRetrieval: true, inspect: true,
  } });
  await checkWindow(name, { storage, owner: "owner" });
});

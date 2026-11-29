import test from "node:test";
import { forgottenSourceTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { createMemoryAdapter } from "../src/index.mjs";

forgottenSourceTests(test, () => createMemoryAdapter({
  capabilities: { rawArchive: true, contextRead: true, inspect: true, semanticRetrieval: true, placement: true },
}));

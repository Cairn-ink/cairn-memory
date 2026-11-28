import test from "node:test";
import { forgottenSourceTests } from "../../conformance/test/forgotten-source-memories.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

forgottenSourceTests(test, async () => ({
  storage: createMemoryAdapter({ capabilities: { rawArchive: true, contextRead: true, inspect: true, semanticRetrieval: true } }),
}));

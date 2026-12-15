import { test } from "node:test";
import { hiddenRowTests } from "../../core/test/helpers/memory-redaction-hidden-row-scenarios.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

hiddenRowTests(test, () => ({
  storage: createMemoryAdapter({ capabilities: { rawArchive: true } }),
  sessionRef: ({ client, sessionId }) => ({ client, sessionId }),
}));

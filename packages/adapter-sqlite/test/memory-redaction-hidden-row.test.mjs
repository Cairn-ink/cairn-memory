import { test } from "node:test";
import { hiddenRowTests } from "../../core/test/helpers/memory-redaction-hidden-row-scenarios.mjs";
import { scope } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import { captureFixture } from "./capture-fixtures.mjs";

hiddenRowTests(test, async t => {
  const { adapter, close } = await captureFixture();
  t.after(close);
  return {
    storage: adapter,
    sessionRef: ({ client, sessionId }) => ({ client, sessionKeyHash: adapter.hashSessionKey(scope, client, sessionId) }),
  };
});

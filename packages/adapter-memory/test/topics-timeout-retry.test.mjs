import { test } from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";
import { checkTopicTimeoutRetries } from "../../conformance/test/topic-timeout-retry-cases.mjs";

test("memory adapter topic timeout retry conformance", t => checkTopicTimeoutRetries(t, (_t, _scope, options) =>
  createMemoryAdapter({ ...options, capabilities: { placement: true, documentCards: true } })));

import { test } from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";
import { checkTopicReoffers } from "../../conformance/test/topic-reoffer-cases.mjs";

test("memory adapter topic re-offer conformance", t => checkTopicReoffers(t, (_t, _scope, options) =>
  createMemoryAdapter({ ...options, capabilities: { placement: true, documentCards: true } })));

import assert from "node:assert/strict";
import { test } from "node:test";
import { routeDocumentMessages } from "@cairn-ink/core/routing";

const messages = [{ id: "message", role: "user", content: "The garden opens after sunrise. ".repeat(25) }];
const expected = { chosen: [], drops: { extract_only: 1, capture_limit: 0 } };

test("routing ignores userProse inherited from an options prototype", () => {
  assert.deepEqual(routeDocumentMessages(messages, Object.create({ userProse: true })), expected);
});

test("routing ignores userProse inherited from Object.prototype when options are omitted", () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "userProse");
  Object.defineProperty(Object.prototype, "userProse", { value: true, configurable: true });
  try {
    assert.deepEqual(routeDocumentMessages(messages), expected);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, "userProse", previous);
    else Reflect.deleteProperty(Object.prototype, "userProse");
  }
});

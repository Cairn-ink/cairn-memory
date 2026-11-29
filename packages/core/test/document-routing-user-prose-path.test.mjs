import assert from "node:assert/strict";
import { test } from "node:test";
import { routeDocumentMessages } from "@cairn-ink/core/routing";

const messages = [{ id: "message", role: "user", content: "The garden opens after sunrise. ".repeat(25) }];
const expected = { chosen: [], drops: { extract_only: 1, capture_limit: 0 } };

test("routing ignores a non-enumerable own userProse option", () => {
  const options = Object.defineProperty({}, "userProse", { value: true });
  assert.deepEqual(routeDocumentMessages(messages, options), expected);
});

test("routing does not call an own enumerable userProse getter", () => {
  const options = { get userProse() { assert.fail("the getter should not run"); } };
  assert.deepEqual(routeDocumentMessages(messages, options), expected);
});

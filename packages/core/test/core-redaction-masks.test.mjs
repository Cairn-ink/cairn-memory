import assert from "node:assert/strict";
import test from "node:test";
import { coreRedactionMasks } from "../src/privacy/redact.mjs";

test("coreRedactionMasks rejects non-strings before coercion", () => {
  const trap = { [Symbol.toPrimitive]() { throw new Error("unexpected coercion"); } };
  for (const value of [5, null, undefined, {}, [], new String("password=example123"), false, 1n, Symbol(), trap]) {
    assert.throws(() => coreRedactionMasks(value), TypeError);
  }
});

test("coreRedactionMasks preserves original string offsets", () => {
  for (const [text, masks] of [
    ["", []],
    ["窯爐 🔥", []],
    ["https://guest:example@example.test", []],
    ["password=example123", [[9, 19]]],
    ["🔑 api_key=example123 and token=example456", [[11, 21]]],
    ["Bearer abcdefghijklmnopqrstuvwxyz", [[0, 33]]],
  ]) {
    assert.deepEqual(coreRedactionMasks(text), masks);
  }
});

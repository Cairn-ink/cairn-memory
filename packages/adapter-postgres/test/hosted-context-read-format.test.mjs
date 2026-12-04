import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { readSet, tokenCount } from "../../core/test/helpers/context-read-compact.mjs";
import { fixture, observationText, request } from "../../core/test/helpers/context-read-compact-fill.mjs";
import { formatHostedCompactContext } from "../src/index.mjs";

test("hosted formatting matches the hook for all five fixtures", () => {
  const hook = readFileSync(new URL("../../../plugins/cairn-memory/scripts/hook.mjs", import.meta.url), "utf8");
  const source = /^function contextReadLine\(memory\) \{[\s\S]*?^\}/mu.exec(hook);
  assert.ok(source, "the hook defines contextReadLine");
  const contextReadLine = runInNewContext(`(${source[0]})`);
  const memories = [
    { id: "undated", date: null, text: "No receipt date." },
    { id: "café", date: "2032-02-29", text: "Cafe\u0301, Αθήνα, café" },
    { id: "東京", date: "2020-01-01", text: "臺北、東京、서울" },
    { id: "long", date: null, text: "A long item. ".repeat(1200) },
    { id: "emoji-😀", date: "2029-12-31", text: " 😊\n\nSecond line 🚀\r\n" },
  ].map(memory => ({ ...memory, scope: "personal" }));
  const items = memories.map(({ date, text }) => ({ date: date === null ? null : date + "T23:59Z", body: text }));
  const refs = memories.map(({ id }) => ({ id, scope: { owner: "reader", namespace: null } }));
  for (const [i, memory] of memories.entries()) {
    assert.equal(formatHostedCompactContext({ items: [items[i]] }, [refs[i]]), contextReadLine(memory));
  }
  assert.equal(formatHostedCompactContext({ items }, refs), memories.map(contextReadLine).join("\n"));
  assert.equal(formatHostedCompactContext({ items: [] }, []), "");
});

test("compact trials and final formatting align each item with its ref", async () => {
  for (const linked of [false, true]) {
    const calls = [];
    const { service } = fixture({ count: tokenCount }, { size: 4, withReceipts: !linked, withLinkedCard: linked,
      block(value, refs) {
        calls.push({ value, refs });
        return formatHostedCompactContext(value, refs);
      },
    });
    const result = await service.readContext(readSet, { ...request,
      ...(linked && { representation: "context-compact-v2", types: ["memory", "card"] }),
    });
    assert.deepEqual(calls[0].refs, []);
    assert.ok(calls.length > 3);
    for (const { value, refs } of calls) {
      assert.equal(value.items.length, refs.length);
      for (const [i, { id, scope }] of refs.entries()) {
        assert.deepEqual(scope, { owner: readSet.owner, namespace: readSet.namespaces[0] });
        const body = id === "field-notes" ? "Field Notes\nCheck the telescope before observing."
          : observationText(Number(id.slice("observation-".length)));
        assert.equal(value.items[i].body, body);
      }
    }
    assert.deepEqual(calls.at(-1).refs.map(({ id }) => id), result.diagnostics.items.map(({ ref }) => ref.id));
    assert.equal(calls.at(-1).refs.some(({ id }) => id === "field-notes"), linked);
  }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const digest = text => createHash("sha256").update(text).digest("hex");
const topicRetryAfterMs = 1_000;
const topicMaxAttempts = 2;

export async function checkTopicTimeoutRetries(t, open) {
  for (const kind of ["memory", "card"]) {
    await t.test(kind, async t => {
      const scope = { owner: "owner", namespace: null };
      let now = 100;
      const { uow, memories, documentCards, placement } = await open(t, scope, {
        now: () => now, topicRetryAfterMs, topicMaxAttempts,
      });
      const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
      const pending = () => uow.run(scope.owner, { readOnly: true }, tx => kind === "memory"
        ? placement.pending(tx, scope, { limit: 5 })
        : placement.pendingCards(tx, scope, { limit: 5 }));
      const markFailed = (guard, code) => write(tx => kind === "memory"
        ? placement.markFailed(tx, scope, [guard.memoryId], code)
        : placement.markCardsFailed(tx, scope, [guard.cardId], code));
      async function seed(id, text) {
        if (kind === "memory") {
          const { id, revision } = await write(tx => memories.insert(tx, scope, {
            kind: "fact", origin: "explicit", text, textHash: "sha256:" + digest(text), confidence: 1,
            source: { kind: "mcp", client: null, sessionId: null },
            embedding: { model: "fixture", vector: [1, ...Array(1535).fill(0)] },
          }, [], now));
          return { memoryId: id, revision };
        }
        const card = {
          id, scope, origin: "import", title: text, body: text, contentHash: digest(text),
          date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
        };
        await write(tx => documentCards.put(tx, scope, card));
        return { cardId: card.id, contentHash: card.contentHash };
      }

      const timeout = await seed("timeout", "Timed out");
      const terminal = await seed("terminal", "Classification failed");
      assert.deepEqual(new Set(await pending()), new Set([timeout, terminal]));
      await markFailed(timeout, "model_timeout");
      await markFailed(terminal, "classification_failed");
      now += topicRetryAfterMs - 1;
      assert.deepEqual(await pending(), [], "The delay applies to the timeout receipt");
      now += 2;
      const afterDelay = await pending();
      await markFailed(timeout, "model_timeout");
      now += topicRetryAfterMs + 1;
      assert.deepEqual(await pending(), [], "The timeout receipt has reached the attempt cap");
      assert.deepEqual(afterDelay, [timeout], "Only the timeout receipt is eligible after the delay");
    });
  }
}

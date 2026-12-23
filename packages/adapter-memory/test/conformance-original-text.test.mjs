import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ORIGINAL_TEXT_CASES } from "@cairn-ink/conformance/original-text";
import { createMemoryAdapter } from "@cairn-ink/adapter-memory";

async function open() {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: true, documentCards: true, fingerprintKey: true, shingleSuppression: true, originalText: true,
  } });
  const owner = randomUUID();
  const dump = () => storage.harness.dump();
  return {
    storage, owner,
    async rawTexts() {
      return (await dump()).flatMap(({ rawRows = [] }) => rawRows).map(({ sessionId, messageId, content, original }) =>
        [sessionId, messageId, content, original ?? null]);
    },
    everything: async () => JSON.stringify(await dump()),
  };
}

for (const { title, run } of ORIGINAL_TEXT_CASES) test(`In-memory original text: ${title}`, () => run(open));

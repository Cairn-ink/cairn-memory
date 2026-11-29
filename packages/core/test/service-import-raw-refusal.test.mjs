import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

function setup(retryError, denialError) {
  const { deps } = serviceFake({ capture: true, rawArchive: true, writes: true, forgetting: {} });
  const { storage } = deps;
  const session = { client: "archive", sessionId: randomUUID() };
  const messages = [{ id: randomUUID(), role: "user", content: "Before．Keep the door shut! After.", occurredAtMs: 10 }];
  const candidatesSeen = [];
  const denialCalls = [];
  const service = createMemoryService({
    ...deps,
    storage: {
      ...storage,
      suppressions: {
        ...storage.suppressions,
        async snapshot(_tx, _scope, candidates) {
          candidatesSeen.push(candidates);
          if (candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
          throw retryError;
        },
      },
      raw: {
        ...storage.raw,
        async importArchive() { assert.fail("Refused batch reached the archive"); },
        async recordForgottenImportSources(_tx, scope, session, messages, options) {
          denialCalls.push({ scope, session, messages, options });
          if (denialError) throw denialError;
          return { denied: 1 };
        },
      },
    },
  });
  return {
    async check(publicCode, recordsDenial) {
      await assert.rejects(service.importRawMessages(scope, [{ ...session, messages }]),
        { name: "CoreError", code: publicCode, message: publicCode });
      assert.deepEqual(candidatesSeen, [{ ...session, occurredAtMs: [10] }, {}]);
      const prepared = messages.map(message => ({ ...message, content: "Before.Keep the door shut! After." }));
      assert.deepEqual(denialCalls, recordsDenial ? [{ scope, session, messages: prepared, options: { forgotten: [] } }] : []);
      if (recordsDenial) {
        assert.deepEqual(Object.getOwnPropertyDescriptor(denialCalls[0].options, "originals"), {
          value: messages.map(({ content }) => content), enumerable: false, writable: false, configurable: false,
        });
      }
    },
  };
}

test("two ineligible Raw snapshots defer forgotten source matching to the adapter", async () => {
  await setup(new CoreError("ineligible")).check("ineligible", true);
});

test("a normalized capture-disabled text-only refusal preserves the original Raw refusal", async () => {
  await setup({ code: "capture_disabled" }).check("ineligible", true);
});

test("a deny-only revision conflict takes precedence after two Raw snapshot refusals", async () => {
  await setup(new CoreError("ineligible"), new CoreError("revision_conflict")).check("revision_conflict", true);
});

test("a non-recoverable text-only snapshot error keeps the original Raw refusal without a denial call", async () => {
  await setup(new CoreError("storage_error")).check("ineligible", false);
});

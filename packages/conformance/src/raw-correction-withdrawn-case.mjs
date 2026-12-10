import { check, equal } from "./support.mjs";

/** @import { MemoryService, RawCorrectionAddress, RawCorrectionStep, Scope, StorageAdapter, Tx } from "@cairn-ink/core/ports" */
/** @typedef {Required<Pick<StorageAdapter, "uow" | "raw" | "rawCorrections">>} Stores */
/** @typedef {Pick<MemoryService, "readRawApplied" | "countRawCorrections" | "exportRawCorrections">} Reads */
/** @typedef {(title: string, run: () => Promise<void>) => Promise<void>} Check */

const original = "The marker is red. The tray is round.";
const session = { client: "mcp", sessionId: "conversation" };
const invalidAddress = { ...session, messageId: "invalid-withdrawal" };
const controlAddress = { ...session, messageId: "valid-withdrawal" };
const invalidAfter = "green";

/** @param {string} before @param {string} after @param {number} version
 * @param {string | null} [amends] @returns {RawCorrectionStep} */
function step(before, after, version, amends = null) {
  const start = original.indexOf(before);
  return {
    correctionId: crypto.randomUUID(), start, end: start + before.length, after,
    createdAtMs: version, amends, state: before === after ? "withdrawn" : "active",
  };
}

/** @param {{ storage: Stores, scope: Scope, service: Reads,
 * replaceAfter(correctionId: string, after: string): Promise<void> }} fixture
 * @param {Check} runCheck */
export async function runRawCorrectionWithdrawnCase({ storage, scope, service, replaceAfter }, runCheck) {
  const { raw, rawCorrections, uow } = storage;
  /** @template T @param {(tx: Tx) => Promise<T>} body */
  const write = body => uow.run(scope.owner, { pauseLock: true }, body);

  /** @param {RawCorrectionAddress} address */
  async function seed(address) {
    const { client, sessionId, messageId } = address;
    const archived = await write(tx => raw.archive(tx, {
      scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64),
    }, [{ id: messageId, role: "user", content: original, occurredAtMs: 1200 }]));
    equal(archived.archived, 1, "Archived a Raw message");
    const component = await uow.run(scope.owner, { readOnly: true }, tx => rawCorrections.component(tx, scope, address));
    check(component, "Raw message has a correction component");
    const first = step("red", "blue", 1);
    const withdrawal = step("red", "red", 2, first.correctionId);
    // The independent active correction makes the count depend on history visibility.
    const independent = step("round", "square", 3);
    for (const [expectedVersion, row] of [first, withdrawal, independent].entries()) {
      const result = await write(tx => rawCorrections.write(tx, scope, {
        groupId: crypto.randomUUID(), members: [{ ...component.root, expectedVersion, step: row }],
      }));
      equal(result.status, "written", "Stored a correction");
    }
    return withdrawal.correctionId;
  }

  const invalidWithdrawal = await seed(invalidAddress);
  await seed(controlAddress);
  await replaceAfter(invalidWithdrawal, invalidAfter);

  await runCheck("read hides the message and keeps the control visible", async () => {
    const [invalid, control] = await service.readRawApplied(scope, { refs: [invalidAddress, controlAddress] });
    equal([invalid, control.status, control.status === "visible" ? control.text : null],
      [{ status: "not_found" }, "visible", "The marker is red. The tray is square."],
      "Read hides the malformed history and returns the control's applied text");
  });

  await runCheck("count includes only the control's active correction", async () => {
    equal(await service.countRawCorrections(scope, { sessions: [session] }),
      [{ ...session, corrections: 1 }], "Count only includes the valid history");
  });

  const exported = await service.exportRawCorrections(scope, { cursor: null, limit: 20 });
  await runCheck("export includes only the control history", async () => {
    equal(exported.items.map(({ raw, state, after }) => [raw, state, after]),
      [[controlAddress, "amended", "blue"], [controlAddress, "withdrawn", "red"],
        [controlAddress, "active", "square"]], "Export only includes the valid history");
  });
  await runCheck("export omits the malformed withdrawal text", async () => {
    check(!exported.items.some(({ after }) => after === invalidAfter), "Export omits the malformed withdrawal text");
  });
}

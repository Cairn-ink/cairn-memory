import { identifier, validateObject } from "../capture/validate.mjs";
import { CoreError } from "../errors.mjs";
import { entry, scopeOf } from "./entry.mjs";

/** @param {unknown} input */
export function undoImportInput(input) {
  const { client, importId } = validateObject(input, ["client", "importId"]);
  const id = identifier(importId);
  if (id.includes(":")) throw new CoreError("invalid_input");
  return { client: identifier(client), importId: id };
}

/** @param {import("../ports/index.d.ts").StorageAdapter} storage
 * @returns {import("../ports/index.d.ts").MemoryService["undoImport"]} */
export function undoImportMethod({ imports, uow, capabilities, rationale, proceduralTags }) {
  return entry(async (target, input) => {
    const scope = scopeOf(target);
    const selection = undoImportInput(input);
    if (typeof imports?.undo !== "function" ||
        (capabilities.rationaleEdges && !rationale) || (capabilities.proceduralTags && !proceduralTags)) {
      throw new CoreError("capability_unavailable");
    }
    const counts = {
      sessions: 0, rawDeleted: 0, receiptsDeleted: 0, memoriesDeleted: 0, memoriesRepointed: 0,
      cardsDeleted: 0, amendmentsDeleted: 0, eventsDeleted: 0, eventMessagesBlanked: 0,
    };
    let chunks = 0;
    /** @type {string | null} */
    let after = null;
    do {
      const chunk = await uow.run(scope.owner, { pauseLock: true }, async tx => {
        const result = await imports.undo(tx, scope, selection, after);
        for (const id of result.deletedMemoryIds) {
          if (capabilities.rationaleEdges) await rationale?.invalidate(tx, scope, id);
          if (capabilities.proceduralTags) await proceduralTags?.clear(tx, scope, id);
        }
        return result;
      });
      if (chunk.sessions) chunks++;
      for (const key of /** @type {(keyof typeof counts)[]} */ (Object.keys(counts))) counts[key] += chunk[key];
      after = chunk.next;
    } while (after !== null);
    return { ...counts, chunks };
  });
}

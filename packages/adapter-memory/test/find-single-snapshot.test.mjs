import { CoreError as AdapterError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { createMemoryAdapter } from "../src/index.mjs";
import { testSingleSnapshotFind } from "../../core/test/helpers/single-snapshot-find.mjs";

for (const fingerprintKey of [true, false]) {
  const open = run => run(createMemoryAdapter({
    now: () => 10_000,
    documentCardSearch: true,
    capabilities: { fingerprintKey, documentCards: true, rawArchive: true, inspect: true, semanticRetrieval: true },
  }), { owner: "owner", namespace: null });
  testSingleSnapshotFind(open, fingerprintKey ? "keyed memory" : "keyless memory", { createMemoryService, AdapterError });
}

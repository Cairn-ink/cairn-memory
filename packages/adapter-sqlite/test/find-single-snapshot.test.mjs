import { CoreError as AdapterError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteAdapter } from "../src/index.mjs";
import { testSingleSnapshotFind } from "../../core/test/helpers/single-snapshot-find.mjs";

async function open(run) {
  const dir = await mkdtemp(join(tmpdir(), "find-snapshot-"));
  const filename = join(dir, "store.sqlite");
  const options = { now: () => 10_000, capabilities: { semanticRetrieval: true } };
  let storage;
  try {
    storage = await openSqliteAdapter(filename, options);
    await run(storage, { owner: "owner", namespace: null }, async () => {
      await storage.close();
      storage = await openSqliteAdapter(filename, options);
      return storage;
    });
  } finally {
    try {
      await storage?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

testSingleSnapshotFind(open, "sqlite", { createMemoryService, AdapterError });

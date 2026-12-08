import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { captureMaskingTests } from "../../core/test/helpers/service-capture-masking.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

async function open(t, { capabilities }) {
  const clock = assemblyClock();
  const file = scratch();
  let sqlite;
  t.after(async () => { try { await sqlite?.close(); } finally { file.remove(); } });
  sqlite = await openStorage(file.path);
  const storage = createSqliteAdapter(sqlite, { now: clock.nowMs, capabilities });
  return { storage, clock,
    documentCardSessionKey: ({ client, sessionId }) => storage.hashSessionKey({ owner: "owner", namespace: null }, client, sessionId),
    stored: () => storage.uow.run("owner", { readOnly: true }, tx => sqlite.port(tx, "owner", {}, db =>
      Object.fromEntries(db.prepare("SELECT message_key, content FROM cairn_raw_messages").all()
        .map(row => [JSON.parse(row.message_key), JSON.parse(row.content)])))),
  };
}

captureMaskingTests(test, "SQLite", open);

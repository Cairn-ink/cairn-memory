import test from "node:test";
import { checkRace, races } from "@cairn-ink/conformance/capture-races";
import { openStorage } from "../src/schema/open.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { scratch, testAccess } from "./storage-fixtures.mjs";

for (const name of races) test("sqlite " + name, async t => {
  const file = scratch();
  t.after(() => file.remove());
  const opened = await openStorage(file.path);
  const storage = createSqliteAdapter(opened, { capabilities: {
    documentCards: true, contextRead: true, placement: true, semanticRetrieval: true,
  } });
  t.after(() => storage.close());
  const scope = { owner: "owner", namespace: null };
  await checkRace(name, { storage, owner: scope.owner, leaseProofs: false,
    sessionKey: (client, id) => storage.hashSessionKey(scope, client, id),
    change: edit => testAccess({ adapter: storage, port: opened.port }, scope, { write: true }, db => {
      const messages = JSON.parse(db.prepare("SELECT messages FROM cairn_capture_outbox WHERE event_key = ?").get(JSON.stringify("race")).messages);
      edit(messages);
      db.prepare("UPDATE cairn_capture_outbox SET messages = ? WHERE event_key = ?").run(JSON.stringify(messages), JSON.stringify("race"));
    }),
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { legacyReceiptAddressDenial, receiptAddressDenial } from "../src/receipt-identity.mjs";
import { editFixture, scratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, project, service } from "./migration-fixtures.mjs";
import { seedLiveMigration } from "./migration-live-fixtures.mjs";
import { legacyRawVisible } from "./raw-migration-fixtures.mjs";

const source = { kind: "mcp", client: null, sessionId: null };

for (const repair of [true, false]) {
  test(`forget hides the withdrawn receipt's archived turn after ${repair ? "serving-open repair" : "fresh cutover"}`, async t => {
    const { input, live } = await seedLiveMigration(scratch(t), 29);
    const scope = coreScope(live.namespace);
    const id = live.memory.id;
    const ref = { type: "memory", id };
    const receipt = editFixture(input.path, db => db.prepare(`SELECT client, session_id AS sessionId,
      event_id AS messageId, role FROM receipts WHERE memory_id = ?`).get(id));
    const addressToken = legacyReceiptAddressDenial(receipt);
    // Legacy forget can leave the address token without fencing this
    // survivor's independently retained Raw turn.
    if (!repair) editFixture(input.path, db => db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)")
      .run(scope.owner, live.namespace.scope, "", addressToken));
    assert.ok((await legacyRawVisible(input.path)).some(({ content }) => content === live.raw));
    await createLegacyBackup(input);
    await migrateLegacyStore(input);

    if (repair) {
      // Reproduce the older published target after a legacy sharer forget.
      // The old projection copied the survivor's receipt and its archive spans.
      editFixture(input.destination, db => {
        const keys = [scope.owner, JSON.stringify(scope.namespace)];
        const { body } = db.prepare("SELECT body FROM cairn_receipts WHERE memory_id = ?").get(id);
        assert.ok(JSON.parse(body).legacy.spans.length);
        const insert = db.prepare("INSERT OR IGNORE INTO cairn_legacy_denials VALUES (?, ?, ?)");
        insert.run(...keys, addressToken);
        insert.run(...keys, receiptAddressDenial(receipt));
        db.exec(`UPDATE cairn_migration SET source_evidence =
          json_set(json_remove(source_evidence, '$.forgottenReceiptRepair'), '$.receiptAddressRepair', 1)`);
      });
    }

    const storage = await openSqliteAdapter(input.destination, { capabilities: { documentCards: true } });
    t.after(() => storage.close());
    const api = service(storage);
    assert.deepEqual((await api.read(scope, ref)).receipts, []);
    assert.deepEqual((await api.inspect(scope, { memoryId: id })).receipts, []);
    const inScope = { owner: scope.owner, namespaces: [scope.namespace] };
    const allScopes = { ...inScope, namespaces: [scope.namespace, coreScope(project).namespace] };
    const firstTerm = live.raw.split(" ")[0];
    const control = "Unrelated archived source control";
    await api.importRawMessages(scope, [{ client: "codex", sessionId: "independent-source",
      messages: [{ id: "unrelated-turn", role: "user", content: control, occurredAtMs: null }] }]);
    const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
    const original = await read(tx => storage.raw.raw(tx, inScope, firstTerm, "search", { limit: 10 }));
    const [archived] = original.segments;
    assert.equal(archived.content, live.raw);
    assert.ok((await read(tx => storage.raw.listRaw(tx, inScope, { limit: 10, cursor: null })))
      .items.some(({ ref }) => ref.id === archived.ref.id));
    assert.deepEqual(await read(tx => storage.spanLineage.resolveSpans(tx, scope, id)), []);

    assert.equal((await api.forget(scope, id, source)).status, "forgotten");
    assert.equal((await api.read(scope, ref)).status, "not_found");

    await read(async tx => {
      const search = await storage.raw.raw(tx, inScope, firstTerm, "search", { limit: 10 });
      const containsTurn = ({ ref, content }) => ref.id === archived.ref.id || content.includes(live.raw);
      const otherPaths = [];
      for (const intent of ["search", "context"]) {
        const found = await storage.raw.raw(tx, allScopes, "archived source", intent, { limit: 10, offset: 0 });
        assert.ok(found.segments.some(({ content }) => content === control));
        otherPaths.push(found.segments.some(containsTurn));
      }
      const items = [];
      let cursor = null;
      do {
        const page = await storage.raw.listRaw(tx, allScopes, { limit: 1, cursor });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== null);
      assert.ok(items.some(({ content }) => content === control));
      assert.deepEqual({
        searches: search.segments.length,
        paginatedSearch: otherPaths[0],
        contextSearch: otherPaths[1],
        listing: items.some(containsTurn),
      }, { searches: 0, paginatedSearch: false, contextSearch: false, listing: false });
    });
  });
}

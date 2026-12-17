import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requireCapability } from "../../core/src/capabilities.mjs";
import { now, remember, serviceFor, sha } from "../../adapter-memory/test/raw-correction-denial.test.mjs?shared";
import { fixture, testAccess } from "./storage-fixtures.mjs";

for (const order of ["before", "after"]) {
  test("SQLite refuses correction " + order + " forget", async t => {
    const db = await fixture();
    t.after(db.close);
    const storage = db.adapter;
    const scope = { owner: randomUUID(), namespace: null };
    const service = serviceFor(storage);
    const forget = await remember(service, scope);
    const key = { scope, client: "capture", sessionId: "harbor", eventId: "one", payloadDigest: sha("one") };
    const message = { id: "wharf-turn", role: "user", content: "Tulips bloom at the pier.", occurredAtMs: now };
    const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
    assert.equal((await write(tx => storage.raw.archive(tx, key, [message]))).archived, 1);
    const snapshot = () => testAccess(db, scope, {}, connection =>
      connection.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
        .map(({ name }) => [name, connection.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]));
    const visible = async () => {
      const payload = JSON.stringify(await service.listRawMessages(scope, { cursor: null, limit: 10 }));
      for (const marker of [message.id, message.content]) assert.ok(payload.includes(marker));
    };
    if (order === "after") await forget();
    await visible();
    const before = await snapshot();
    assert.equal(storage.rawCorrections, undefined);
    assert.equal(storage.capabilities.rawCorrections, false);
    await assert.rejects(write(() => requireCapability(storage.capabilities, "rawCorrections")),
      { code: "capability_unavailable" });
    assert.deepEqual(await snapshot(), before);
    if (order === "before") await forget();
    await visible();
  });
}

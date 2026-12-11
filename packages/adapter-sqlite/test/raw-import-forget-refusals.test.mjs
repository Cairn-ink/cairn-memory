import assert from "node:assert/strict";
import test from "node:test";
import { hostedV1Digest } from "@cairn-ink/core";
import { forgottenSourceFixture } from "@cairn-ink/conformance/forgotten-source-memories";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { receiptAddressDenial } from "../src/receipt-identity.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { scratch, sha256, testAccess } from "./storage-fixtures.mjs";

const sentence = "The checklist is kept in the top drawer.";

const blockers = {
  tombstone(fixture, scope, session, target) {
    return testAccess(fixture, scope, { write: true }, db => {
      db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)")
        .run(...scopeKey(scope), receiptAddressDenial({ ...session, messageId: target.id }));
    });
  },
  "lineage fence"({ adapter }, scope, session, target) {
    const root = { ...session, sessionId: "root", scope, eventId: "root-event", payloadDigest: sha256(target.content) };
    return adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
      await adapter.raw.recordLineage(tx, root, [target]);
      await adapter.raw.fenceSession(tx, scope, root);
    });
  },
  "migrated window"(fixture, scope, _session, target) {
    return testAccess(fixture, scope, { write: true }, db => {
      db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, '', 'window', '', ?)")
        .run(...scopeKey(scope), JSON.stringify([target.occurredAtMs - 1, target.occurredAtMs + 1]));
    });
  },
  "migrated span"(fixture, scope, session, target) {
    const hash = fixture.adapter.hashSessionKey(scope, session.client, session.sessionId);
    return testAccess(fixture, scope, { write: true }, db => {
      db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, ?, 'span', ?, ?)")
        .run(...scopeKey(scope), JSON.stringify(session.client), hash, JSON.stringify([target.id, 0, target.content.length]));
    });
  },
  "migrated reservation"(fixture, scope, session, target) {
    const hash = fixture.adapter.hashSessionKey(scope, session.client, session.sessionId);
    return testAccess(fixture, scope, { write: true }, db => {
      db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, ?, 'reservation', ?, ?)")
        .run(...scopeKey(scope), JSON.stringify(session.client), hash, JSON.stringify(target.id));
    });
  },
};

for (const [blocker, block] of Object.entries(blockers)) {
  for (const entry of ["service", "direct"]) {
    for (const forget of [true, false]) {
      test(`${entry} Raw import under a ${blocker} ${forget ? "with" : "without"} forget text`, async t => {
        const { path, remove } = scratch();
        const storage = await openStorage(path);
        t.after(async () => {
          try { await storage.close(); }
          finally { remove(); }
        });
        const adapter = createSqliteAdapter({ ...storage, legacyRawHashing: blocker.startsWith("migrated") },
          { capabilities: { contextRead: true, semanticRetrieval: true, placement: true } });
        const f = await forgottenSourceFixture(() => adapter, t, { omittedArchiveIds: ["target"] });
        const [{ client, sessionId, occurredAtMs }] = await f.rawRows();
        const session = { client, sessionId };
        const content = forget && entry === "service" ? `The office opened. ${sentence} The office closed.` : sentence;
        const target = { id: "target", role: "user", content, occurredAtMs: occurredAtMs - 60_000 };
        await block({ adapter, port: storage.port }, f.scope, session, target);
        if (forget && entry === "service") {
          await f.record({ kind: "text", origin: "forget", mode: "full",
            text: { digests: [await hostedV1Digest(sentence)], keyId: null } });
        } else if (forget) {
          await f.recordText(sentence, "forget");
        }
        await f.visibility(f.ids);
        if (entry === "service") {
          assert.deepEqual(await f.service.importRawMessages(f.scope, [{ ...session, messages: [target] }]),
            { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });
        } else {
          assert.deepEqual(await f.importTurns([target]), { archived: 0, existing: 0, withheld: 1 });
        }
        await testAccess({ adapter, port: storage.port }, f.scope, {}, db => {
          assert.equal(db.prepare("SELECT count(*) AS count FROM cairn_raw_messages WHERE message_key = ?")
            .get(JSON.stringify(target.id)).count, 0);
        });
        await f.visibility(forget ? f.control : f.ids);
      });
    }
  }
}

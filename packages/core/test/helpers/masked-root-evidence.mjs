import assert from "node:assert/strict";
import { factIncarnationBody } from "../../src/index.mjs";
import { coreDigest } from "../../src/privacy/fingerprint.mjs";
import { clock, openService } from "./masked-dependents.mjs";

const author = { kind: "mcp", client: null, sessionId: null };
const page = { limit: 10, cursor: null };
const local = { id: "sprout", content: "The seedlings need shade.", role: "user", occurredAtMs: 1 };
const linked = { ...local, id: "tools", content: "Mail the compass to azurite@example.org." };
const serialize = result => JSON.stringify(result, (_, value) => {
  if (value instanceof Map || value instanceof Set) return [...value];
  return typeof value === "bigint" ? String(value) : value;
});

export async function checkRootEvidence({ storage, scope, pool, readers = { native: storage } }, client, complete) {
  const { owner } = scope;
  const project = { owner, namespace: storage.name === "postgres" ? "garden" : "project\0garden" };
  const selection = { owner, namespaces: [project.namespace] };
  const service = openService(storage);
  const sessionId = "mcp-save:greenhouse";
  const root = { client, sessionId, eventId: "root" };
  const parents = [linked];
  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
  if (pool) {
    assert.equal((await service.enqueueCapture(scope, { ...root, messages: parents })).status, "accepted");
    if (complete) assert.equal((await service.runCapture(scope, root)).status, "done");
  } else {
    await write(tx => storage.raw.recordLineage(tx, { scope, ...root,
      payloadDigest: clock.sha256Hex(JSON.stringify(parents)) }, parents));
  }
  const read = fn => storage.uow.run(owner, { readOnly: true }, fn);
  const messages = [local, ...parents];
  const event = { scope: project, client, sessionId, eventId: "project",
    payloadDigest: clock.sha256Hex(JSON.stringify(messages)) };
  assert.equal((await write(tx => storage.capture.admit(tx, event, messages))).status, "admitted");
  const refs = [];
  for (const message of messages) {
    const text = "Garden notes for " + message.id;
    const { id } = await write(tx => storage.memories.insert(tx, project, {
      text, textHash: "sha256:" + clock.sha256Hex(text.toLowerCase()), kind: "fact", origin: "explicit",
      source: author, confidence: 1,
      embedding: { model: "fixture", vector: Float32Array.of(1, ...Array(1535).fill(0)) },
    }, [{ client, sessionId, messageId: message.id, role: message.role, occurredAtMs: message.occurredAtMs }], 2));
    refs.push({ type: "memory", namespace: project.namespace, id });
  }

  async function observe(reader) {
    const view = openService(reader);
    const items = [];
    for (const { id } of refs) items.push(await view.read(project, { type: "memory", id }));
    return {
      fence: await read(tx => reader.fence.assertVisible(tx, selection, refs, "read")),
      lexical: await read(tx => reader.lexical.lexical(tx, selection, "garden", 10)),
      recent: await read(tx => reader.recent.recent(tx, selection, page)),
      hydrate: await read(tx => reader.hydrate.hydrate(tx, selection, refs, "read", { receipts: false })),
      read: items,
      serviceRecent: await view.recent(project, page),
      recall: await view.recall(project, "garden", { mode: "search" }),
      find: await view.find(project, "garden", { kinds: ["memory"] }),
    };
  }
  for (const reader of Object.values(readers)) {
    for (const [route, result] of Object.entries(await observe(reader))) {
      for (const ref of refs) assert.ok(serialize(result).includes(ref.id), route + " before forget");
    }
  }

  if (pool) {
    const undo = await service.undoImport(scope, { client, importId: "mcp-save" });
    assert.equal(undo.eventsDeleted, 1);
    assert.equal(undo.rawDeleted, Number(complete));
    const proof = await pool.query("SELECT 1 FROM capture_raw_lineage WHERE user_id=$1 AND client=$2 AND session_id=$3",
      [owner, client, sessionId]);
    assert.equal(proof.rowCount, 1);
  }
  if (complete) {
    const saved = await service.save(scope, linked.content, author, "fact");
    assert.equal(saved.status, "saved");
    assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
  } else {
    const fact = { ...scope, actionId: "personal", kind: "text", origin: "forget", mode: "exact",
      text: { digests: [await coreDigest("Mail the compass to [REDACTED].")], maskedSpans: 1 } };
    await write(tx => storage.suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact))));
  }
  const hidden = [refs[1].id, linked.content, "azurite@", linked.id, "Garden notes for tools"];
  const leaks = [];
  async function verify(stage) {
    for (const [name, reader] of Object.entries(readers)) {
      for (const [route, result] of Object.entries(await observe(reader))) {
        const output = serialize(result);
        assert.ok(output.includes(refs[0].id), route + " dropped the independent row");
        if (hidden.some(marker => output.includes(marker))) leaks.push([stage, name, route]);
      }
    }
  }
  await verify("missing");
  // Clean content on the other client cannot authenticate this root.
  const other = { ...linked, content: "Copper trays are on the shelf." };
  const alias = client === "desk" ? "mcp" : "desk";
  await service.importRawMessages(scope, [{ client: alias, sessionId, messages: [other] }]);
  await verify("alias");
  assert.equal((await service.enqueueCapture(scope, { ...root, eventId: "other", messages: [other] })).status, "accepted");
  await verify("different own admission");
  assert.equal((await service.enqueueCapture(scope, { ...root, eventId: "restored", messages: parents })).status, "accepted");
  await verify("matching admission");
  assert.deepEqual(leaks, []);
}

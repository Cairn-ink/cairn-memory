import assert from "node:assert/strict";
import { factIncarnationBody } from "../../src/index.mjs";
import { coreDigest } from "../../src/privacy/fingerprint.mjs";
import { clock, openService } from "./masked-dependents.mjs";

const author = { kind: "mcp", client: null, sessionId: null };
const page = { limit: 10, cursor: null };
const local = { id: "sprout", content: "The seedlings need shade.", role: "user", occurredAtMs: 1 };
const linked = { ...local, id: "tools", content: "Mail the compass to azurite@example.org." };
const clear = { ...local, id: "tray", content: "The copper tray is in the shed." };
const serialize = result => JSON.stringify(result, (_, value) => {
  if (value instanceof Map || value instanceof Set) return [...value];
  return typeof value === "bigint" ? String(value) : value;
});

export async function checkRootScope(t, { storage, scope, readers = { native: storage } }, same, complete) {
  const { owner } = scope;
  const project = { owner, namespace: storage.name === "postgres" ? "garden" : "project\0garden" };
  const selection = { owner, namespaces: [project.namespace] };
  const service = openService(storage);
  const client = "desk", sessionId = "greenhouse";
  const root = { client, sessionId: same ? sessionId : "personal", eventId: "root" };
  // SQLite needs a unique archive to certify a root. Exercise the positive
  // match wherever the personal turn can be resolved in this fixture.
  const parents = complete || storage.name === "postgres" ? [linked, clear] : [linked];
  assert.equal((await service.enqueueCapture(scope, { ...root, messages: parents })).status, "accepted");
  if (complete) assert.equal((await service.runCapture(scope, root)).status, "done");

  const write = fn => storage.uow.run(owner, { pauseLock: true }, fn);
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
  for (const [name, reader] of Object.entries(readers)) {
    await t.test(name, async () => {
      const leaks = [];
      for (const [route, result] of Object.entries(await observe(reader))) {
        const output = serialize(result);
        assert.ok(output.includes(refs[0].id), route + " dropped the independent row");
        if (refs[2] && (name === "empty" || name === "native")) {
          assert.ok(output.includes(refs[2].id), route + " dropped a clear personal root");
        }
        if (hidden.some(marker => output.includes(marker))) leaks.push(route);
      }
      assert.deepEqual(leaks, []);
    });
  }
}

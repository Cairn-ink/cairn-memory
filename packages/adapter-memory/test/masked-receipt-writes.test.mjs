import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";

const author = { kind: "mcp", client: null, sessionId: null };
const token = "quartzfinchviolet";
const contact = "Mail the compass to azurite@example.org.";
const clean = "The orchard keeps six copper trays.";
const serialize = value => JSON.stringify(value, (_, field) =>
  field instanceof Map || field instanceof Set ? [...field] : typeof field === "bigint" ? String(field) : field);

async function rootReceipt(service, { storage, scope }, client, masked, descendant) {
  const alias = client === "desk" ? "mcp" : "desk";
  const name = masked ? "compass" : "orchard";
  const root = { client, sessionId: "mcp-save:" + name };
  const turn = { id: "source-" + name, role: "user", occurredAtMs: clock.nowMs(), content: clean };
  const copy = masked ? { ...turn, content: contact + " Parcel " + token + "." } : turn;
  const admit = async (client, message) => {
    const result = await service.enqueueCapture(scope, {
      ...root, client, eventId: name + "-" + client, messages: [message],
    });
    assert.equal(result.status, "accepted");
  };
  // Keep the conflicting admission while authenticating the clean root.
  await admit(alias, copy);
  await service.importRawMessages(scope, [{ ...root, messages: [turn] }]);
  await admit(client, turn);
  const retained = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.capture.load(tx, { scope, ...root, client: alias, eventId: name + "-" + alias }));
  assert.equal(retained.messages[0].content, copy.content);
  const sessionId = descendant ? "branch-" + name : root.sessionId;
  if (descendant) await service.importRawMessages(scope, [{ client, sessionId, messages: [turn] }]);
  return { client, sessionId, messageId: turn.id, role: turn.role, occurredAtMs: turn.occurredAtMs };
}

function recordingService(storage) {
  const calls = [];
  const vectors = new Map();
  function vector(text) {
    if (!vectors.has(text)) {
      const value = new Float32Array(1536);
      value[vectors.size] = 1;
      vectors.set(text, value);
    }
    return vectors.get(text);
  }
  const service = createMemoryService({
    storage, clock, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, call() { assert.fail("unexpected extraction"); } },
    contextReadCounter: { count: text => text.length }, contextReadFormat: ({ items }) => JSON.stringify(items),
    config: { explicitWindowFence: { enabled: false } },
    embedder: { model: "fixture", dimensions: 1536, async embed(...args) {
      calls.push(structuredClone(args));
      return args[0].map(vector);
    } },
  });
  return { service, calls, vector };
}

async function checkReads(service, { storage, scope }, row, control, embedding, operation) {
  const selection = { owner: scope.owner, namespaces: [null] };
  const context = { ...selection, accessGenerations: [1] };
  const read = fn => storage.uow.run(scope.owner, { readOnly: true }, fn);
  const request = { types: ["memory"], intent: "current", query: "ledger", semantic: false };
  const refs = [row, control].map(({ id, revision }) => ({ type: "memory", scope, id, revision }));
  function check(route, output, positive = control.id) {
    const data = serialize(output).toLowerCase();
    const label = operation + " " + route;
    assert.ok(data.includes(positive.toLowerCase()), label + " lost the control");
    for (const marker of [row.id, row.text, token, "azurite@", "source-compass"]) {
      assert.ok(!data.includes(marker.toLowerCase()), label + " exposed " + marker);
    }
  }
  check("list", await service.recent(scope, { limit: 20, cursor: null }));
  check("find", await service.find(scope, "ledger", { kinds: ["memory"] }));
  check("Context candidates", await service.findCandidates(context, request));
  check("Context assembly", await service.readContext(context, { ...request, raw: false }), control.text);
  for (const intent of ["current", "history"]) {
    const evidence = await read(tx => storage.contextRead.evidence(tx, context, refs, intent));
    assert.equal(evidence[0], null, operation + " " + intent);
    check("Context " + intent, evidence);
  }
  check("vector", await read(tx => storage.vector.vector(tx, selection, embedding, "fixture", 20)));
  assert.deepEqual(await service.read(scope, { type: "memory", id: row.id }), { status: "not_found" });
}

async function exercise(fixture, client, descendant) {
  const { storage, scope, dump } = fixture;
  const { service, calls, vector } = recordingService(storage);
  const save = (text, options) => service.save(scope, text, author, "fact", options);
  const seed = await save(contact);
  assert.equal(seed.status, "saved");
  assert.equal((await service.forget(scope, seed.item.id, author)).status, "forgotten");
  const receipt = await rootReceipt(service, fixture, client, true, descendant);
  const twin = await rootReceipt(service, fixture, client, false, descendant);

  async function write(operation, text, send) {
    const start = calls.length;
    const result = await send("  " + text.replace(" ", "\t  ") + "  ");
    assert.deepEqual(calls.slice(start), [[[text.toLowerCase()], {}]], operation + " embed arguments");
    assert.ok(!serialize(calls).toLowerCase().includes(token), operation);
    const rows = (await dump()).filter(row => row.text === text);
    assert.equal(rows.length, 1, operation + " must retain one row");
    const [row] = rows;
    assert.ok(row.id);
    return { result, row };
  }

  const { row: control, result: saved } = await write("clean", "Ledger maps the northern trail.", text =>
    save(text, { receipt: twin }));
  assert.equal(saved.status, "saved");
  assert.equal(saved.item.id, control.id);
  const unrelated = await save("The gallery opens on Sundays.");
  assert.equal(unrelated.status, "saved");

  async function suppressed(operation, text, send) {
    const { result, row } = await write(operation, text, send);
    const { indexRevision, ...response } = result;
    if (indexRevision !== undefined) assert.ok(Number.isSafeInteger(indexRevision));
    assert.deepEqual(response, { status: "suppressed" }, operation);
    const output = serialize(result).toLowerCase();
    for (const marker of [row.id, text, token]) assert.ok(!output.includes(marker.toLowerCase()), operation);
    await checkReads(service, fixture, row, control, vector(text.toLowerCase()), operation);
    return row;
  }

  const cite = text => save(text, { receipt });
  const first = await suppressed("save", "Ledger records amber shipments.", cite);
  const duplicate = await suppressed("duplicate", first.text, cite);
  assert.equal(duplicate.id, first.id);

  const original = await save("The fountain was installed in spring.");
  assert.equal(original.status, "saved");
  const { id, revision } = original.item;
  const corrected = await suppressed("correct", "Ledger dates the fountain to July.", text =>
    service.correct(scope, id, revision, text, author, { receipt }));
  assert.equal(corrected.id, id);
  assert.ok(corrected.revision > revision);

  const previous = await save("The kiln burns pine logs.");
  assert.equal(previous.status, "saved");
  const replaces = { id: previous.item.id, expectedRevision: previous.item.revision };
  const replacement = await suppressed("replacement", "Ledger lists oak fuel for the kiln.", text =>
    save(text, { receipt, relations: { replaces } }));
  assert.notEqual(replacement.id, replaces.id);
  const retired = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
    storage.memories.get(tx, scope, replaces.id));
  assert.equal(retired.historical, true);
  const visible = await service.read(scope, { type: "memory", id: unrelated.item.id });
  assert.equal(visible.status, "found");
  assert.equal(visible.item.text, unrelated.item.text);
  assert.ok(!serialize(calls).toLowerCase().includes(token));
}

export function receiptTests(options, make) {
  for (const client of ["desk", "mcp"]) for (const descendant of [false, true]) {
    const route = descendant ? "descendant" : "direct";
    test(client + " root, " + route + " receipt embeds only the submitted text", options, async t => {
      await exercise(await make(t), client, descendant);
    });
  }
}

// Other adapters import the same scenarios with their own storage fixtures.
// Their CI jobs install only their own package, so the memory adapter is
// loaded here and never by the shared part of this file.
if (process.argv[1] === import.meta.filename) {
  const { createMemoryAdapter } = await import("../src/index.mjs");
  receiptTests({}, () => {
    const scope = { owner: "copies", namespace: null };
    const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
    const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
    return { storage, scope, dump };
  });
}

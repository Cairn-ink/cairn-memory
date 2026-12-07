import { CoreError } from "@cairn-ink/core";
import { check, equal, rejects } from "./support.mjs";

/** @import { RawCorrectionAddress, RawCorrectionMember, RawCorrectionStep, RawCorrectionStore,
 * RawCorrectionWriteMember, Scope, Tx, UnitOfWork } from "@cairn-ink/core/ports" */
/** @typedef {{
 *  uow: UnitOfWork,
 *  store: RawCorrectionStore,
 *  withoutLineageKey?: RawCorrectionStore,
 *  namespaceSupported: boolean,
 *  seed(scope: Scope, address: RawCorrectionAddress, content: string, lineageContent?: string): Promise<void>,
 *  subcase(title: string, run: (() => Promise<void>) | null, skip?: string): Promise<void>,
 * }} RawCorrectionFixture */
/** @typedef {{id: string, title: string, needs: readonly ["rawCorrections"],
 *  run(f: RawCorrectionFixture): Promise<void>}} RawCorrectionCase */

const scope = { owner: "owner-a", namespace: null };
const other = { owner: "owner-b", namespace: null };
const rootAddress = { client: "client-a", sessionId: "session-root", messageId: "turn" };
const copyAddress = { ...rootAddress, sessionId: "session-copy" };
const missing = { ...rootAddress, messageId: "missing" };
const original = "red gate, east path";
const saveId = "save-one";
const receipt = { result: ["saved"], version: 1 };

/** @param {RawCorrectionFixture} f @param {Scope} [target] @param {RawCorrectionAddress} [address]
 * @param {string} [content] @param {string} [lineageContent] */
async function seed(f, target = scope, address = rootAddress, content = original, lineageContent = content) {
  await f.seed(target, address, content, lineageContent);
  const component = await read(f, (tx) => f.store.component(tx, target, address), target);
  check(component !== null, "Seeded Raw is present");
  return component.root;
}

/** @template T @param {RawCorrectionFixture} f @param {(tx: Tx) => Promise<T>} run @param {Scope} [target] */
function read(f, run, target = scope) {
  return f.uow.run(target.owner, { readOnly: true }, run);
}

/** @param {number} n */
function uuid(n) {
  return "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
}

/** @param {number} n @param {Partial<RawCorrectionStep>} [overrides] @returns {RawCorrectionStep} */
function step(n, overrides = {}) {
  return { correctionId: uuid(n), start: 0, end: 3, after: "blue", createdAtMs: n, amends: null, state: "active", ...overrides };
}

/** @param {RawCorrectionMember} root @param {RawCorrectionStep} next @param {number} [expectedVersion] */
function member(root, next, expectedVersion = 0) {
  return { ...root, expectedVersion, step: next };
}

/** @param {RawCorrectionFixture} f @param {readonly RawCorrectionWriteMember[]} members @param {number} [n] @param {Scope} [target] */
function write(f, members, n = 300, target = scope) {
  return f.uow.run(target.owner, {}, (tx) => f.store.write(tx, target, { groupId: uuid(n), members }));
}

/** @param {RawCorrectionFixture} f @param {RawCorrectionAddress} [address] @param {Scope} [target] */
async function entry(f, address = rootAddress, target = scope) {
  const [row] = await read(f, (tx) => f.store.forAddresses(tx, target, [address]), target);
  check(row !== null, "Raw entry exists");
  return row;
}

/** @param {string} text */
async function hash(text) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** @param {RawCorrectionFixture} f @param {string} correctionId @param {string} [key] @param {Record<string, unknown>} [data] */
function record(f, correctionId, key = saveId, data = receipt) {
  return f.uow.run(scope.owner, {}, (tx) => f.store.recordReceipt(tx, scope, { correctionId, saveId: key, receipt: data }));
}

/** @param {number} n @param {string} title @param {RawCorrectionCase["run"]} run @returns {RawCorrectionCase} */
function scenario(n, title, run) {
  return { id: "K-RAWCOR-" + n, title, needs: ["rawCorrections"], run };
}

export const RAW_CORRECTION_STORE_CASES = [
  scenario(1, "writes a step and returns its applied text and hash", async (f) => {
    const root = await seed(f);
    const next = step(1);
    const text = "blue gate, east path";
    const applied = { text, hash: await hash(text) };
    equal(await write(f, [member(root, next)]), {
      status: "written", members: [{ rawId: root.rawId, version: 1, applied }],
    }, "Write result");
    const row = await entry(f);
    equal(row, { address: rootAddress, rawId: root.rawId, rawDigest: await hash(original),
      version: 1, applied, steps: [{ ...next, groupId: uuid(300), version: 1 }] }, "Full address entry");
    equal([...await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))],
      [[root.rawId, { ...applied, version: 1 }]], "Applied projection");
    equal(await read(f, (tx) => f.store.forAddresses(tx, scope, [missing, rootAddress, rootAddress])),
      [null, row, row], "Address order and duplicates");
  }),
  scenario(2, "rebuilds disjoint steps written in reverse span order", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1, { start: 10, end: 14, after: "west" }))]);
    await write(f, [member(root, step(2), 1)]);
    const row = await entry(f);
    equal(row.applied?.text, "blue gate, west path", "Both spans use original coordinates");
    equal(row.version, 2, "Two history rows");
    equal((await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))).get(root.rawId)?.version,
      2, "Applied projection version after two writes");
  }),
  scenario(3, "rejects overlapping and no-change steps without storing them", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    const before = await entry(f);
    for (const next of [step(2, { start: 2, end: 5 }), step(2, { start: 4, end: 8, after: "gate" })]) {
      await rejects(() => write(f, [member(root, next, 1)]), "invalid_input");
    }
    equal(await entry(f), before, "Invalid steps leave the history and projection intact");
  }),
  scenario(4, "amends an active step and counts amended history", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    await write(f, [member(root, step(2, { start: 10, end: 14, after: "west" }), 1)]);
    await rejects(() => write(f, [member(root, step(3, { start: 1, amends: uuid(1) }), 2)]), "invalid_input");
    await rejects(() => write(f, [member(root, step(3, { end: 4, amends: uuid(1) }), 2)]), "invalid_input");
    const next = step(3, { after: "green", amends: uuid(1) });
    await write(f, [member(root, next, 2)]);
    const row = await entry(f);
    equal(row.steps.map(({ state }) => state), ["amended", "active", "active"], "Amended step and active steps");
    equal(row.steps[2], { ...next, groupId: uuid(300), version: 3 }, "Amendment fields");
    equal([row.applied?.text, row.version], ["green gate, west path", 3], "Projection and history version");
    equal((await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))).get(root.rawId)?.version,
      3, "Applied projection version after three writes");
    await rejects(() => write(f, [member(root, step(4, { amends: uuid(1) }), 3)]), "invalid_input");
  }),
  scenario(5, "retains other active spans through withdrawal and removes the last projection", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    await write(f, [member(root, step(2, { start: 10, end: 14, after: "west" }), 1)]);
    const next = step(3, { after: "red", state: "withdrawn", amends: uuid(1) });
    await rejects(() => write(f, [member(root, { ...next, state: "active" }, 2)]), "invalid_input");
    const text = "red gate, west path";
    const applied = { text, hash: await hash(text) };
    equal(await write(f, [member(root, next, 2)]), {
      status: "written", members: [{ rawId: root.rawId, version: 3, applied }],
    }, "Withdrawal retains the other active span");
    equal((await entry(f)).applied, applied, "Address read retains the other active span");
    equal((await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))).get(root.rawId),
      { ...applied, version: 3 }, "Applied read retains the other active span");

    const last = step(4, { start: 10, end: 14, after: "east", state: "withdrawn", amends: uuid(2) });
    equal(await write(f, [member(root, last, 3)]), {
      status: "written", members: [{ rawId: root.rawId, version: 4, applied: null }],
    }, "Last withdrawal removes the projection");
    const row = await entry(f);
    equal([row.version, row.applied, row.steps.map(({ state }) => state)],
      [4, null, ["amended", "amended", "withdrawn", "withdrawn"]], "Withdrawal history");
    equal((await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))).size, 0, "Projection is gone");
    equal(await write(f, [member(root, step(5), 0)]), { status: "stale", index: 0 }, "Version cannot return to zero");
  }),
  scenario(6, "reports the first stale member without writing any member", async (f) => {
    const root = await seed(f);
    const copy = await seed(f, scope, copyAddress);
    for (const stale of [
      { ...member(root, step(1)), expectedVersion: 1 },
      { ...member(root, step(1)), rawDigest: "0".repeat(64) },
      { ...member(root, step(1)), rawId: copy.rawId },
      { ...member(root, step(1)), address: missing },
    ]) {
      equal(await write(f, [stale]), { status: "stale", index: 0 }, "Single stale member");
    }
    equal(await write(f, [member(root, step(1)), member(copy, step(2), 1)]),
      { status: "stale", index: 1 }, "Second member is stale");
    await rejects(() => write(f, [member(root, step(1)), member(copy, step(2, { end: 999 }))]), "invalid_input");
    equal([(await entry(f)).version, (await entry(f, copyAddress)).version], [0, 0], "Both histories are empty");

    await write(f, [member(root, step(1))]);
    const before = [await entry(f), await entry(f, copyAddress)];
    const disjoint = step(2, { start: 10, end: 14, after: "west" });
    await f.subcase("rejects a reused correction id without writing the group", async () => {
      await rejects(() => write(f, [member(root, disjoint, 1), member(copy, step(1))]), "invalid_input");
      equal([await entry(f), await entry(f, copyAddress)], before, "Reusing an id leaves both messages unchanged");
    });
    await f.subcase("rejects the same Raw twice without writing the group", async () => {
      await rejects(() => write(f, [member(copy, step(3)), member(copy, disjoint)]), "invalid_input");
      equal([await entry(f), await entry(f, copyAddress)], before, "Repeating a message leaves both messages unchanged");
    });
  }),
  scenario(7, "enforces replacement, UTF-16 and active-step bounds", async (f) => {
    const root = await seed(f, scope, rootAddress, "a".repeat(201) + "😀");
    for (const overrides of [{ after: "" }, { after: "x".repeat(1001) }, { end: 204 }, { start: 202, end: 203 }]) {
      await rejects(() => write(f, [member(root, step(1, overrides))]), "invalid_input");
    }
    equal((await entry(f)).version, 0, "Invalid spans leave no history");
    await f.uow.run(scope.owner, {}, async (tx) => {
      for (let i = 0; i < 200; i++) {
        const next = step(i + 1, { start: i, end: i + 1, after: "b" });
        const result = await f.store.write(tx, scope, { groupId: uuid(300), members: [member(root, next, i)] });
        check(result.status === "written", "An active step within the limit is written");
      }
    });
    const before = await entry(f);
    await rejects(() => write(f, [member(root, step(201, { start: 200, end: 201 }), 200)]), "invalid_input");
    equal(await entry(f), before, "The 201st active step leaves existing rows unchanged");
    const amended = await write(f, [member(root, step(201, { end: 1, after: "c", amends: uuid(1) }), 200)]);
    check(amended.status === "written", "Amending one of 200 active spans succeeds");
    const row = await entry(f);
    equal([row.version, row.steps.filter(({ state }) => state === "active").length, row.applied?.text],
      [201, 200, "c" + "b".repeat(199) + "a😀"], "Amendment adds history and keeps 200 active spans");
  }),
  scenario(8, "isolates rows, receipts and writes by owner", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    await record(f, uuid(1));
    await read(f, async (tx) => {
      equal(await f.store.component(tx, other, rootAddress), null, "Component is owner scoped");
      equal(await f.store.forAddresses(tx, other, [rootAddress]), [null], "Address read is owner scoped");
      equal((await f.store.applied(tx, other, [root.rawId])).size, 0, "Applied is owner scoped");
      equal(await f.store.countBySessions(tx, other, [rootAddress]), [0], "Count is owner scoped");
      equal(await f.store.exportPage(tx, other, null, 2), { items: [], cursor: null }, "Export is owner scoped");
      equal(await f.store.bySaveId(tx, other, saveId), null, "Receipt is owner scoped");
    }, other);
    equal(await write(f, [member(root, step(2))], 300, other), { status: "stale", index: 0 }, "Other owner's write is stale");
    equal(await f.uow.run(other.owner, {}, (tx) => f.store.deleteFor(tx, other, [root.rawId])),
      { corrections: 0, applied: 0 }, "Deletion is owner scoped");
    equal((await entry(f)).version, 1, "Owner retains history");
  }),
  scenario(9, "writes a shared group and deletes only the selected Raw member", async (f) => {
    const root = await seed(f);
    const copy = await seed(f, scope, copyAddress);
    const component = await read(f, (tx) => f.store.component(tx, scope, rootAddress));
    check(component !== null, "Component exists");
    equal(component.members.map(({ rawId }) => rawId), [root.rawId, copy.rawId], "Component member ids");
    await write(f, component.members.map((value, index) => member(value, step(index + 1))));
    const rootEntry = await entry(f);
    equal([rootEntry.steps[0].groupId, (await entry(f, copyAddress)).steps[0].groupId],
      [uuid(300), uuid(300)], "Both writes share the group");
    await record(f, uuid(2));
    equal(await read(f, (tx) => f.store.bySaveId(tx, scope, saveId)), receipt, "Copy receipt exists before deletion");
    equal(await f.uow.run(scope.owner, {}, (tx) => f.store.deleteFor(tx, scope, [copy.rawId])),
      { corrections: 1, applied: 1 }, "One message's rows were deleted");
    equal(await entry(f), rootEntry, "Root retains its history and applied text");
    equal((await entry(f, copyAddress)).version, 0, "Copy retains Raw and has no correction history");
    await f.subcase("deletes the copy receipt", async () => {
      equal(await read(f, (tx) => f.store.bySaveId(tx, scope, saveId)), null, "Deleted copy has no receipt");
    });
    await f.subcase("omits the deleted copy from export", async () => {
      const page = await read(f, (tx) => f.store.exportPage(tx, scope, null, 2));
      equal([page.items.map(({ correctionId }) => correctionId), page.cursor], [[uuid(1)], null], "Export retains only the root");
    });
    await f.subcase("omits the deleted copy from session counts", async () => {
      equal(await read(f, (tx) => f.store.countBySessions(tx, scope, [copyAddress, rootAddress])), [0, 1],
        "Only the root session has an active correction");
    });
  }),
  scenario(10, "requires keyed lineage and matching original text for membership", async (f) => {
    const first = { ...rootAddress, sessionId: "session-a" };
    const edited = { ...rootAddress, sessionId: "session-edited" };
    const bare = { ...rootAddress, sessionId: "session-bare" };
    const unmatched = { ...rootAddress, sessionId: "session-unmatched" };
    await seed(f);
    await f.seed(scope, copyAddress, original, original);
    await f.seed(scope, first, original, original);
    await f.seed(scope, edited, "edited turn", original);
    await f.seed(scope, bare, original, "");
    await f.seed(scope, unmatched, original, "edited turn");
    await f.seed(scope, { ...copyAddress, client: "client-b" }, original, original);
    await f.seed(other, { ...copyAddress, sessionId: "other" }, original, original);
    const component = await read(f, (tx) => f.store.component(tx, scope, rootAddress));
    check(component !== null, "Component exists");
    equal(component.root.address, rootAddress, "Root is the requested address");
    equal(component.members.map(({ address }) => address), [rootAddress, first, copyAddress],
      "Root first, then copies proven by both lineage and original digest");
    equal(await read(f, (tx) => f.store.component(tx, scope, missing)), null, "Missing Raw");
    const withoutKey = f.withoutLineageKey;
    await f.subcase("K-RAWCOR-10 no lineage key", withoutKey ? async () => {
      const result = await read(f, (tx) => withoutKey.component(tx, scope, rootAddress));
      equal(result?.members.map(({ address }) => address), [rootAddress], "Only root is a member");
    } : null, "Memory Raw always creates an internal lineage key");
    await f.subcase("returns only the root with null proofs for empty content", async () => {
      const empty = { ...rootAddress, messageId: "empty" };
      await f.seed(scope, empty, "");
      await f.seed(scope, { ...copyAddress, messageId: empty.messageId }, "");
      const result = await read(f, (tx) => f.store.component(tx, scope, empty));
      check(result !== null, "Empty Raw exists");
      equal([result.root.address, result.root.messageMac, result.root.contentMac], [empty, null, null],
        "Empty Raw has null proofs");
      equal(result.members, [result.root], "Empty copies do not join the component");
    });
  }),
  scenario(11, "stores a bounded receipt with an owner-unique save id", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    await write(f, [member(root, step(2, { start: 10, end: 14, after: "west" }), 1)]);
    await record(f, uuid(1));
    equal(await read(f, (tx) => f.store.bySaveId(tx, scope, saveId)), receipt, "Receipt replay");
    await rejects(() => record(f, uuid(2)), "revision_conflict");
    await rejects(() => record(f, uuid(1)), "revision_conflict");
    await rejects(() => record(f, uuid(1), "other-save"), "invalid_input");
    await rejects(() => record(f, uuid(99), "other-save"), "invalid_input");
    await rejects(() => record(f, uuid(2), "other-save", { text: "é".repeat(32 * 1024) }), "invalid_input");
    equal(await read(f, (tx) => f.store.bySaveId(tx, scope, "other-save")), null, "Invalid receipt was not recorded");
  }),
  scenario(12, "pages history by version and counts only active rows", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(3, { createdAtMs: 2 }))]);
    await write(f, [member(root, step(2, { createdAtMs: 1, after: "green", amends: uuid(3) }), 1)]);
    await write(f, [member(root, step(1, { createdAtMs: 1, after: "red", amends: uuid(2), state: "withdrawn" }), 2)]);
    const page = await read(f, (tx) => f.store.exportPage(tx, scope, null, 2));
    check(page.cursor !== null, "First page supplies a continuation");
    equal(page.items, [
      { ...step(3, { createdAtMs: 2, state: "amended" }),
        rawId: root.rawId, address: rootAddress, groupId: uuid(300), version: 1 },
      { ...step(2, { createdAtMs: 1, after: "green", amends: uuid(3), state: "amended" }),
        rawId: root.rawId, address: rootAddress, groupId: uuid(300), version: 2 },
    ], "First page contains the earliest two versions in write order");
    const last = await read(f, (tx) => f.store.exportPage(tx, scope, page.cursor, 2));
    equal([last.items, last.cursor], [[{ ...step(1, { createdAtMs: 1, after: "red", amends: uuid(2), state: "withdrawn" }),
      rawId: root.rawId, address: rootAddress, groupId: uuid(300), version: 3 }], null], "Final page");
    const counts = () => read(f, (tx) => f.store.countBySessions(tx, scope, [copyAddress, rootAddress, rootAddress]));
    equal(await counts(), [0, 0, 0], "Amended and withdrawn rows are excluded");
    await write(f, [member(root, step(4), 3)]);
    equal(await counts(), [0, 1, 1], "Active rows count in input order");
  }),
  scenario(13, "rolls back history and applied text when the unit of work throws", async (f) => {
    const root = await seed(f);
    await rejects(() => f.uow.run(scope.owner, {}, async (tx) => {
      const result = await f.store.write(tx, scope, { groupId: uuid(300), members: [member(root, step(1))] });
      check(result.status === "written", "Write succeeded before rollback");
      throw new CoreError("internal_error");
    }), "internal_error");
    equal([(await entry(f)).version, (await read(f, (tx) => f.store.applied(tx, scope, [root.rawId]))).size],
      [0, 0], "History and applied text rolled back together");
  }),
  scenario(14, "honors the adapter's namespace boundary", async (f) => {
    const root = await seed(f);
    await write(f, [member(root, step(1))]);
    await record(f, uuid(1));
    const target = { ...scope, namespace: "project" };
    if (f.namespaceSupported) {
      equal(await read(f, (tx) => f.store.forAddresses(tx, target, [rootAddress]), target), [null], "Personal Raw is separate");
      const named = await seed(f, target);
      await write(f, [member(named, step(2, { after: "green" }))], 300, target);
      equal((await entry(f, rootAddress, target)).applied?.text, "green gate, east path", "Named namespace uses its own Raw");
      for (const [selection, expected] of /** @type {const} */ ([
        [scope, [uuid(1)]],
        [target, [uuid(2)]],
        [{ ...scope, namespace: "unrelated" }, []],
      ])) {
        const page = await read(f, (tx) => f.store.exportPage(tx, selection, null, 1), selection);
        equal([page.items.map(({ correctionId }) => correctionId), page.cursor], [expected, null],
          "Export includes only rows from the requested namespace");
      }
    } else {
      await read(f, async (tx) => {
        equal(await f.store.component(tx, target, rootAddress), null, "No component in a named namespace");
        equal(await f.store.forAddresses(tx, target, [rootAddress]), [null], "No Raw in a named namespace");
        equal((await f.store.applied(tx, target, [root.rawId])).size, 0, "No applied text in a named namespace");
        equal(await f.store.countBySessions(tx, target, [rootAddress]), [0], "No counts in a named namespace");
        equal(await f.store.exportPage(tx, target, null, 2), { items: [], cursor: null }, "No export in a named namespace");
        equal(await f.store.bySaveId(tx, target, saveId), null, "No receipt in a named namespace");
      }, target);
      await rejects(() => write(f, [member(root, step(2), 1)], 300, target), "invalid_input");
      await rejects(() => f.uow.run(scope.owner, {}, (tx) =>
        f.store.recordReceipt(tx, target, { correctionId: uuid(1), saveId, receipt })), "invalid_input");
      equal(await f.uow.run(scope.owner, {}, (tx) => f.store.deleteFor(tx, target, [root.rawId])),
        { corrections: 0, applied: 0 }, "Named namespace deletes no personal rows");
    }
    equal((await entry(f)).applied?.text, "blue gate, east path", "Personal correction remains intact");
  }),
  scenario(15, "rejects empty and oversized port batches and export pages", async (f) => {
    for (const [size, label] of /** @type {const} */ ([[0, "empty"], [201, "oversized"]])) {
      const addresses = Array.from({ length: size }, () => rootAddress);
      const ids = Array.from({ length: size }, () => "raw");
      await f.subcase(`forAddresses rejects an ${label} batch`, () =>
        rejects(() => read(f, (tx) => f.store.forAddresses(tx, scope, addresses)), "invalid_input"));
      await f.subcase(`applied rejects an ${label} batch`, () =>
        rejects(() => read(f, (tx) => f.store.applied(tx, scope, ids)), "invalid_input"));
      await f.subcase(`countBySessions rejects an ${label} batch`, () =>
        rejects(() => read(f, (tx) => f.store.countBySessions(tx, scope, addresses)), "invalid_input"));
    }
    for (const [size, label] of /** @type {const} */ ([[0, "empty"], [501, "oversized"]])) {
      const ids = Array.from({ length: size }, () => "raw");
      await f.subcase(`deleteFor rejects an ${label} batch`, () =>
        rejects(() => f.uow.run(scope.owner, {}, (tx) => f.store.deleteFor(tx, scope, ids)), "invalid_input"));
      await f.subcase(`exportPage rejects an ${label} limit`, () =>
        rejects(() => read(f, (tx) => f.store.exportPage(tx, scope, null, size)), "invalid_input"));
    }
  }),
];

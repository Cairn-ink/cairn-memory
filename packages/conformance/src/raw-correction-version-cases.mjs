import * as applied from "../../core/src/raw-corrections/applied.mjs";
import { check, equal } from "./support.mjs";

/** @import { RawCorrectionStep, Tx } from "@cairn-ink/core/ports" */
/** @typedef {Pick<import("./raw-correction-store-cases.mjs").RawCorrectionFixture, "seed" | "store" | "uow">} Fixture */
/** @typedef {{ title: string, run(f: Fixture): Promise<void> }} VersionCase */

const scope = { owner: "owner-a", namespace: null };
const address = { client: "client", sessionId: "session", messageId: "message" };
const original = "The marker is red. The tray is round.";
const markerText = "The marker is blue. The tray is round.";
const trayText = "The marker is red. The tray is square.";
const finalText = "The marker is blue. The tray is square.";

/** @param {number} n */
const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const groupId = uuid(20);

/** @param {number} n @param {string} before @param {string} after
 * @param {string | null} [amends] @returns {RawCorrectionStep} */
function step(n, before, after, amends = null) {
  const start = original.indexOf(before);
  return {
    correctionId: uuid(n), start, end: start + before.length, after,
    createdAtMs: 1, amends, state: before === after ? "withdrawn" : "active",
  };
}

const marker = step(2, "red", "blue");
const tray = step(1, "round", "square");

/** @param {Fixture} f @param {typeof address} [target] */
async function seed(f, target = address) {
  await f.seed(scope, target, original);
  const component = await f.uow.run(scope.owner, { readOnly: true }, (tx) => f.store.component(tx, scope, target));
  check(component, "Seeded Raw has a correction component");
  return component.root;
}

/** @param {Fixture} f @param {Awaited<ReturnType<typeof seed>>} root */
function writer(f, root) {
  /** @param {Tx} tx @param {RawCorrectionStep} next @param {number} expectedVersion */
  return (tx, next, expectedVersion) => f.store.write(tx, scope, {
    groupId, members: [{ ...root, expectedVersion, step: next }],
  });
}

/** @param {Fixture} f @param {typeof address} [target] */
async function history(f, target = address) {
  const [row] = await f.uow.run(scope.owner, { readOnly: true }, (tx) => f.store.forAddresses(tx, scope, [target]));
  check(row, "Seeded Raw has an address entry");
  return row;
}

/** @param {RawCorrectionStep} first @param {RawCorrectionStep} second @param {string} firstText */
function orderedWrites(first, second, firstText) {
  /** @param {Fixture} f */
  return async (f) => {
    const write = writer(f, await seed(f));
    for (const [expectedVersion, next] of [first, second].entries()) {
      const result = await f.uow.run(scope.owner, {}, (tx) => write(tx, next, expectedVersion));
      check(result.status === "written", "Correction was written");
    }
    const row = await history(f);
    equal(row.steps.map(({ correctionId }) => correctionId), [first.correctionId, second.correctionId],
      "History follows write order");
    equal(row.steps.map(({ version, createdAtMs }) => [version, createdAtMs]), [[1, 1], [2, 1]],
      "Write versions distinguish identical timestamps");
    equal(applied.appliedTextAtVersion(original, row.steps, 1), firstText, "Version one restores the first write");
    equal(applied.appliedTextAtVersion(original, row.steps, 2), finalText, "Version two restores both writes");
    equal(row.applied?.text, finalText, "Current projection matches replay");
  };
}

/** @type {readonly VersionCase[]} */
export const RAW_CORRECTION_VERSION_CASES = [
  { title: "replays marker then tray despite reverse UUID order", run: orderedWrites(marker, tray, markerText) },
  { title: "replays tray then marker with the same time and UUIDs", run: orderedWrites(tray, marker, trayText) },
  {
    title: "replays every stored projection across amendments and withdrawals",
    async run(f) {
      const write = writer(f, await seed(f));
      const replacements = [
        tray, marker, step(3, "red", "green", marker.correctionId), step(4, "red", "red", uuid(3)),
        step(5, "round", "oval", tray.correctionId), step(6, "round", "round", uuid(5)),
      ];
      const snapshots = [original];
      for (const [expectedVersion, next] of replacements.entries()) {
        const result = await f.uow.run(scope.owner, {}, (tx) => write(tx, next, expectedVersion));
        check(result.status === "written", "Correction was written");
        const row = await history(f);
        snapshots.push(row.applied?.text ?? original);
      }
      equal(snapshots, [original, trayText, finalText, "The marker is green. The tray is square.", trayText,
        "The marker is red. The tray is oval.", original], "Committed projections");
      const row = await history(f);
      const reversed = [...row.steps].reverse();
      equal(row.version, replacements.length, "Withdrawal preserves the current version");
      equal(row.applied, null, "Withdrawing the last span removes the projection");
      for (const [version, text] of snapshots.entries()) {
        equal(applied.appliedTextAtVersion(original, reversed, version), text, `Replay at version ${version}`);
      }
    },
  },
  {
    title: "accepts one concurrent write with the same expected version",
    async run(f) {
      const write = writer(f, await seed(f));
      const results = await Promise.all([marker, tray].map((next) =>
        f.uow.run(scope.owner, {}, (tx) => write(tx, next, 0))));
      const winner = results.findIndex(({ status }) => status === "written");
      check(winner !== -1, "One writer committed");
      equal(results[1 - winner], { status: "stale", index: 0 }, "Other writer is stale on its first run");
      const row = await history(f);
      equal(row.steps.map(({ correctionId, version }) => [correctionId, version]),
        [[[marker, tray][winner].correctionId, 1]], "Exactly one version was stored");
      equal(row.applied?.text, [markerText, trayText][winner], "Projection belongs to the winning writer");
    },
  },
  {
    title: "uses commit order when the second writer starts before the first commits",
    async run(f) {
      const write = writer(f, await seed(f));
      const { second } = await f.uow.run(scope.owner, {}, async (tx) => {
        const first = await write(tx, marker, 0);
        check(first.status === "written", "First correction was written");
        const second = f.uow.run(scope.owner, {}, (laterTx) => write(laterTx, tray, first.members[0].version));
        return { second };
      });
      const result = await second;
      check(result.status === "written", "Second correction was written using the first version");
      const row = await history(f);
      equal(row.steps.map(({ correctionId, version, createdAtMs }) => [correctionId, version, createdAtMs]),
        [[marker.correctionId, 1, 1], [tray.correctionId, 2, 1]], "Versions record commit order");
      equal(applied.appliedTextAtVersion(original, row.steps, 1), markerText, "First commit is replayed at version one");
      equal(row.applied?.text, finalText, "Both commits appear in the projection");
    },
  },
  {
    title: "paginates export by version across Raw messages",
    async run(f) {
      const first = writer(f, await seed(f));
      const second = writer(f, await seed(f, { ...address, messageId: "another" }));
      for (const [write, next, expected] of /** @type {const} */ ([
        [first, marker, 0], [first, tray, 1], [second, step(3, "red", "green"), 0],
      ])) {
        const result = await f.uow.run(scope.owner, {}, (tx) => write(tx, next, expected));
        check(result.status === "written", "Correction was written");
      }
      const exportPage = (/** @type {string | null} */ cursor) =>
        f.uow.run(scope.owner, { readOnly: true }, (tx) => f.store.exportPage(tx, scope, cursor, 1));
      const page1 = await exportPage(null);
      check(page1.cursor, "First page has a cursor");
      const page2 = await exportPage(page1.cursor);
      check(page2.cursor, "Second page has a cursor");
      const page3 = await exportPage(page2.cursor);
      equal([page1, page2, page3].map(({ items }) => items.map(({ version, correctionId }) => [version, correctionId])),
        [[[1, marker.correctionId]], [[1, uuid(3)]], [[2, tray.correctionId]]], "Pages follow version and then correction ID");
      equal(page3.cursor, null, "No further page");
    },
  },
];

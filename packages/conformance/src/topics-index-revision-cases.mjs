import { check, equal, isCoreErrorShape, rejects } from "./support.mjs";
import { topicRegroupFixture } from "./topics-regroup-cases.mjs";

/** @import { Scope, Tx } from "@cairn-ink/core/ports" */

/** @typedef {Parameters<typeof topicRegroupFixture>[0] & {
 *   otherOwner: string;
 *   forget(memoryId: string): Promise<unknown>;
 * }} Fixture */
/** @typedef {{ title: string, run(fixture: Fixture): Promise<void> }} IndexRevisionCase */

const page = { cursor: null, limit: 1 };

/** @param {Fixture} fixture */
function revisionReads({ uow, scope, placement }) {
  const { indexRevision } = placement;
  check(indexRevision, "The adapter must implement indexRevision");
  /** @param {Tx} tx @param {Scope} [target] */
  const alone = (tx, target = scope) => indexRevision.call(placement, tx, target);
  /** @param {Tx} tx @param {Scope} [target] */
  const fromCatalog = async (tx, target = scope) => (await placement.catalog(tx, target, page)).indexRevision;

  /** @param {Tx} tx */
  async function both(tx) {
    const revision = await alone(tx);
    equal(await fromCatalog(tx), revision, "catalog returns the same revision in this run");
    equal(await alone(tx), revision, "The revision is the same after catalog has read the topics");
    return revision;
  }

  return {
    alone, both, fromCatalog,
    async read() {
      const revision = await uow.run(scope.owner, { readOnly: true }, both);
      equal(await uow.run(scope.owner, {}, both), revision, "A writing run starts at the same revision");
      return revision;
    },
  };
}

/** @param {() => Promise<unknown>} read */
async function outcome(read) {
  try {
    return { value: await read() };
  } catch (error) {
    check(isCoreErrorShape(error), "A refused scope must fail with a core error");
    return { code: error.code };
  }
}

/** @type {readonly IndexRevisionCase[]} */
export const TOPIC_INDEX_REVISION_CASES = [
  {
    title: "the revision alone follows catalog through every kind of index change",
    async run(fixture) {
      const { uow, scope, placement } = fixture;
      const store = topicRegroupFixture(fixture);
      const reads = revisionReads(fixture);
      let revision = await reads.read();
      equal(revision, 0, "An owner without writes is at revision 0");

      /** @param {string} change @param {() => Promise<unknown>} apply */
      async function advances(change, apply) {
        await apply();
        const next = await reads.read();
        check(next > revision, `${change} must advance the revision`);
        revision = next;
      }

      const unfiled = await store.save("A memory without a topic");
      await advances("Saving a memory", () => store.save("Another memory without a topic"));
      const guides = await store.topic("Guides");
      await advances("Opening a topic", () => store.topic("Recipes"));
      await advances("Filing a card", () => store.cardTopic());
      const observed = await store.snapshot();
      await advances("Regrouping", () => store.apply(observed, { mode: "full", islands: [
        { keepId: null, title: "Home", topicIds: observed.topics.map(({ id }) => id), nameFrom: [guides.id] },
      ] }));
      await advances("Forgetting a title source", () => fixture.forget(guides.memoryId));
      await advances("Erasing a memory", () => store.erase(unfiled.memoryId));

      const later = await store.save("A memory that fails placement");
      revision = await reads.read();
      await uow.run(scope.owner, {}, tx => placement.markFailed(tx, scope, [later.memoryId], "model_timeout"));
      equal(await reads.read(), revision, "A failure receipt alone leaves the revision unchanged");
    },
  },
  {
    title: "a run that changes the index keeps reading its starting revision",
    async run(fixture) {
      const { uow, scope, placement } = fixture;
      const guard = await topicRegroupFixture(fixture).save("Source of a new topic");
      const reads = revisionReads(fixture);
      const start = await reads.read();
      await uow.run(scope.owner, {}, async tx => {
        const { createdTopics } = await placement.applyPlacement(tx, scope, {
          indexRevision: await reads.alone(tx), memoryRevisions: [guard],
        }, { items: [{ memoryId: guard.memoryId, parentIds: [], newL1: { title: "Opened in this run", parentL2Ids: [] } }] });
        equal(createdTopics.length, 1, "The revision alone is a valid placement guard");
        equal(await reads.both(tx), start, "Both reads still give the revision the run started with");
      });
      equal(await reads.read(), start + 1, "The next run sees one advance");
    },
  },
  {
    title: "a revision read before another change no longer guards a placement",
    async run(fixture) {
      const { uow, scope, placement } = fixture;
      const store = topicRegroupFixture(fixture);
      const guard = await store.save("Source of a late placement");
      const reads = revisionReads(fixture);
      const indexRevision = await reads.read();
      await store.save("A change in between");
      await rejects(() => uow.run(scope.owner, {}, tx => placement.applyPlacement(tx, scope,
        { indexRevision, memoryRevisions: [guard] }, { items: [{ memoryId: guard.memoryId, parentIds: [] }] })), "topic_index_moved");
    },
  },
  {
    title: "each owner has its own revision",
    async run(fixture) {
      const other = { ...fixture, scope: { owner: fixture.otherOwner, namespace: null } };
      const [mine, theirs] = [revisionReads(fixture), revisionReads(other)];
      await topicRegroupFixture(fixture).save("A memory of the first owner");
      const before = await mine.read();
      check(before > 0 && await theirs.read() === 0, "Another owner's changes are not counted");
      await topicRegroupFixture(other).topic("A topic of the second owner");
      check(await theirs.read() > 0, "The second owner's changes are counted");
      equal(await mine.read(), before, "They leave the first owner's revision unchanged");
    },
  },
  {
    title: "it refuses the scopes and runs that catalog refuses, with the same error",
    async run(fixture) {
      const { uow, scope, otherOwner } = fixture;
      await topicRegroupFixture(fixture).save("A stored memory");
      const { alone, fromCatalog } = revisionReads(fixture);
      const { owner } = scope;
      const codes = [];
      for (const target of /** @type {Scope[]} */ (/** @type {unknown} */ ([
        { owner: otherOwner, namespace: null }, { owner }, { owner, namespace: 7 }, { owner, namespace: "" },
        { owner, namespace: "another-namespace" }, null,
      ]))) {
        const [own, catalog] = [alone, fromCatalog].map(read =>
          outcome(() => uow.run(owner, { readOnly: true }, tx => read(tx, target))));
        equal(await own, await catalog, `Scope ${JSON.stringify(target)} must give the same result`);
        codes.push((await own).code);
      }
      equal([codes[0], codes[5]], ["internal_error", "internal_error"], "Another owner and a missing scope are refused");
      check(codes[1] && codes[2], "A missing or malformed namespace is refused");

      /** @type {Tx | undefined} */
      let ended;
      await uow.run(owner, { readOnly: true }, async tx => { ended = tx; });
      for (const read of [alone, fromCatalog]) {
        equal(await outcome(() => read(/** @type {Tx} */ (ended))), { code: "internal_error" }, "An ended run is refused");
      }
    },
  },
];

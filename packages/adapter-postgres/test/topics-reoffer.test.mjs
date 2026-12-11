import { test } from "node:test";
import * as core from "../../core/src/index.mjs";
import {
  createPostgresDocumentCardStore, createPostgresMemoryStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { documentCardVisible } from "../../core/src/routing/index.mjs";
import { migrationDbTest } from "./migration-database.mjs";
import { topicReofferDatabase } from "./topic-reoffer-database.mjs";
import { checkTopicReoffers } from "../../conformance/test/topic-reoffer-cases.mjs";

test("Postgres adapter topic re-offer conformance", migrationDbTest, async t => {
  const openDatabase = await topicReofferDatabase(t);
  await checkTopicReoffers(t, core, async (caseContext, scope, options) => {
    const source = await openDatabase(caseContext, scope.owner);
    const documentCards = createPostgresDocumentCardStore();
    return {
      uow: createPostgresUnitOfWork(source),
      memories: createPostgresMemoryStore(),
      documentCards,
      fence: {
        async assertVisible(tx, _selection, refs) {
          const inputs = await documentCards.visibilityInputs(tx, scope, refs, { requireRaw: false });
          const visible = [];
          for (const [i, input] of inputs.entries()) {
            if (input && (await documentCardVisible(input)).visible) visible.push(refs[i]);
          }
          return visible;
        },
      },
      placement: createPostgresTopicStore({ ...options, documentCards }),
    };
  });
});

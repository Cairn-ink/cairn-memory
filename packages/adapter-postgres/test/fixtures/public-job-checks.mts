import {
  checkRows, createForgottenTextCheck, createKeptFacts, createPostgresTopicStore, createRawVisibility, selectMemory, type Connection,
} from "@cairn-ink/adapter-postgres";

declare const query: Connection["query"];
const owner = "owner";
const keptFacts = createKeptFacts();
createPostgresTopicStore({ keptFacts });
createRawVisibility({ lineageSecret: "fixture-secret", keptFacts });
const entry = await selectMemory(query, owner, null, "id");
if (entry) {
  const [{ id, hidden }] = await checkRows(query, owner, [entry], { keptFacts });
  id.toUpperCase();
  // @ts-expect-error The answer is a boolean.
  hidden.toUpperCase();
  await checkRows(query, owner, [entry]);
  // @ts-expect-error Only createKeptFacts makes these.
  await checkRows(query, owner, [entry], { keptFacts: {} });
}
const says = await createForgottenTextCheck(query, owner, () => []);
// @ts-expect-error The answer is a boolean.
(await says("text")).toUpperCase();

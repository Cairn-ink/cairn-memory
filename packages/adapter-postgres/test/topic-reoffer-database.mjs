import { migrationDatabase } from "./migration-database.mjs";

export async function topicReofferDatabase(t) {
  const { pool, source } = await migrationDatabase(t);
  return async (caseContext, owner) => {
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    // The conformance cases run serially with the same owner ID. Cascading foreign keys
    // remove the case's memories, topics, and placement state; the user-delete trigger
    // removes its personal document cards.
    caseContext.after(async () => {
      await pool.query("DELETE FROM users WHERE id = $1", [owner]);
    });
    return source;
  };
}

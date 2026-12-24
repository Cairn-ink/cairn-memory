import { CoreError } from "../../core/src/index.mjs";
import { sentencesOf } from "../../core/src/privacy/legacy-passages.mjs";
import { redactCore, redactV1 } from "../../core/src/privacy/redact.mjs";
import { cleanContent } from "../../core/src/privacy/text.mjs";
import { advanceIndex } from "./memory-rows.mjs";
import { readVisibilityFacts } from "./memory-visibility.mjs";
import { selectPostgresCorrectionHistory } from "./raw-corrections.mjs";
import { forgottenSourceFilter, rawTextVersions, RAW_SOURCE_COLUMNS } from "./raw-purge.mjs";
import { createPostgresUnitOfWork, runOperation } from "./uow.mjs";

/** @import { Connection, ConnectionSource } from "./driver.mjs" */
/** @import { MessageAddress } from "./raw-purge.mjs" */
/** @typedef {Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys"> & {dryRun?: boolean}} ReviewOptions */

const PAGE = 100;
// Three spellings of a text with this many sentences have 1,998 runs, which is below the limit of 2,048 signatures.
const ALWAYS_COMPARED = 36;

// Only what a forget itself recorded, while it went over the originals. Its fact is stored at the start of that transaction.
// An address that a refused import or a late copy recorded has another reason, which its text does not show.
const RECORDED = `SELECT r.id, d.client, d.session_id AS "sessionId", d.message_id AS "messageId",
    EXISTS (SELECT 1 FROM core_suppression_facts f WHERE f.user_id = d.user_id AND f.kind = 'text' AND f.origin = 'forget'
      AND f.created_at BETWEEN d.created_at AND d.created_at + interval '10 seconds') AS "byForget"
  FROM core_forgotten_sources d
  LEFT JOIN raw_messages r ON r.user_id = d.user_id AND r.content <> ''
    AND (r.client, r.session_id, r.message_id) = (d.client, d.session_id, d.message_id)
  WHERE d.user_id = $1 AND d.core_namespace IS NULL
    AND ($2::text IS NULL OR (d.client, d.session_id, d.message_id) > ($2, $3::text, $4::text))
  ORDER BY d.client, d.session_id, d.message_id LIMIT ${PAGE}`;

/** Whether a text can have been hidden only because it has a marker and too many runs of sentences. @param {string} content */
function wasTooLong(content) {
  const clean = cleanContent(content), normalized = clean.normalize("NFKC");
  return [redactCore(normalized), redactV1(clean), redactV1(normalized)].some(spelling =>
    /\[redacted\]/iu.test(spelling) && (sentencesOf(spelling)?.length ?? Infinity) > ALWAYS_COMPARED);
}

/** @param {Connection["query"]} query @param {string} owner @param {ReviewOptions} options */
async function reviewOwner(query, owner, { dryRun, fingerprintKeys }) {
  const counts = { recorded: 0, otherReason: 0, withoutText: 0, saysIt: 0, uncertain: 0, notTooLong: 0, restorable: 0 };
  const scope = { owner, namespace: null };
  const facts = await readVisibilityFacts(query, owner, { textOnly: true });
  // Saved documents are judged like conversations here, as they were when the mark was made.
  const denies = forgottenSourceFilter(scope, facts, { throwOnKeyFailure: true, fingerprintKeys });
  /** @type {MessageAddress[]} */
  const restorable = [];
  /** @type {(MessageAddress & {id: string | null, byForget: boolean}) | undefined} */
  let after;
  for (;;) {
    const { rows } = await query(RECORDED, [owner, after?.client ?? null, after?.sessionId ?? null, after?.messageId ?? null]);
    if (!rows.length) break;
    counts.recorded += rows.length;
    for (const { id, byForget, client, sessionId, messageId } of rows) {
      if (!byForget || !denies) { counts.otherReason++; continue; }
      if (id === null) { counts.withoutText++; continue; }
      const { rows: [original] } = await query(selectPostgresCorrectionHistory(`SELECT r.user_id, r.id, r.content, ${RAW_SOURCE_COLUMNS}
        FROM raw_messages r WHERE r.user_id = $1 AND r.id = $2`), [owner, id]);
      let says = false, uncertain = false, tooLong = false;
      for (const version of rawTextVersions(original)) {
        says ||= await denies(version, true);
        uncertain ||= await denies(version);
        tooLong ||= wasTooLong(version.content);
      }
      if (says) counts.saysIt++;
      else if (uncertain) counts.uncertain++;
      else if (!tooLong) counts.notTooLong++;
      else restorable.push({ client, sessionId, messageId });
    }
    after = rows.at(-1);
  }
  counts.restorable = restorable.length;
  if (!dryRun && restorable.length) {
    await query(`DELETE FROM core_forgotten_sources d
      USING jsonb_to_recordset($2::jsonb) AS p(client text, "sessionId" text, "messageId" text)
      WHERE d.user_id = $1 AND d.core_namespace IS NULL AND (d.client, d.session_id, d.message_id) = (p.client, p."sessionId", p."messageId")`,
    [owner, JSON.stringify(restorable)]);
  }
  return counts;
}

/** A forget once hid every long text with a redaction marker, whether or not it said what was forgotten. This compares the
 * originals of those marks again, with every text that the owner has forgotten since, and takes back the marks of originals
 * that say none of it. It only counts unless `dryRun` is false. Each owner is committed independently.
 * @param {ConnectionSource} source @param {ReviewOptions} [options] */
export async function reviewPostgresForgottenSources(source, { dryRun = true, fingerprintKeys } = {}) {
  if (typeof dryRun !== "boolean" || typeof fingerprintKeys !== "function") throw new CoreError("invalid_input");
  const uow = createPostgresUnitOfWork(source);
  const total = { owners: 0, recorded: 0, otherReason: 0, withoutText: 0, saysIt: 0, uncertain: 0, notTooLong: 0, restorable: 0 };
  const connection = await source.connect();
  /** @type {string[]} */
  let owners;
  try {
    const { rows } = await connection.query("SELECT DISTINCT user_id AS id FROM core_forgotten_sources WHERE core_namespace IS NULL ORDER BY 1");
    owners = rows.map(({ id }) => id);
  } finally {
    await connection.release();
  }
  for (const owner of owners) {
    const counts = await uow.run(owner, { readOnly: dryRun }, tx => runOperation(tx, async (query, run) => {
      const counts = await reviewOwner(query, owner, { dryRun, fingerprintKeys });
      if (!dryRun && counts.restorable) await advanceIndex(query, owner, run);
      return counts;
    }));
    total.owners++;
    for (const name of /** @type {(keyof typeof counts)[]} */ (Object.keys(counts))) total[name] += counts[name];
  }
  return total;
}

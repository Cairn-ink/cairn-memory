import { aliasClue, aliasPolicy, isServingWriter, observeVersion } from "./alias-removal.mjs";
import { receiptPolicyRows } from "./port-scope.mjs";
import { createHmac } from "node:crypto";
import { compareUtf8, CoreError, factBlocksIncoming, factBody, factHidesRow, hasLegacyPassageDigest, missingMaskComparisonEvidence, validateSuppressionFact } from "../../core/src/index.mjs";
import { scrubMigratedReceiptCards } from "./document-cards.mjs";
import { attestedReceiptScrubber, decodeJson, readEntry, readReceipts, readSuppressionEpoch } from "./memory-rows.mjs";
import { legacyRawHash, opaqueSessionHash } from "./migrate/raw-privacy.mjs";
import { rawFactPolicy } from "./raw-facts.mjs";
import { allowsRawSession } from "./raw-lineage.mjs";
import { denyForgottenTextSources } from "./raw-purge.mjs";
import { readRawRow } from "./raw-rows.mjs";
import { FORGOTTEN_RECEIPT_PREFIX, forgottenMemoryAliasDenial, forgottenMemoryMarker, forgottenReceiptAddressDenial, forgottenSharerReceiptDenial, forgottenSourceAliasDenial,
  isExplicitSave, legacyReceiptAddressDenial, receiptAddressDenial, receiptIdentityDenial, receiptIdentityKey } from "./receipt-identity.mjs";
import { copyReceipts, digestAliases, invalidInput, scopeKey, sha256 } from "./storage-values.mjs";

/** @import { FactMatchIncoming, FactMatchRow, RawSpanFact, StoredFact, SuppressionFact, TextDigest, TextFact } from "@cairn-ink/core" */
/** @import { DuplicateQuery, Receipt, Scope, SourceRef, SuppressionStore, Tx } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { Entry } from "./memory-rows.mjs" */
/** @import { StoredReceipt } from "./memory-rows.mjs" */
/** @import { MigratedRawPolicy } from "./migrate/raw-privacy.mjs" */
/** @import { MigratedCaptureControls } from "./migrate/capture-controls.mjs" */
/** @typedef {(scope: Scope, client: string, sessionId: string) => string} SessionHasher */
/** @typedef {NonNullable<TextFact["sourceMemory"]>} Predecessor */

const matchPolicy = { rowShingles: false };
const capture = /** @type {const} */ ({ ...matchPolicy, mode: "capture" });
const capturePassages = /** @type {const} */ ({ mode: "capture", rowShingles: true });
/** @type {WeakMap<Tx, bigint>} */
const firstReplacementEpoch = new WeakMap();
/** @type {WeakMap<StoredFact, Predecessor>} */
const textPredecessors = new WeakMap();

/** @param {object} evidence */
function hasNoShingleEvidence(evidence) {
  return ["keyId", "shingles", "retainedShingles"].every(name => {
    const field = Object.getOwnPropertyDescriptor(evidence, name);
    if (!field) return true;
    if (!Object.hasOwn(field, "value")) return false;
    return field.value == null ||
      (name === "retainedShingles" && Array.isArray(field.value) && field.value.length === 0);
  });
}

/** @param {string} key @param {boolean} [legacy] @returns {SessionHasher} */
export function sessionHasher(key, legacy = false) {
  const secret = Buffer.from(key, "hex");
  return (scope, client, sessionId) =>
    (legacy ? opaqueSessionHash(sessionId) ?? legacyRawHash(key, scope, "episode-v1", client, sessionId) : null) ??
    createHmac("sha256", secret).update(JSON.stringify(["cairn-sqlite-session", ...scopeKey(scope), client, sessionId])).digest("hex");
}

/** @param {SuppressionFact} fact */
export function factSlot(fact) {
  switch (fact.kind) {
    case "identity":
      return JSON.stringify([fact.kind, fact.memoryId, fact.throughRevision ?? null]);
    case "text": {
      const pairs = fact.text.digests.map(({ alg, value }) => alg + ":" + value).sort(compareUtf8);
      return JSON.stringify([fact.kind, fact.mode, pairs, fact.sourceMemory?.id ?? null]);
    }
    case "session":
      return JSON.stringify([fact.kind, fact.session.client,
        "sessionKeyHash" in fact.session ? fact.session.sessionKeyHash : null]);
    case "window":
      return JSON.stringify([fact.kind, fact.client, fact.window.startMs, fact.window.endMs,
        fact.unknownTime ?? null, fact.anchor ?? null]);
    case "rawSpan":
      return JSON.stringify([fact.kind, fact.sessionKeyHash, fact.messageKey, fact.startUtf16, fact.endUtf16]);
  }
}

/** @param {SuppressionFact} input */
function copyFact(input) {
  const fact = validateSuppressionFact(input, { preimageByteLengths: "write" });
  const { owner, namespace, actionId, origin } = fact;
  const base = { owner, namespace, actionId, origin };
  const { kind } = fact;
  switch (kind) {
    case "identity":
      return { ...base, kind, memoryId: fact.memoryId, throughRevision: fact.throughRevision };
    case "text": {
      const { sentenceMacs } = /** @type {import("../../core/src/suppression-fact.mjs").TextFact["text"]} */ (fact.text);
      const { digests, embedding, shingles, keyId, preimageByteLengths,
        maskedSpans, bracketGrams, exactAnchors } = fact.text;
      const source = fact.sourceMemory;
      return {
        ...base, kind, mode: fact.mode,
        sourceMemory: source == null ? source : { id: source.id, createdAtMs: source.createdAtMs },
        text: {
          digests: digests.map(({ alg, value, pipeline, redactionVersion, keyId, label }) =>
            ({ alg, value, pipeline, redactionVersion, keyId, label })),
          embedding: embedding == null ? embedding : [...embedding],
          shingles: shingles == null ? shingles : [...shingles],
          keyId,
          ...(sentenceMacs && { sentenceMacs: structuredClone(sentenceMacs) }),
          ...(preimageByteLengths && { preimageByteLengths }),
          ...(maskedSpans !== undefined && { maskedSpans }),
          ...(bracketGrams !== undefined && { bracketGrams }),
          ...(exactAnchors !== undefined && { exactAnchors }),
        },
      };
    }
    case "session": {
      if (!("sessionKeyHash" in fact.session)) return invalidInput();
      const { client, sessionKeyHash } = fact.session;
      return { ...base, kind, session: { client, sessionKeyHash } };
    }
    case "window": {
      const { client, window: { startMs, endMs }, unknownTime, anchor } = fact;
      return { ...base, kind, client, window: { startMs, endMs }, unknownTime, anchor };
    }
    case "rawSpan": {
      const { sessionKeyHash, messageKey, startUtf16, endUtf16, contentDigest } = fact;
      return { ...base, kind, sessionKeyHash, messageKey, startUtf16, endUtf16, contentDigest };
    }
  }
}

/** @param {Connection} db @param {string} owner */
export function advanceSuppressionEpoch(db, owner) {
  const epoch = (readSuppressionEpoch(db, owner) ?? 0n) + 1n;
  db.prepare(`INSERT INTO cairn_suppression_epochs (owner_id, epoch) VALUES (?, ?)
    ON CONFLICT (owner_id) DO UPDATE SET epoch = excluded.epoch`).run(owner, epoch.toString());
  return epoch;
}

// factSlot encodes the kind as the first array item. The comma at the end
// of the prefix sorts just before the hyphen in the exclusive upper bound.
const forgetTextFilter = `slot >= '["text",' AND slot < '["text"-'
  AND json_extract(body, '$.kind') = 'text' AND json_extract(body, '$.origin') = 'forget'`;

/** @param {Connection} db @returns {Iterable<Scope>} */
export function* scopesWithForgetTextFacts(db) {
  const scopes = db.prepare(`SELECT owner_id, namespace_key
    FROM (SELECT DISTINCT owner_id, namespace_key FROM cairn_suppression_facts) AS scope
    WHERE EXISTS (
      SELECT 1 FROM cairn_suppression_facts
      WHERE owner_id = scope.owner_id AND namespace_key = scope.namespace_key AND ${forgetTextFilter}
    )`);
  for (const row of scopes.iterate()) {
    yield { owner: String(row.owner_id), namespace: decodeJson(row.namespace_key) };
  }
}

/** @param {Connection} db @param {Scope} scope
 * @param {{onlyForgetText?: boolean}} [options] @returns {StoredFact[] & {ownerMarked?: boolean}}
 */
export function readFacts(db, scope, { onlyForgetText = false } = {}) {
  const rows = onlyForgetText
    ? db.prepare(`SELECT fact_id, incarnation, epoch, created_at_ms, action_id, body
      FROM cairn_suppression_facts WHERE owner_id = ? AND namespace_key = ?
      AND ${forgetTextFilter} ORDER BY length(epoch), epoch`).all(...scopeKey(scope))
    : receiptPolicyRows(db, isServingWriter(db) ? "writerFacts" : "facts", ...scopeKey(scope), scope.owner);
  observeVersion(db, rows[0]?.snapshot_version);
  // The left join carries the marker even for a namespace with no facts.
  const marked = rows[0]?.owner_marked === 1;
  if (rows[0]?.fact_id === null) rows.shift();
  const facts = rows.map(row => {
    const { textPredecessor, ...body } = decodeJson(row.body);
    const fact = validateSuppressionFact({ ...body, owner: scope.owner, actionId: decodeJson(row.action_id) },
      { preimageByteLengths: "read" });
    if ((fact.namespace ?? null) !== scope.namespace) throw new CoreError("ineligible");
    const stored = {
      fact, factId: String(row.fact_id), incarnation: String(row.incarnation),
      epoch: BigInt(String(row.epoch)), createdAtMs: Number(row.created_at_ms),
    };
    if (textPredecessor) textPredecessors.set(stored, textPredecessor);
    return stored;
  });
  if (marked) Object.defineProperty(facts, "ownerMarked", { value: true });
  return facts;
}

/** @param {StoredFact} stored @returns {stored is StoredFact<TextFact>} */
const isText = stored => stored.fact.kind === "text";

/** @param {SuppressionFact} fact @returns {fact is TextFact} */
const isReplacement = fact => fact.kind === "text" && (fact.origin === "edit" || fact.origin === "correct");

/** @param {StoredFact} stored @param {Entry["row"]} memory @param {Receipt} receipt @param {SessionHasher} hashSession */
export function isReceiptCorrection(stored, memory, receipt, hashSession) {
  const { fact } = stored;
  if (!isReplacement(fact)) return false;
  const source = textPredecessors.get(stored) ?? fact.sourceMemory;
  if (source) return source.id === memory.id && source.createdAtMs === memory.createdAtMs;
  // Unsourced legacy facts need positive evidence in this memory's retained receipt.
  const { messageId, role, excerpt, occurredAtMs } = receipt;
  return excerpt !== undefined && rawFactPolicy(memory.scope, receipt, [stored], hashSession)
    .purges({ id: messageId, role, content: excerpt, occurredAtMs });
}

/** @param {StoredFact<TextFact>} stored @param {Entry} entry */
function predecessorTextMatch(stored, { row, digests, legacyHash }) {
  const legacy = stored.fact.legacyTextHash;
  if (legacy !== undefined && (legacy === row.textHash || legacy === legacyHash)) return true;
  return factHidesRow({ ...stored, fact: { ...stored.fact, mode: "exact" } },
    { type: "memory", scope: row.scope, memoryId: row.id, revision: row.revision, digests }, matchPolicy);
}

/** @param {Connection} db @param {Tx} tx @param {Entry} entry @param {StoredFact[]} facts */
export function recordTextReplacement(db, tx, entry, facts) {
  const { row: { id, scope, createdAtMs, revision }, textVersions } = entry;
  const since = BigInt(textVersions.at(-1)?.factEpoch ?? "0");
  const first = firstReplacementEpoch.get(tx);
  for (const stored of facts) {
    const { fact, epoch } = stored;
    if (!isReplacement(fact) || textPredecessors.has(stored) || epoch <= since) continue;
    const source = fact.sourceMemory;
    if (source && (source.id !== id || source.createdAtMs !== createdAtMs)) continue;
    if ((source && first !== undefined && epoch >= first) || predecessorTextMatch({ ...stored, fact }, entry) === true) {
      // Store only the predecessor's identity. The fact and its incarnation
      // remain unchanged, and no predecessor text is retained here.
      db.prepare(`UPDATE cairn_suppression_facts SET body = json_set(body, '$.textPredecessor', json(?))
        WHERE owner_id = ? AND namespace_key = ? AND fact_id = ?`)
        .run(JSON.stringify({ id, createdAtMs }), ...scopeKey(scope), stored.factId);
    }
  }
  return [...textVersions, { revision: revision + 1, factEpoch: String(readSuppressionEpoch(db, scope.owner) ?? 0n) }];
}

/** @param {StoredFact[]} facts @param {Entry | undefined} entry @param {{id: string, revision: number}} link */
export function memoryCorrectionEvidence(facts, entry, { id, revision }) {
  const current = entry?.textVersions.at(-1);
  let version;
  for (const candidate of entry?.textVersions ?? []) {
    if (candidate.revision > revision) break;
    version = candidate;
  }
  let hasReplacement = false;
  let unresolvedCorrection = false;
  for (const stored of facts) {
    const { fact, epoch } = stored;
    if (!isReplacement(fact)) continue;
    const textPredecessor = textPredecessors.get(stored);
    const source = textPredecessor ?? fact.sourceMemory;
    if (source && (source.id !== id || (entry && source.createdAtMs !== entry.row.createdAtMs))) continue;
    if (textPredecessor) {
      hasReplacement = true;
      if (!current) unresolvedCorrection = true;
    } else if ((!version || epoch > BigInt(version.factEpoch)) &&
        (!entry || version !== current || predecessorTextMatch({ ...stored, fact }, entry) !== false)) {
      unresolvedCorrection = true;
    }
  }
  const cutoff = hasReplacement ? current?.revision ?? 1 : 1;
  const correctedRevisions = Array.from({ length: cutoff }, (_, index) => index);
  return { correctedRevisions, unresolvedCorrection };
}

/** @param {Connection} db @param {Scope} scope */
export function readLegacyDenials(db, scope) {
  return new Set(receiptPolicyRows(db, "denials", ...scopeKey(scope), ...scopeKey(scope)).map(row => String(row.fingerprint)));
}

/** @param {import("node:sqlite").SQLOutputValue} body
 * @returns {import("./receipt-identity.mjs").StoredReceipt | null} */
function decodeRepairReceipt(body) {
  try {
    const receipt = decodeJson(body);
    if (receipt && typeof receipt.client === "string" && receipt.client &&
        typeof receipt.sessionId === "string" && receipt.sessionId &&
        typeof receipt.messageId === "string" && receipt.messageId &&
        (receipt.role === "user" || receipt.role === "assistant")) return receipt;
  } catch { /* A malformed stored body cannot provide receipt coordinates. */ }
  return null;
}

/** @param {import("node:sqlite").SQLOutputValue} key */
function repairSourceAddress(key) {
  try {
    const address = decodeJson(key);
    if (Array.isArray(address) && address.length >= 3 &&
        address.slice(0, 3).every(value => typeof value === "string" && value)) {
      const [client, sessionId, messageId] = address;
      return { client, sessionId, messageId };
    }
  } catch { /* A malformed source key cannot identify a card. */ }
}

// Older cutovers retained the excerpt on the shared receipt. Recover native
// address denials from the scoped legacy hashes before scrubbing that evidence.
/** @param {Connection} db */
export function repairMigratedReceiptDenials(db) {
  if (db.prepare(`SELECT json_extract(source_evidence, '$.forgottenReceiptRepair') = 1
    AND json_extract(source_evidence, '$.forgottenAliasRepair') = 1 AS repaired
    FROM cairn_migration WHERE singleton = 1`).get()?.repaired === 1) return [];
  const candidates = db.prepare(`SELECT r.owner_id, r.namespace_key, r.memory_id, r.ordinal, r.body, r.source_key,
        r.legacy_receipt_key, i.id
      FROM cairn_receipts r LEFT JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
    WHERE r.legacy_receipt_key IS NOT NULL AND EXISTS (SELECT 1 FROM cairn_legacy_denials d
      WHERE d.owner_id = r.owner_id AND d.namespace_key = r.namespace_key AND d.fingerprint GLOB 'rs1:*')`)
    .all().map(row => ({ row, receipt: decodeRepairReceipt(row.body) }));
  const denied = db.prepare(`SELECT 1 FROM cairn_legacy_denials
    WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?`);
  const insert = db.prepare(`INSERT INTO cairn_legacy_denials VALUES (?, ?, ?) ON CONFLICT DO NOTHING`);
  const added = [];
  // Write all the address markers first so matching another role also withholds.
  for (const { row: { owner_id, namespace_key }, receipt } of candidates) {
    if (!receipt) continue;
    const exact = forgottenSharerReceiptDenial(receipt);
    if (!denied.get(owner_id, namespace_key, exact) &&
        !denied.get(owner_id, namespace_key, legacyReceiptAddressDenial(receipt))) continue;
    for (const fingerprint of [exact, forgottenMemoryMarker(receipt)]) {
      if (!fingerprint) continue;
      const marker = [owner_id, namespace_key, fingerprint];
      if (insert.run(...marker).changes) added.push(marker);
    }
  }
  const scrub = attestedReceiptScrubber(db);
  const siblingAtAddress = db.prepare(`SELECT 1 FROM cairn_receipts
    WHERE owner_id = ? AND namespace_key = ? AND memory_id = ? AND ordinal != ?
    AND CASE WHEN json_valid(source_key) THEN
      json_extract(source_key, '$[0]') = ? AND json_extract(source_key, '$[1]') = ?
      AND json_extract(source_key, '$[2]') = ? ELSE 0 END LIMIT 1`);
  for (const { row: { owner_id, namespace_key, memory_id, ordinal, id, legacy_receipt_key, source_key }, receipt } of candidates) {
    const keys = [String(owner_id), String(namespace_key)];
    const addressDenied = receipt && denied.get(...keys, forgottenSharerReceiptDenial(receipt));
    const identityDenied = denied.get(...keys, "rs1:i:" + legacy_receipt_key);
    if (receipt && !addressDenied && !identityDenied) continue;
    const scope = { owner: keys[0], namespace: decodeJson(namespace_key) };
    /** @type {import("./memory-rows.mjs").ArchivedSpan[]} */
    const spans = [];
    if (receipt && Array.isArray(receipt.legacy?.spans)) {
      for (const span of receipt.legacy.spans) {
        if (typeof span?.sessionId === "string" && Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end) &&
            span.start >= 0 && span.end > span.start) {
          const { client, messageId, role } = receipt;
          spans.push({ client, messageId, role, sessionId: span.sessionId, start: span.start, end: span.end });
        }
      }
    }
    const address = receipt ?? repairSourceAddress(source_key);
    // A card linked only to a Memory and an address cannot distinguish
    // between two receipts of that Memory at the same address.
    const ambiguous = !addressDenied && address && siblingAtAddress.get(...keys, memory_id, ordinal,
      address.client, address.sessionId, address.messageId);
    scrubMigratedReceiptCards(db, scope, String(memory_id), ambiguous ? undefined : address, !!addressDenied, spans);
    // An unreadable body has no trustworthy role. Remove that receipt and its
    // inspect row without generating a potentially unrelated address denial.
    scrub(keys, memory_id, ordinal, id, !receipt || !addressDenied);
  }
  db.exec(`UPDATE cairn_migration SET source_evidence = json_set(source_evidence,
    '$.forgottenReceiptRepair', 1, '$.forgottenAliasRepair', 1)
    WHERE singleton = 1`);
  return added;
}

// These are receipt/capture IDs, not setup profile names or MCP handshake names.
// Keep this SQLite compatibility list in sync with local capture and wire-tools.
const localClients = ["claude-code", "codex", "cairn-local-mcp"];

// Older stores only have exact digests. Recover client names across the owner's
// namespaces, but test those digests only against the original scope. Keep keys
// JSON-encoded through DISTINCT so embedded NULs survive the SQLite boundary.
// Capture children and migrated maps have a matching claim or Raw parent.
// Native session fences contain only a hash. Migrated UUID fences retain a client.
const clientQueries = [
  "SELECT DISTINCT client_key FROM cairn_raw_messages WHERE owner_id = ?",
  "SELECT DISTINCT client_key FROM cairn_capture_claims WHERE owner_id = ?",
  "SELECT DISTINCT client_key FROM cairn_raw_anchors WHERE owner_id = ?",
  "SELECT DISTINCT client_key FROM cairn_migrated_raw_privacy WHERE owner_id = ? AND client_key <> ''",
  "SELECT DISTINCT client_key FROM cairn_document_card_sources WHERE owner_id = ?",
  "SELECT DISTINCT client_key FROM cairn_document_card_amendments WHERE owner_id = ?",
  "SELECT DISTINCT source_key -> 0 AS client_key FROM cairn_receipts WHERE owner_id = ?",
  "SELECT DISTINCT body -> '$.source.client' AS client_key FROM cairn_memories WHERE owner_id = ? AND deleted = 0",
  `SELECT DISTINCT span.value -> 'client' AS client_key
    FROM cairn_memories, json_each(body, '$.withdrawnRawSpans') span WHERE owner_id = ? AND deleted = 0`,
  "SELECT DISTINCT body -> '$.session.client' AS client_key FROM cairn_suppression_facts WHERE owner_id = ?",
  "SELECT DISTINCT body -> '$.client' AS client_key FROM cairn_suppression_facts WHERE owner_id = ?",
];

/** @param {Connection} db @param {string} owner */
export function olderStoreClients(db, owner) {
  const clients = new Set(localClients);
  /** @param {string} sql */
  function collect(sql) {
    for (const { client_key } of db.prepare(sql).all(owner)) {
      const client = decodeJson(client_key);
      if (typeof client === "string") clients.add(client);
    }
  }
  for (const sql of clientQueries) collect(sql);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'cairn_migration'").get()) {
    for (const field of ["consent", "rawControls"]) {
      collect(`SELECT DISTINCT entry.value -> 'client' AS client_key
        FROM cairn_migration, json_each(source_evidence, '$.${field}') entry
        WHERE singleton = 1 AND entry.value ->> 'owner_id' = ?`);
    }
  }
  clients.delete("mcp"); // Already checked against the exact denial.
  return [...clients];
}

/** @param {Connection} db @param {Scope} scope @param {SessionHasher} hashSession
 * @param {ReadonlySet<string>} [forgetFactIds] @param {boolean} [physical]
 */
export function scopedSuppression(db, scope, hashSession, forgetFactIds, physical = false) {
  const all = readFacts(db, scope);
  const facts = !forgetFactIds ? all : all.filter(({ fact, factId }) =>
    fact.origin === "forget" && forgetFactIds.has(factId));
  const texts = facts.filter(isText);
  const sessions = facts.filter(({ fact }) => fact.kind === "session");
  const windows = facts.filter(({ fact }) => fact.kind === "window");
  const hasSpans = facts.some(({ fact }) => fact.kind === "rawSpan");
  const memoryForgetActions = new Set(hasSpans ? all.flatMap(({ fact }) =>
    fact.origin === "forget" && (fact.kind === "identity" || (fact.kind === "text" && fact.sourceMemory))
      ? [fact.actionId] : []) : []);
  const legacy = forgetFactIds ? new Set() : readLegacyDenials(db, scope);
  const aliasRemoved = physical ? () => false : aliasPolicy(scope, legacy, hashSession);
  const hasLegacyReceipts = [...legacy].some(key => key.startsWith("rs1:"));
  const hasForgottenMemories = [...legacy].some(key => key.startsWith("forgotten-memory:"));
  const hasForgottenSources = [...legacy].some(key => key.startsWith(FORGOTTEN_RECEIPT_PREFIX));
  const needsReceipts = sessions.length > 0 || hasSpans || hasLegacyReceipts || hasForgottenSources;

  /** @param {readonly TextDigest[]} digests @param {string} [historyHash] */
  const legacyText = (digests, historyHash) => digests.some(digest =>
    digest.alg === "sha256" && digest.value !== historyHash && legacy.has(digest.value));

  /** @param {readonly StoredReceipt[]} [receipts] @param {boolean} [stored] */
  function blocksReceipts(receipts, stored = false) {
    return hasLegacyReceipts && (receipts?.some(({ client, sessionId, messageId, role, legacyReceiptKey, legacy: proof }) =>
      // Stored migration receipts already passed legacy's canonical read.
      // The proof is written at migration and paired with its private column.
      !(stored && legacyReceiptKey !== undefined && proof?.canonicalRead === true) &&
      ((legacyReceiptKey !== undefined && legacy.has("rs1:i:" + legacyReceiptKey)) ||
        legacy.has(legacyReceiptAddressDenial({ client, sessionId, messageId, role }))))
      ?? false);
  }

  /** @param {Receipt} receipt @param {string} [key] @param {string} [legacyKey] */
  function hasReceiptDenial(receipt, key, legacyKey) {
    return withholdsForgottenSource(receipt) || legacy.has(receiptAddressDenial(receipt)) ||
      (key !== undefined && (legacy.has(receiptIdentityDenial(key)) || legacy.has("rs1:i:" + key))) ||
      blocksReceipts([{ ...receipt, legacyReceiptKey: legacyKey },
        { ...receipt, role: receipt.role === "user" ? "assistant" : "user" }]);
  }

  /** @param {Entry} entry @param {boolean} [definiteOnly] */
  function classify(entry, definiteOnly = false) {
    const { row, legacyHash, historyHash, digests } = entry;
    const aliases = digestAliases({ textHash: row.textHash, legacyHash, digests });
    const receipts = needsReceipts ? readReceipts(db, scope, row.id) : [];
    /** @type {FactMatchRow} */
    const candidate = { type: "memory", scope, memoryId: row.id, revision: row.revision, digests: aliases };
    /** @param {StoredFact} stored @param {FactMatchRow} evidence */
    const matches = (stored, evidence) => {
      const result = factHidesRow(stored, evidence, matchPolicy);
      return definiteOnly ? result === true : result !== false;
    };
    const applicable = facts.filter(stored => {
      switch (stored.fact.kind) {
        case "identity":
        case "text":
          return matches(stored, candidate);
        case "session":
          return receipts.some(({ client, sessionId, occurredAtMs }) =>
            matches(stored, { ...candidate, source: {
              client, sessionKeyHash: hashSession(scope, client, sessionId), occurredAtMs,
            } }));
        case "rawSpan": {
          const { actionId, origin, sessionKeyHash, messageKey } = stored.fact;
          // Spans written by memory forget fence Raw and receipt delivery.
          if (origin === "forget" && memoryForgetActions.has(actionId)) return false;
          // A capture receipt attributes the full message to the memory.
          return receipts.some(receipt => receipt.messageId === messageKey &&
            hashSession(scope, receipt.client, receipt.sessionId) === sessionKeyHash);
        }
        default:
          return false;
      }
    });
    const retained = row.historical && legacyHash === "sha256:" + historyHash ? historyHash : undefined;
    const sourceDenied = hasForgottenSources && receipts.some(withholdsForgottenTextSource);
    return { applicable, sourceDenied, legacyDenied: sourceDenied || legacyText(aliases, retained) || blocksReceipts(receipts, true) };
  }

  /** @param {Parameters<typeof forgottenReceiptAddressDenial>[0]} receipt */
  function withholdsForgottenSource(receipt) {
    if (aliasRemoved(receipt) || withholdsForgottenTextSource(receipt)) return true;
    if (!hasForgottenMemories) return false;
    if (legacy.has(forgottenSharerReceiptDenial(receipt))) return true;
    const alias = forgottenMemoryAliasDenial(receipt);
    return alias !== undefined && legacy.has(alias);
  }

  // Withdrawing a sharer's receipt does not withdraw the independent memory.
  /** @param {Parameters<typeof forgottenReceiptAddressDenial>[0]} receipt */
  function withholdsForgottenTextSource(receipt) {
    if (!hasForgottenSources) return false;
    const alias = forgottenSourceAliasDenial(receipt);
    return (alias !== undefined && legacy.has(alias)) ||
      legacy.has(forgottenReceiptAddressDenial(receipt)) || legacy.has(forgottenReceiptAddressDenial({
      ...receipt, sessionId: "legacy-raw:" + hashSession(scope, receipt.client, receipt.sessionId),
    }));
  }
  /** @param {SourceRef["client"] | undefined} client @param {SourceRef["sessionId"] | undefined} sessionId */
  function blocksSession(client, sessionId) {
    if (client == null || sessionId == null) return false;
    const session = { client, sessionKeyHash: hashSession(scope, client, sessionId) };
    return sessions.some(stored => factBlocksIncoming(stored, { scope, passages: [], session }, capture) !== false);
  }

  return {
    ownerMarked: all.ownerMarked === true,
    /** @param {Entry} entry @param {Set<string>} [deniedSources] */
    hides(entry, deniedSources) {
      if (!facts.length && !legacy.size) return false;
      const { applicable, legacyDenied, sourceDenied } = classify(entry);
      if (sourceDenied) deniedSources?.add(entry.row.id);
      return legacyDenied || applicable.length > 0;
    },

    /** @param {Entry} entry */
    definitelyHides(entry) {
      return classify(entry, true).applicable.length > 0;
    },

    /** @param {DuplicateQuery} query @param {"hash" | "full"} mode @param {FactMatchIncoming["sourceMemory"]} sourceMemory */
    blocks(query, mode, sourceMemory) {
      const digests = digestAliases(query);
      return legacyText(digests) || texts.some(stored =>
        factBlocksIncoming(stored, { scope, passages: [{ digests }], sourceMemory },
          mode === "hash" ? { ...matchPolicy, mode: "explicitSave" } : capture) !== false);
    },

    blocksSession,
    blocksReceipts,

    facts,
    legacy,
    hasReceiptDenial,
    aliasRemoved,
    withholdsForgottenSource,
    // Ordinary archives can survive a migrated sharer's receipt withdrawal.
    /** @param {Parameters<typeof forgottenReceiptAddressDenial>[0]} source */
    withholdsRawSource(source) {
      return isExplicitSave(source) ? withholdsForgottenSource(source) : withholdsForgottenTextSource(source);
    },

    /** @param {Receipt} receipt @param {string} [key] @param {string} [legacyKey] */
    withholdsReceipt(receipt, key, legacyKey) {
      const { client, sessionId, messageId, occurredAtMs } = receipt;
      const sessionKeyHash = hashSession(scope, client, sessionId);
      return hasReceiptDenial(receipt, key, legacyKey) || blocksSession(client, sessionId) ||
        facts.some(({ fact }) => fact.kind === "rawSpan" && fact.messageKey === messageId && fact.sessionKeyHash === sessionKeyHash) ||
        windows.some(stored => factBlocksIncoming(stored,
          { scope, passages: [], session: { client, sessionId }, occurredAtMs }, capture) !== false);
    },

    /** @param {Parameters<SuppressionStore["snapshot"]>[2]} candidates */
    snapshot({ client, sessionId, occurredAtMs, passages }) {
      /** @type {number[]} */
      const blockedMessages = [];
      const session = client === undefined ? undefined : { client, sessionId: sessionId ?? "" };
      if (occurredAtMs !== undefined) {
        if (!Array.isArray(occurredAtMs)) throw new CoreError("ineligible");
        for (const [index, time] of occurredAtMs.entries()) {
          if (windows.some(stored => factBlocksIncoming(stored,
            { scope, passages: [], session, occurredAtMs: time }, capture) !== false)) blockedMessages.push(index);
        }
        // This port has no message coordinates with which to exclude a span.
        if (facts.some(({ fact }) => fact.kind === "rawSpan" &&
          (client === undefined || sessionId === undefined ||
            fact.sessionKeyHash === hashSession(scope, client, sessionId)))) throw new CoreError("ineligible");
      }
      let keylessPassages = false;
      if (passages !== undefined) {
        if (!Array.isArray(passages)) throw new CoreError("ineligible");
        for (const passage of passages) {
          if (!Array.isArray(passage?.digests) || !passage.digests.length) throw new CoreError("ineligible");
          if (legacyText(passage.digests)) throw new CoreError("ineligible");
        }
        keylessPassages = passages.length > 0 && passages.every(passage =>
          hasNoShingleEvidence(passage) &&
          passage.digests.every((/** @type {TextDigest} */ digest) => digest?.keyId === null));
      }
      return {
        blockedSession: blocksSession(client, sessionId),
        blockedMessages,
        passages: passages === undefined ? texts : texts.filter(stored => {
          const { text } = stored.fact;
          // The paired keyless profile has exact evidence only. Retained
          // shingles and keyed digests still go through capture containment.
          const rules = keylessPassages && hasNoShingleEvidence(text) &&
            text.digests.every(digest => digest.keyId === null) ? capture : capturePassages;
          const result = factBlocksIncoming(stored, { scope, passages }, rules);
          // Let core handle legacy-only digest domains even on a comparable miss.
          return result !== false || (passages.length > 0 && hasLegacyPassageDigest(stored.fact)) ||
            (text.digests.every(digest => digest.keyId !== null) &&
            text.digests.some(digest => (digest.label ?? digest.pipeline) !== "core"));
        }),
      };
    },

    /** @param {string} id @param {Entry | undefined} entry @returns {StoredFact[] | "ineligible"} */
    factsFor(id, entry) {
      if (!entry) return facts.filter(({ fact }) => fact.kind === "identity" && fact.memoryId === id);
      const { applicable, legacyDenied } = classify(entry);
      // The retained fingerprint has no typed action or origin to return.
      return legacyDenied ? "ineligible" : applicable;
    },
  };
}

/** @param {Port} port @param {SessionHasher} hashSession
 * @param {(db: Connection, tx: Tx) => void} [markDirty]
 * @param {MigratedRawPolicy} [migratedRaw] @param {MigratedCaptureControls} [controls]
 * @param {ReturnType<typeof import("./placement-visibility.mjs").createTitleScrubber>} [scrubTitles]
 * @param {(db: Connection, tx: Tx, scope: Scope, stored: StoredFact<RawSpanFact>) => void} [purgeForgottenSpan]
 * @param {(db: Connection, owner: string, textScope?: Scope) => void} [eraseWithheldSourceVectors]
 * @returns {SuppressionStore}
 */
export function createSuppressionStore(port, hashSession, markDirty, migratedRaw, controls, scrubTitles, purgeForgottenSpan,
  eraseWithheldSourceVectors) {
  return {
    writeFact(tx, input, incarnation) {
      return port(tx, input?.owner, { write: true }, db => {
        const fact = copyFact(input);
        if (fact.owner !== tx.owner) throw new CoreError("internal_error");
        if (typeof incarnation !== "string" || !/^[0-9a-f]{64}$/u.test(incarnation)) invalidInput();
        const { owner, namespace = null, actionId } = fact;
        const keys = [...scopeKey({ owner, namespace }), factSlot(fact)];
        const previous = db.prepare(`SELECT fact_id, incarnation, epoch, created_at_ms, action_id, body FROM cairn_suppression_facts
          WHERE owner_id = ? AND namespace_key = ? AND slot = ?`).get(...keys);
        if (previous) {
          if (previous.incarnation !== incarnation) throw new CoreError("fact_conflict");
          if (fact.kind === "text" && fact.text.maskedSpans !== undefined) {
            const prior = { ...decodeJson(previous.body), owner, actionId: decodeJson(previous.action_id) };
            const evidence = missingMaskComparisonEvidence(prior, fact);
            if (evidence) {
              db.prepare(`UPDATE cairn_suppression_facts SET body = json_patch(body, ?)
                WHERE owner_id = ? AND namespace_key = ? AND slot = ?`)
                .run(JSON.stringify({ text: evidence }), ...keys);
              advanceSuppressionEpoch(db, owner);
              markDirty?.(db, tx);
            }
          }
          return {
            factId: String(previous.fact_id), epoch: BigInt(String(previous.epoch)),
            createdAtMs: Number(previous.created_at_ms), created: false,
          };
        }
        const epoch = advanceSuppressionEpoch(db, owner);
        const createdAtMs = Date.now();
        const inserted = db.prepare(`INSERT INTO cairn_suppression_facts
          (owner_id, namespace_key, slot, fact_id, incarnation, epoch, created_at_ms, action_id, body)
          VALUES (?, ?, ?, lower(hex(randomblob(16))), ?, ?, ?, ?, ?) RETURNING fact_id`)
          .get(...keys, incarnation, epoch.toString(), createdAtMs, JSON.stringify(actionId), factBody(fact));
        const scope = { owner, namespace };
        if ("session" in fact && fact.session) aliasClue(db, scope, fact.session);
        if ("client" in fact) aliasClue(db, scope, {client:fact.client});
        const factId = String(inserted?.fact_id);
        if (isReplacement(fact) && !firstReplacementEpoch.has(tx)) firstReplacementEpoch.set(tx, epoch);
        if (fact.kind === "rawSpan" && fact.origin === "forget") {
          purgeForgottenSpan?.(db, tx, scope, { fact, factId, epoch, incarnation, createdAtMs });
        }
        if (fact.kind === "text" && fact.origin === "forget") {
          denyForgottenTextSources(db, scope, [{ fact, factId, epoch, incarnation, createdAtMs }], hashSession, !!migratedRaw);
        }
        if (fact.origin === "forget") eraseWithheldSourceVectors?.(db, owner, fact.kind === "text" ? scope : undefined);
        scrubTitles?.(db, scope);
        markDirty?.(db, tx);
        return { factId, epoch, createdAtMs, created: true };
      });
    },
    hasMarkedTextFacts(tx, scope) {
      return port(tx, scope?.owner, {}, db => !!db.prepare(`SELECT 1 FROM cairn_suppression_facts
        WHERE owner_id = ? AND namespace_key = ? AND json_extract(body, '$.kind') = 'text'
          AND json_type(body, '$.text.maskedSpans') = 'integer'
          AND json_extract(body, '$.text.maskedSpans') > 0 LIMIT 1`).get(...scopeKey(scope)));
    },
    snapshot(tx, scope, candidates) {
      return port(tx, scope?.owner, {}, db => {
        const { client, sessionId } = candidates;
        // Enqueue starts with a session-only snapshot. Explicit Memory writes
        // supply passage or time evidence and have their own authority.
        if (!tx.readOnly && client && sessionId && candidates.passages === undefined && candidates.occurredAtMs === undefined) {
          controls?.assertCapture({ scope, client });
        }
        const result = scopedSuppression(db, scope, hashSession).snapshot(candidates);
        if (client && sessionId && migratedRaw?.blocks(db, scope, { client, sessionId }, [])) result.blockedSession = true;
        return result;
      });
    },
    receiptWithheld(tx, scope, input) {
      return port(tx, scope?.owner, {}, db => {
        const [receipt] = copyReceipts([input]);
        const { client, messageId, occurredAtMs, excerpt } = receipt;
        if (excerpt === undefined) invalidInput();
        const policy = scopedSuppression(db, scope, hashSession);
        if (policy.hasReceiptDenial(receipt, receiptIdentityKey(receipt))) return true;
        const raw = rawFactPolicy(scope, receipt, policy.facts, hashSession);
        const position = { id: messageId, occurredAtMs };
        if (!allowsRawSession(db, scope, client, raw.sessionKeyHash, policy.facts) || raw.refusesSource(position, true) ||
            migratedRaw?.blocksEvent(db, { scope, client, eventId: messageId }) ||
            migratedRaw?.blocks(db, scope, receipt, [position]) ||
            migratedRaw?.blocksSpan(db, scope, receipt, messageId)) return true;
        const session = migratedRaw?.storageSession(db, scope, receipt) ?? receipt;
        const archived = readRawRow(db, scope, session, messageId);
        return archived ? raw.refusesSource(archived.message, true) : false;
      });
    },
    factsFor(tx, scope, { memoryId }) {
      return port(tx, scope?.owner, {}, db => scopedSuppression(db, scope, hashSession)
        .factsFor(memoryId, readEntry(db, scope, memoryId)));
    },
    epoch(tx, owner) {
      return port(tx, owner, {}, db => readSuppressionEpoch(db, owner));
    },
  };
}

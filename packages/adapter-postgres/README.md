# Postgres adapter

The hosted service embeds memory text before writing it. The Postgres adapter
requires an embedding for inserts and replacements. `requireEmbedding(row)`
returns the embedding or throws `CoreError("invalid_input")` when it is null.
The local store supports unembedded rows.

Rows from before the metadata migration have revision and confidence set to 1.
Captures are stored as `plugin` until the hosted service reads `capture`.
Use `storedSourceKind(kind)` on writes and `readSourceKind(kind)` on reads.
A stored `plugin` reads as `plugin` for both captures and legacy plugin rows.
When reading a null `origin`, derive `inferred` for `plugin` and `explicit` for
`mcp`, `web`, or `import`.

`schema/baseline.sql` initializes a disposable database with the hosted
service's memory-pipeline schema. For an existing installation, apply the
forward migrations in `migrations/`. The metadata change commits with its
check marked `NOT VALID`. The next migration validates the check in a separate
transaction while ordinary reads and writes continue.

Migration 0010 adds memory relations. The hosted service ships a byte-identical copy as a drizzle migration until it applies the engine SQL directly.

Load the SQL in the host and pass the full ordered list to
`applyMigrations(source, migrations, options?)`. Use immutable IDs, append new entries,
and set `concurrent: true` for `.concurrent.sql` files. A concurrent file
contains one `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` statement.
Each concurrent entry supplies `index: { name, table, definition }`. Use the
identifier spellings from the SQL for `name` and `table`, including any schema
or identifier quotes. Set `definition` to PostgreSQL's canonical
`pg_get_indexdef` output for the intended index under the migration session's
search path.

Use a dedicated direct or session-mode PostgreSQL connection. The advisory lock,
DDL, and ledger must stay on one server session. Transaction-pooling proxies
cannot guarantee that. The driver must support querying a transactional SQL
file as a batch and close the session on `release(true)`. Transactional files
and their ledger entries commit together.

For a database whose schema the host already created with the same SQL, a
transactional migration can supply an `async adopt(query)` callback. Use
`await query(text, params)` for a single read-only `SELECT` or `WITH` statement
with an optional trailing semicolon. Use `E'...'` for strings containing
backslashes and a single plain character literal for a custom identifier
`UESCAPE`. The helper returns rows from the runner's connection inside the
migration transaction. Returning `true` records the migration ID without
executing its SQL. Returning `false` runs the SQL.

The helper rejects calls to `pg_advisory_lock*`, `pg_advisory_unlock*`, and
`pg_try_advisory*` functions. A session-level advisory lock acquired indirectly
by a probe lasts until the run ends unless explicitly released. A prohibited
probe, a probe that assigns a transaction ID or loses its savepoint, or a
non-boolean result fails with `invalid_input`. The migration still fails with
`invalid_input` if the hook catches an error from a prohibited probe or an error
that invalidates the transaction or savepoint. A client-side serialization
error before the probe is sent leaves the transaction and savepoint intact, so
the hook can catch it and continue. A failed hook rolls back the migration and
stops the run. Earlier committed entries remain recorded.

After each successful adoption hook, the runner checks that its session still
holds the migration lock before executing the migration SQL or recording its
ID. If the lock is missing, the runner rolls back the migration and returns
`storage_busy` with its `migrationId`. Host hook code runs only on the adoption
path. Between hooks, losing the session would already fail the run, so the
check after the most recent hook also covers the intervening migrations.

The session defaults are a 5-second lock timeout and a 30-second statement
timeout. A transactional migration's own `SET LOCAL` takes precedence. Pass
`concurrentStatementTimeoutMs` in `options` to set the statement timeout for
each concurrent index build and its inspection. It defaults to 30000 and
accepts integer milliseconds from 1 through 2147483647. The runner restores the
session statement timeout after inspection or failure when an override is used.

The runner records a concurrent file after PostgreSQL reports a valid index
with the expected definition. It drops an invalid index with a matching
definition so a subsequent run can retry. The runner attempts the drop even if
restoring the statement timeout fails. An invalid index or a definition mismatch
returns `index_unavailable`. A mismatched index is left in place.
The runner returns `storage_busy` if another runner holds the migration lock or
`invalid_input` if the manifest omits an applied migration or has a gap in the
applied prefix.
When an individual migration fails, the thrown `CoreError` also carries its
`migrationId`.

The migration runner sets `search_path = public, pg_catalog` and turns off
identifier quoting before it compares index definitions. These session settings
keep the runner's target objects and comparisons independent of caller settings.

## Suppression fact storage

Migrations 0005 and 0006 add owner state, suppression facts, and their digest
rows. Each new fact advances its owner's `fact_epoch` by one. The owner's
`index_revision` advances once per committed run that changes visible rows,
receipts, raw data, lineage, or facts. Changing quantity ledger calls each
advance the revision within their run. This is the value returned as
`FinishResult.indexRevision` and used to bind retrieval state tokens.
`legacy_facts_ready` defaults to false for the later legacy copy. The backfill
must keep each non-null `legacy_ref` within 256 UTF-8 bytes so the owner and
reference can be indexed together.

Supply the same `fingerprintKeys` provider to `createPostgresSuppressionStore`
and `createPostgresRawReads`. Migration 0028 stores memory-source denials by
owner, namespace and message address in `core_forgotten_sources`. The fact
writer, Raw archive and reconciliation job use the Raw reader's text verdict
for forget-origin facts. A withheld or unavailable verdict denies the source.
For a tuple with an archived Raw row, that row supplies the verdict. A retained
outbox copy can supply it when the archived row is absent. A purge backed by
forget text records the denial before deleting Raw or blanking an outbox copy.

Pass `createPostgresCapturePorts` the same `fingerprintKeys(owner)` ring as
Raw, including retained keys. Each entry can be a bare `FingerprintKey` or
`{ key, pipeline }`. If a forget fact in the capture scope needs a key and
the provider is absent, empty or missing any required signing ID, capture
throws `fingerprint_unavailable` with `detail` set to `missing_forget_signer`.
No event or denial is committed. Restore the ring and retry the same event.
A provider or signing failure during a queued attempt leaves it retryable.
Keyless forget facts still apply without a provider. Wire the suppression
store too, since a fact can arrive after an event has been queued.

Capture wrappers must forward `deniedModelPositions` even with Raw disabled.
Spread `createPostgresMemoryReads` into storage or set `durableSourceDenials: true`
on storage when assembling ports individually. This lets Core refuse dispatch
if a wrapper omits the veto. An existing safe archive wins over a later conflicting
copy, which still gets its own model check. A safe archive written after a
denial stays hidden at that address. Publish new content at a fresh address.

When the scope has a forget-origin text fact, Postgres keeps turns over the
2,000-sentence cap hidden, along with any memories that cite them. SHA-backed
passage scans apply the cap to their normalized spellings. Without an eligible
SHA digest, including for HMAC-only facts, the Raw verdict checks the turn's
sentence and line boundaries directly.

After applying migration 0028, run the reconciliation job from the adapter's
checkout. Pass a host configuration module that exports `source` (the
`ConnectionSource`), `fingerprintKeys` (the Raw read provider on keyed
deployments), and optionally `close` to release host resources.

```sh
node packages/adapter-postgres/scripts/reconcile-forgotten-sources.mjs --config ./deploy-config.mjs --dry-run
node packages/adapter-postgres/scripts/reconcile-forgotten-sources.mjs --config ./deploy-config.mjs
```

The job emits one JSON line with `owners`, `factsScanned`, and
`denialsAdded`. Dry run counts distinct missing denials in read-only owner
transactions. Apply mode commits each owner independently, retains Raw and
outbox content, and advances the index revision when it adds denials. A repeat
run over the same facts and sources adds zero. The host can also call
`reconcilePostgresForgottenSources(source, { fingerprintKeys, dryRun })`
from a cutover script.

On keyed deployments, earlier versions also denied long turns that have a
redaction marker and more than about 36 sentences, even if they do not say what
was forgotten. `reviewPostgresForgottenSources(source, { fingerprintKeys })`
compares the archived turns of those denials again, with every text that the
owner has forgotten. It returns counts and changes nothing. With
`dryRun: false` it removes the denials it counts as `restorable`, and leaves
every denial that a forget did not record itself, whose turn is no longer
archived, or that it cannot decide.

Use `legacySuppressionsToFacts(rows, owner)` to convert an owner's legacy rows
before writing them into `core_suppression_facts`. The batch helper calls
`legacySuppressionToFact(row, owner)`, which the live read union also uses.
It returns `{ facts, uncopyable }`. Include all rows sharing a slot in the same
batch. Rows with identical matching evidence in one slot merge at the latest
cutoff. If a slot has conflicting matching evidence such as different embeddings,
the helper omits that slot from `facts` and returns every legacy row ID for the
slot in `uncopyable`. This query projects the expected row shape.

```sql
SELECT id, kind, origin, client, session_id, text_hash, text_hmac, key_id,
  redaction_version, embedding::text AS embedding, shingles,
  floor(EXTRACT(EPOCH FROM window_start) * 1000) AS start_ms,
  ceil(EXTRACT(EPOCH FROM window_end) * 1000) AS end_ms,
  trunc(EXTRACT(EPOCH FROM created_at) * 1000000)::text AS created_at_us,
  to_jsonb(suppressions) ->> 'subject_kind' AS subject_kind
FROM suppressions WHERE user_id = $1
```

Forgetting one memory withholds its conversation's Raw messages, later captures,
and cards, but keeps the conversation's other memories. This needs a nullable
`subject_kind text` column that the host adds to `suppressions`. With it,
`eraseSessions` writes the conversation's session row with origin `forget` and
subject `memory`. A session row with any other origin or subject, or none,
withholds the whole conversation, memories included. So does every row written
before the column exists. An engine without this rule also reads the marked row
that way, so upgrade every reader before a writer starts marking rows. A forget
never narrows an earlier whole-conversation row. A conversation later proven to
be a fork gets the same kind of row as the one it continues. A marked row has no
core fact form. The helper returns its ID in `uncopyable`, and the live read
union keeps applying it.

Before it marks a conversation, a forget compares each of its other memories with
the forgotten text, the way it compares a Raw message. A memory that says the
forgotten text too, or that cannot be compared, gets an `identity` fact and is
hidden. These facts are not in the `facts` that core passes to `onForget`. When
there is no text to compare with, the row covers the whole conversation.

A forget also denies every message whose text matches the forgotten memory, which
hides all memories that cite the message. Set `keepSiblingMemories: true` on both
`createPostgresSuppressionStore` and `createPostgresRawPorts` to keep the ones that
only share a message with it. The exception applies to a message that the forgotten
memory cites itself, from any conversation, or to a copy of it, when the match is
certain and the message has more sentences than the forgotten text. A space between
two Chinese characters ends a sentence there, and a comma does not. The message itself
is still deleted. Every other match denies its message as before, also when the message
is captured again later, and earlier denials stay. A denied message hides every memory
that cites it, whatever else the memory cites. The default is off.

A memory often tells in other words what the person said, so the same message in
another conversation does not match the forgotten text. With the same option, a
forget also deletes every message that repeats, word for word, what the person said
in a message the forgotten memory cites, if that message has a word in common with
the memory. Words such as "yes", "please" and "continue" do not count, so an answer
like "yes, do it the way you said" stays wherever it was said. A repeat is not
denied, and other memories that cite it stay. It is recorded as a forgotten source,
so it is not stored when a client sends it again. If the memory is in another
language than the message, any word that says something is enough.

A client that branches a conversation sends the earlier messages again, with the same
IDs and the same text. A forget deletes these copies of the messages that the forgotten
memory cites, whatever they say and whoever said them. A copy that arrives after the
forget is not stored, and no model reads it. Each copy is recorded as a forgotten source
where it is, and nothing else in the branch changes. The rows in `capture_raw_lineage`
show what is a copy: a message with the same ID and another text is not one. This needs
no option. A host that admits messages with its own SQL calls `withholdForgottenMessages`
first, in the same transaction.

A document is a text that somebody asked to save. Its session ID begins with
`mcp-save:`, and its original is stored. By default it is treated like a
conversation. One forgotten sentence hides all of it, and a forget deletes its
text. Set `wholeDocuments: true` on every store, on the write hook port and in
`reconcilePostgresForgottenSources` to judge a document as a whole:

- It is hidden only when all of its text is forgotten, with or without the title and
  with any last mark. The text is kept, so a host can still erase the document by its
  session. Only one that still waits to be captured is emptied.
- One that says something forgotten among other things stays, and so does its card.
  The card no longer lists a memory that is forgotten or hidden, and it gets no more
  amendments.
- Every other memory that was made of a document and has the forgotten text in it word
  for word is hidden, unless somebody asked to save it (`source_kind` is `mcp` or `web`).
  A save that ends as `duplicate` does not change the kind. A memory that is only alike
  can say something else, such as another day. Its vector decides, as for any memory.
- It can also be saved after the forget. A memory of it that matches the forgotten
  text is not stored, whenever the document came in. An import still refuses it.
- `raw` with the intent `context` leaves such a document out, because nobody asked
  for it.
- A mark that an earlier forget made still hides its document.
- Without a key, a forget finds the same text or the same sentences, but not a line of
  a list. A sentence inside a longer text needs the same last mark too.

A forget erases the documents that the forgotten memory cites. A host that wants to
keep one of them has to delete the receipt and clear the source of the memory
first. Set `forgottenDocuments` on `createPostgresRawPorts` to the session IDs of
the documents that the forget is also about. It searches them like a conversation.
`onDocuments` gets the session IDs of the other documents that say the forgotten
text, or something very much like it, and stay. A host can use it to tell people that
these documents may still say it. It is called once for each forget that has
a text to look for, and again if the transaction is retried. The list can be empty, and
it leaves out documents that a mark hides.

The helper returns validated facts with the supplied owner and `actionId: "legacy"`.
The copy supplies storage IDs and epochs. A read matches a legacy edit by
physical `text_hash` equality alone. Full legacy facts also use digest and
vector matching on reads. For `forget`, `correct`, and `backfill`, physical
`mcp` and `web` rows with a server creation time strictly after the cutoff skip
vector matching. A cutoff of `-infinity` exempts later timestamps, while
`infinity` keeps vector matching enabled at every timestamp. Null-origin text
suppressions use `infinity`. A full `forget` fact without a cutoff uses the time
at which it was stored.

A legacy row whose `text_hash` starts with `hmac:` is for a text with a secret in it.
No memory can be compared with it, so it hides every memory. It is left out when a core
fact covers it: the same action on the same text, with a vector for a `forget`, and not
more than a minute older than the row.

People often save the new text first and then forget the old one. Set
`explicitSaveGraceMs` on `createPostgresSuppressionStore` to give each new forget a
cutoff that is so much earlier. A host that also writes a legacy row for the forget
has to write it with the same earlier time, because the latest cutoff applies.

On writes, an explicit save skips vector matching, unless the cutoff is `infinity`.
Digests and containment apply as before. A text that is not longer than 600 units is
also refused when only its last mark differs from the forgotten one: none, or one or
more of `.`, `。`, `!` and `?`. A forgotten text that ends in several marks is compared
only as it is.

The slot helper and insert builder in `src/facts.mjs` snapshot the fact before
running core validation and the adapter's storage checks. They derive all
stored values from that snapshot. The adapter requires plain records with only
declared fields, the declared JavaScript types, and dense arrays. It rejects
U+0000 and unpaired UTF-16 surrogates anywhere in the fact, digest redaction
versions above 2147483647, and slots over 8192 UTF-8 bytes with
`CoreError("invalid_input")`.
For full-mode text facts, a non-null embedding must contain exactly 1536 finite
numbers in the float4 range, and non-empty shingles require a non-empty key ID.

`factSlot(fact)` uses `JSON.stringify` on the following target tuples.

The slot is the canonical JSON array `[namespace ?? null, ...target]`. Each
digest contributes `[alg, value, keyId, label ?? pipeline, pipeline, redactionVersion]`.
New keyed fact bodies include the signing label, defaulting to the pipeline
when the caller omits it. Unkeyed SHA evidence follows Core's label-free format.
Historical fact bodies and their shorter `[alg, value]` slot entries remain
readable. A retry checks the historical body's full domain before reusing its slot.

| Kind | Target |
| --- | --- |
| Identity | `["identity", memoryId, throughRevision ?? null]` |
| Text | `["text", mode, [digest, …], sourceMemory?.id ?? null]` using every digest tuple in canonical order |
| Session | `["session", client, "id", sessionId]` or `["session", client, "hash", sessionKeyHash]` |
| Window | `["window", client, startMs, endMs, unknownTime === true, anchor ?? null]` |
| Raw span | `["rawSpan", sessionKeyHash, messageKey, startUtf16, endUtf16]` |

A null window client selects all clients. `canonicalDigests(digests)` sorts a
copy by algorithm, then value, then the encoded target tuple, in UTF-8 byte
order. Reordering the same digests preserves the slot.
Store the JSON slot for diagnostics and use
`slotHash(slot)` for the lowercase SHA-256 of its UTF-8 bytes. The owner and
hash form the unique key.

The first hosted rollout applies the full engine migration chain to a fresh
database, with `core_fact_digests` empty when 0024 runs. Use a populated-table
variant before applying 0024 to any database with existing facts. Migration
0024 rewrites the digest table under an exclusive lock and refuses to proceed
if it has more than 10,000 rows.

Store core's canonical `factBody(snapshot)` in `body`. Migration 0024 adds the
effective label and a bounded lookup key over the complete digest tuple to
`core_fact_digests`. New text facts write lookup rows for every distinct digest,
including labelled digests. Existing lookup rows use their pipeline as the
effective label. Populate the embedding and shingle lookup columns
only for full-mode text facts. The `vector(1536)` column is a float4 projection
used only for neighbour search, and `body` stays authoritative. In exact mode,
the embedding and shingles stay in `body` for raw checks, with no vector
dimension or float4 range check. Leave the shingle lookup column null for
absent or empty shingles. A populated shingles column requires `key_id`.

## Topics and document cards

Migration 0007 defines the topic store, 0008 adds the concurrent oldest-first
index on `memories`, and 0009 defines `document_cards`. Migration 0011 adds
`card_placements` and `card_topics`. These migrations skip objects already
created by the hosted service. The hosted service applies a byte-identical
copy of `0011_core_topic_cards.sql` as a Drizzle migration. Make subsequent
changes to these tables through adapter-postgres migrations.

Register `createPostgresTopicStore()` as the `placement` port with
`capabilities({ placement: true })` when composing the adapter. Pass the same
`fingerprintKeys` provider used by the Raw readers and document card store, with
the active key first. Without it, keyed marked facts hide titles with nonempty
archived Raw receipt evidence until the keys are available. The topic store
supports single-memory and batch annotations. Its cursors incorporate both the
hosted topic revision and the core owner index revision.

- `createRawVisibility(options)` returns a Raw policy reader that takes a query function. Call it with the live query of the current operation, such as the query passed to a `documentCards` callback. First exclude segments whose client is in `withheldClients` or whose client and session ID appear together in `sessions`. Then call `visibleBatch` on the remaining segments, as the built-in reader does.

  ```js
  const policy = await createRawVisibility(options)(query, owner, clients);
  const sessions = JSON.parse(policy.sessions);
  const remaining = segments.filter(segment => !policy.withheldClients.includes(segment.client) &&
    !sessions.some(session => session.client === segment.client && session.session_id === segment.sessionId));
  const visible = await policy.visibleBatch(remaining);
  ```

- `readVisibility(query, owner, hashSessionKey?)` takes a query function and loads fresh memory suppression facts for that live query on each call. Pass the live query of the current operation, such as the query passed to a `documentCards` callback, to get suppression checks with receipt evidence.
- `checkRows(query, owner, entries, { hashSessionKey, keptFacts })` says which of these memory entries are hidden, as `[{ id, hidden }]`. It decides as `readVisibility` does and costs less, because the forgotten records stay inside the adapter. In a read-only `REPEATABLE READ` or `SERIALIZABLE` transaction it reads a forgotten vector only when a memory is close to it.
- `createKeptFacts()` makes an empty object for one job with several transactions, such as sorting a batch. Pass it as `keptFacts` to `createPostgresTopicStore`, `createRawVisibility` and `checkRows`, and the job reads the forgotten records once. Before each check the database says whether one of them was added, changed or removed, and then they are read again. These statements hold a volatile function, so that a connection pool cannot answer them from a cache. Make a new one for each job and drop it afterwards.
- `createForgottenTextCheck(query, owner, fingerprintKeys)` reads what the owner forgot and returns an async function that tells whether a text says one of these things, compared as a stored message is when something is forgotten. A text that cannot be compared counts as saying it.
- `selectMemory(query, owner, namespace, id)` takes a query function and reads the exact memory entry in personal scope. Pass `null` for `namespace` and use the live query of the current operation, such as the query passed to a `documentCards` callback.

The Postgres TopicStore uses the hosted topic schema and supports personal scope
(`namespace: null`). Every method throws `capability_unavailable` for a non-null
namespace. Hosted scope mapping is deferred to scopes step 2.

As a P2 difference, Postgres returns L1 `parentIds` in UTF-8 parent ID order.
The in-memory store preserves placement order.

## Memory ports

Migration 0013 adds memory namespaces, digest evidence, and the creation-time
sidecar. Migration 0014 adds the receipt-time sidecar in a separate transaction.
Receipt times that PostgreSQL represents exactly stay in `occurred_at`.

`core_namespace` stays null on hosted until the product's scopes step 2 defines
the mapping. The adapter rejects non-null namespace writes on hosted unless
`allowNonNullNamespace` is enabled on the respective memory, supersession, and
conflict ports. Supersession and conflict reads and counts also require the opt-in
for named namespaces. The hosted unique key applies across the owner. All writers
store bare SHA-256 hex in `memories.text_hash`, and core ports return `sha256:<hex>`.
An exact hash held by a hidden row suppresses the incoming save. An exact hash in a different namespace
is also withheld without exposing the existing row. Near duplicate queries use
pgvector to fetch at most 32 candidates per vector. Imports request exact-only
dedupe and still supply their embeddings for suppression.

`createPostgresMemoryStore` and `createPostgresMemoryReads` use the same
visibility checks for duplicates, export, recent, hydration, and the memory
fence. A pending legacy suppression copy closes those reads and write policy
for owners with legacy suppression rows. Once the copy is ready, both fact stores
remain authoritative until the final per-owner reconciliation. Set migration
0015's `legacy_writes_reconciled` only after stopping legacy suppression writes,
copying all remaining facts for that owner, and confirming `uncopyable` is empty
across the owner's copy. Until then, the live union continues to apply every
legacy row. Receipt-less rows use their stored source and creation/write times
for session and window checks.

State tokens assume all writers advance `core_owner_state` in the same
transaction as retrieval-affecting changes. Legacy hosted writers must do so
before this adapter serves reads, including shadow reads.


Raw search, export, and delivery compute withheld sessions from stored lineage
before reading candidates. Hosted writers need to backfill lineage for legacy
sessions that could replay fenced content. An unrecorded session with no
stored link to a fence cannot be found from the fence's MACs. For a session
that shares a recorded message ID with a fenced component, the legacy
fallback checks at most 1,000 raw message IDs and signs content only for a
potential match without a stored proof. Larger sessions are withheld. A host
can pass `onLineageOverflow(sessions)` to count overflow per visibility check.

Vector recall applies full visibility checks to bounded candidate pages. The
cosine page includes the full boundary distance group, ranked by update time
and ID. Coverage stays incomplete when the page budget ends before the
requested visible depth or when an unchecked model gap remains.

`createPostgresDigestGate(uow, keyIdsForOwner)` returns
`digestCoverage(owner)`. Supply an array with the owner's current key ID for
cutover, or an empty array if keyed Core writes are disabled. Coverage reports
`incompleteRows` and `missingPairs`. Each pair consists of one row and one
required signing domain. Require `missingPairs === 0` before enabling the
adapter. Required domains include the current Core domain used at publication
and every domain on a live keyed-only fact from the Core or hosted store.
The algorithm, key ID, label, pipeline, and redaction version must all match.
Historical unlabelled MACs use their pipeline as the default signing label.
For each fact, admission and visibility use Core's comparability rules.

Configure the fingerprint provider with the unit of work and the secrets
available for staging. Call `publish(owner, keyId)` to activate a configured key
for one owner. Publication verifies stored digest coverage and updates the
owner's key ID under the same lock that Core writers use to select their key.
K2 also refuses publication while a live HMAC-only fact references a
non-current key. Keep the active secret available on every writer.

With the owner's memory writers paused, the host's cutover script can call
`backfillPostgresHostedDigests(uow, owner, { keyId, redactionVersion, macForText })`
for each required hosted key. The callback receives stored text and returns the
legacy exact MAC as 64 lowercase hex characters. The host keeps the signing key.
The backfill appends digests for the `hosted-v1` signing domain at the requested
redaction version in one transaction per call and returns the number of rows
updated. Recheck the digest gate before cutover.

A receipt with `forgotten_at` set is a replay tombstone. Its original memory ID
serves as part of the storage key. Replacement and erasure delete active receipts
only, and receipt hydration omits tombstones. Admission still resolves them by
owner, client, session, and message.

The direct MemoryStore lookup is available inside transactions for revision
checks and forget operations.
`createPostgresPauseStore` requires a run opened with `pauseLock`.
`createPostgresSupersessionStore` records edges and marks historical rows.
Historical rows remain available for direct reads and export after the other
visibility checks pass.

Apply migration 0025 before deploying this adapter version, even with
`quantityLedger` off, because Raw delete paths also clear the quantity ledger table.
After applying the quantity ledger migration, expose the result of
`createPostgresQuantityLedgerStore` as `quantityLedger` and enable the
`quantityLedger` capability. Pass `allowNonNullNamespace: true` when the host
also enables named namespaces on the MemoryStore and capture ports.

### Hosted Context Read ranking

The personal hosted read set uses the existing PGroonga index for Memory.
The store qualifies each bounded pool with the delivery fence before applying
depth. It can extend the pool once when hidden rows leave room in the result.
Exact match counts are available only when the queried pools exhaust the
scoped matches. The owner-wide eligible and indexed totals are unknown and appear as
null in diagnostics. The publication binds the PGroonga ranker version,
selection and committed owner revision. It supports current and historical
Memory reads.

Enable `semanticRetrieval` and provide the Memory `vector` and `hydrate`
ports and a query embedder to request hybrid ranking. Compact Memory reads
use the normal evidence fence. Card and Raw Context Read ports are separate.
Supply `monotonicMs` when the host's call deadlines use a clock other than
`performance.now()`. A timed-out lexical read rolls back its snapshot before
any retry.

## Raw writes and lineage

Create the capture and Raw ports with the same stable `lineageSecret` and
optional `hashSessionKey`. `createPostgresRawPorts` returns `raw` for archive and
privacy writes and `sessionLineage` for proof resolution. Wire Raw search and
listing before enabling `rawArchive`. The optional `importArchive` method is a
separate integration.

Run Raw mutations with `pauseLock: true`. Resolve a proven closure and pass it
to `eraseSessions` inside that same transaction. Erasure fences the proven
sessions, deletes their Raw rows, and blanks their ledger messages. An
ID-only match withholds admission without joining the erase closure.
`deleteConversation` fences the conversation, deletes its Raw rows, blanks its
ledger messages, and retires its direct claims in one transaction. A legacy MCP
explicit save with proven provenance covers both the reported and physical
addresses. The fence refuses late text admissions and withholds later turns
and receipts. An already admitted outbox with every slot blank can take a
cleanup lease and finish with zero items.

Receipt checks use the archived message time and any supplied admitted evidence.
Give `createPostgresSuppressionStore` the same `lineageSecret` to resolve older
ledger proofs and sign source evidence that has yet to be anchored.

Supply `fingerprintKeys(owner)` with the current and retained keys and their
respective fingerprint pipelines to enable keyed Raw purge. Exact evidence
and keyed containment can prove a match. Inconclusive evidence preserves the
stored row. A scrub keeps the hosted ledger's object or encoded-string
representation and retains the message positions and their IDs.

Hosted Raw writes require the personal (null) namespace. Suppression facts
can still apply to ancestors in project namespaces. Migrations 0022 and 0023
add concurrent Raw purge and capture ledger scan indexes. Archive withholds
messages with timestamps outside the hosted wire range and reports their
count as `withheld` when it is positive. Messages with a genuinely unknown
timestamp are eligible to be archived with a null `occurred_at`.

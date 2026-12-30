# Local engine defaults

Since installer 0.6.6, `setup --local` installs automatic plaintext conversation Raw
capture by default, without a key or model calls. Each selected client gets one
notice. Both clients share the MCP database and namespace. The new local engine
has no file size limit. The previous engine saves up to 200,000,000 bytes of
conversation text per person across both clients.
Use `setup --local --no-capture` or `config --local-capture off` to remove hooks
and keep data. Before upgrading, `config --local-capture on` re-enables capture
(optionally `--client claude|codex`) and read-only status shows on/off/blocked
with the reason. After upgrading, capture that is off stays off. Check the off
command’s output for each client.
Codex requires approval in `/hooks`. After a Codex update, capture goes on while
Cairn checks the new version. It stops only if Codex changed something that Cairn
reads; `status` says so, and running setup again updates Cairn.
Status reads the engine's last observed qualification state and reason without
launching qualification. New Claude sessions capture from their first turn.
A fork or resume of a hidden conversation stays hidden; Codex forks aren't saved
locally. Re-enabling skips off-period text and,
for an already-running Claude Code conversation, the first turn after re-enabling.


Forgetting or correcting a memory hides the messages recorded within 30 minutes
before or after it was saved, and in some cases the whole conversation. This can
hide something unrelated and miss the same subject elsewhere, or in a message
without a recorded time. To remove a conversation:

```sh
npx @cairn-ink/memory raw list [--client claude|codex]
npx @cairn-ink/memory raw delete <conversation-id> [--yes]
```

List prints metadata only, never text. Delete requires one explicit id without
wildcards and previews counts, client and time range by default. `--yes` deletes
the selected conversation. Unknown ids fail without changes.

Deletion removes the conversation's Raw messages and index rows and its Episodes, and invalidates dependent Cards under the existing lineage rule. Confirmed authored Card bodies may remain stored. Re-sent copies (fork, resume or cursor reset) are not archived again. Extracted Memories are kept; use each Memory's own forget operation to remove it.

The installer uses its installed
MCP database/owner/project; cloud mode or absent local installation is refused.

`raw delete <conversation-id> --yes` finishes in one command and shows progress
counts. The command retries automatically for up to about 10 minutes. If it stops before completion, run the same command again to continue.
While a large conversation is being deleted, saving in other sessions
pauses and catches up afterwards: about 11–15 seconds for a 10,000-message
conversation in the concurrent-saving workload described in the
[local Raw guide](raw-local-journal.md).

Several sessions saving at once no longer stop one of them from saving. Default
reads keep the Raw excerpts they already validated when a read reaches its time
limit, marked partial, instead of dropping them.

**Search catches up after saving (installer 0.6.6 and later).** Each turn is saved to the local store as soon as it ends. From installer 0.6.8, Raw search indexes newly saved conversations first, so a new save is usually searchable within about 10 seconds (a long turn can take about half a minute, and a turn with very many messages up to about two minutes). Raw search builds its full index in the background while Cairn is running: allow about 15 minutes per 1,000 saved messages on a typical computer and up to about 20 minutes on a slower one; larger stores take less time per message (for 10,000, about 1.5 hours, or about 3 hours on a slower computer). After upgrading from 0.6.7, this first full indexing pass runs once more, so Raw search reports partial coverage for about as long as a first build. After each new saved message it re-checks the whole index (about 5 minutes per 1,000 saved messages), so while saves keep arriving the full pass may not finish until saving pauses; new saves are still indexed first. Times depend on how your conversations are shaped; many long turns take longer. Until a build or re-check finishes, Raw search still returns results but reports partial coverage. Until the first full pass has finished, conversations it hasn't reached yet may be missing from results. The coverage report marks such results as partial, but assistants using the memory tool see only the results, so an empty answer then doesn't mean nothing was saved. Memories, and conversations the index already covers, are not affected and stay searchable as before.

Known limits in installers 0.6.6 and 0.6.7:
- While new turns keep arriving, indexing uses about one small index write per second and roughly 3% of one CPU core per running local MCP server.
- Histories of about 50,000 messages or more may never finish indexing; search keeps reporting partial coverage for them.
- Searches served by a reader that doesn't run index maintenance itself, such as keyword-only searches when an embedding model is configured, can keep reporting partial coverage even after indexing has finished. Their results are still returned.
- When capture resumes after being turned off, Cairn reads up to the last 4 KiB of the conversation file, and for Codex up to the first 4 KiB to find its session header; some of those bytes may have been written while capture was off. They are used only to identify the session and check the file wasn't replaced, never saved or sent.
- Newly saved conversations wait for the full index pass; installer 0.6.8 indexes them first (see above).

Going back to 0.6.5: an attested base-33 store with card lineage revision 1
(physical 53, lineage 1) that 0.6.6 opened with Raw on is refused with
`unsupported_database`; reinstall 0.6.6 to recover access. Attested lineage-0
and ordinary local stores open in 0.6.5. Captured Raw stays searchable, with
eligible excerpts readable through contextRead. Hidden conversations stay hidden
in both current and history Raw search because 0.6.5 enforces the existing
`raw_session_fences` rows. The new local tables remain intact and are ignored.
0.6.5 itself does not capture automatically, so its engine does not use the new
hide windows or fork fences for capture. Old setup leaves 0.6.6 hooks registered
with their retained engine; turn capture off with 0.6.6 before downgrading to
stop them.

A local install retains submitted captures as Raw and maintains a searchable
index. The MCP server exposes `find_memory_candidates`,
`fetch_memory_candidate_evidence`, and `read_memory_context` alongside the old
recall tools. Prefer these contextRead tools for memory reads. The default dated read
combines Memory with eligible Raw evidence; its default budget is
6,000 local tokens and 24 items. On the upgraded local engine, a default lookup of
memories, with or without cards, uses the compact form described below and returns
no Raw excerpts. If it finds no memory and no card, it returns the dated read with
them instead, unless you ever forgot or corrected a memory. A history lookup, or
`representation:'representation-v2-dated'`, always returns the dated read.

These defaults apply to the ordinary local MCP server, including the shared
background server used by eligible sessions from the same installation on Linux
as of installer 0.6.10. The first session starts that server and it exits about
30 seconds after the last session closes. Sessions using it share its indexing
work. Sessions with different server environments, such as a
different `PATH`, use separate servers. On macOS and other platforms, or for
stores under `/mnt/` or on network filesystems, each session starts its own
server. If the shared server can't start, the session automatically starts
its own server. Uninstall keeps memory data. On Linux, a full uninstall that
removes the engine first asks any running shared server for that store to stop.
Use `daemon status --local` or `daemon stop --local` through the installer.

Library `openMemoryCore({path})` keeps Raw off;
select `raw:true` for the local Raw composition and its default search lane.
Local foreground setup can select Raw-only capture with interpretation consent
false and plaintext Raw/foreground consent true. It saves Raw and advances turns
without a key or provider. Its daily model-cost cap does not apply. The previous
local engine still limits saved conversation text per person.
See [local setup and hiding rules](raw-local-journal.md).
Omission and `raw:false` both keep library construction Raw-free. Library
contextRead still requires an explicit authority configuration. These defaults
do not install a transcript hook, start capturing a conversation, or enable hosted processing.
Only messages actually submitted to capture enter Raw. The separately selected
retained-profile server is a read-only host with its own authority boundaries.

Legacy `recall()` now scans each authorized namespace newest first, using
`updated_at DESC, id ASC` on the existing `namespace_memories` index. All recall
modes use this default; there is no candidate-policy constructor option.
`QUERY_SCAN_BUDGET_MS` in `core/query-candidates.mjs` is fixed at **300 ms** per
recall call. A read set splits it evenly, rounded down, so each namespace of a
two-namespace call scans its tail for at most half; every floor still completes.
The floor reads up to 1,025 current, nondeleted, non-awaiting rows in one
statement, scoring at most 1,024. The extra row decides whether a tail is
needed. At most 1,024 such rows exhaust the scan with the ordinary statement
budget. Tail pages visit nondeleted physical rows and stop at the monotonic
budget, 20,000 total visited rows, or the end. Historical and awaiting tail
rows, and projection-rejected rows, consume the allowance without contributing text.
Recency determines traversal; literal overlap and then ID determine the best
1,024 retained candidates. Body-only recall reads no scoring receipts; source
modes still examine only the first four stable-ID receipts per eligible memory.

The first 1,024 rows, safety checks and MOC placement share one deferred read
transaction with the connection's normal busy timeout. The monotonic budget
includes acquisition and floor work. Later pages release SHARED after at most
256 rows or 25 ms (checked between rows) and use busy timeout zero, restored
synchronously after each page. BUSY at the first cheap read stops the tail.
There are no restarts: a namespace or suppression epoch change discards all
tail candidates and returns the already placed floor under its original epochs.
New tail candidates are placed in one final try-once read that rechecks those
epochs; contention or movement there also returns the floor. Existing delivery
freshness and content-safety fences still apply. Other recall reads retain the
normal connection timeout; the discovery budget is not an end-to-end recall
deadline.
`scanExhausted:false` means a budget, row cap, busy tail, epoch change or top-candidate
pruning left coverage incomplete. It is an ordinary incomplete result, with
`exhausted:false` on private map pages and the existing recall coverage values;
it adds no error, retry status or response field. Signed recall cursors bind
the visited-row count, last recency key and stop cause. Continuations replay
that exact boundary without the time budget, with the same normal-timeout
floor and try-once tail;
a busy tail or changed epoch yields `cursor_stale`.
From a source checkout, run `npm run measure:recall-recency -- --layout plain N`
(or `--layout 53`; add `--writer` for concurrent writes)
for one namespace size at a time. The writer is unpaced by default;
`--writer-pause-ms N` sets an explicit pause between write calls for comparison.
The helper prints failed samples before returning a nonzero exit code.

The table covers the previous Local engine and standalone or embedded servers.
For the confirmed 0.7.3 engine, see [keys and embeddings in installer 0.7.3](#keys-and-embeddings-in-installer-073).

| Capability | What it does | Default | Cost | Programmatic option / CLI switch |
| --- | --- | --- | --- | --- |
| Raw retention | Saves submitted capture messages through the Raw journal, with lineage and existing exclusion/forgetting controls | On in MCP and the installer; off in the library | Local plaintext on disk. The previous engine and standalone servers default to 200,000,000 bytes per person. The new local engine has no file size limit. No extra model call | MCP `raw:false` / `--no-raw` disables retention. Library callers enable it with `raw:true`; omit or use `raw:false` to disable. For a custom cap, sealing port or policy, use `rawConversations:{mode:'raw-v1',capBytes,port,readPolicy}`. `mode:'off'` disables saving while retaining management APIs. |
| Raw search | Searches retained Raw with BM25 plus semantic similarity fused by RRF when a provider is configured, using a separate derived index and canonical authorization checks | On when Raw retention is enabled; BM25 by default. Raw document and query embeddings require explicit opt-in and a provider; BM25 while vector coverage is partial | Local plaintext postings, metadata and vectors, up to 512 MiB per index; semantic queries and background Raw embedding use the shared embedding budget | `rawSearch:false` / `--no-raw-search`; omit to enable BM25. Opt into Raw embeddings with MCP `rawSemantic:true`, `--raw-semantic`, or an explicit `--context-embedder` group; an ambient key alone never enables Raw embeddings. Turning Raw off prevents new saving; existing retained data is not erased. |
| Raw maintenance | Builds and refreshes the index after captures, with bounded background work | On with Raw search; the shared daemon suspends upkeep while no session is attached | One non-overlapping quantum per second, up to 16 rows / 25 ms; existing one-second publication cadence still applies | Follows `rawSearch` / `--no-raw-search`. `close()` stops scheduling and joins work. Capture never waits for index publication. Idle captures, including SessionEnd, wait for the next attach. Catch-up for about 24 queued parts is estimated at roughly 30 seconds under favorable conditions; contention and backlog can extend it. First reads use validated publications with partial coverage while catching up, and capture age is retained; this path makes no as-of freshness claim. |
| contextRead tools | Finds candidates, refetches evidence and assembles bounded memory context | On in MCP | Local reads and tokenizer work; no language-model call | MCP option `contextRead:false` / `--no-context-read`; enable with `contextRead:'context-read-v1'` / `--context-read context-read-v1`. Core hosts supply `contextRead:{version:'context-read-v1',authority,counter,...}` to bind their own read authority. |
| Three-layer read | Returns Memory plus eligible Raw excerpts with dates | On for the default contextRead presentation | Local reads and a 6,000-token / 24-item response budget; no model call | Follows contextRead; `--no-context-read` removes the tools. There is no separate presentation CLI flag. |
| Semantic search | Adds embedding similarity to lexical candidate search | On for Memory and Card in MCP when `OPENAI_API_KEY` is configured; otherwise BM25 only. Raw requires explicit opt-in | Query and background document embedding calls. Automatic OpenAI configuration: `text-embedding-3-small`, 1,536 dimensions, up to an estimated US$1 per day per running Cairn server shared by Memory, Card and opted-in Raw, one query per connection (four server-wide for OpenAI, one for local CPU) and one maintenance request in flight; no practical automatic request ceiling | `contextSemantic:false` / `--no-context-semantic`; each read can also set `semantic:false`. Core hosts supply `contextRead.embedder` and `policy`; MCP hosts supply `contextEmbedding`. Explicit provider CLI groups override automatic settings. |
| Dated reads | Labels evidence with its event date rather than relying only on generated summaries | On for the default contextRead presentation | Local timestamp reads; no provider calls | Follows contextRead; core callers can select `representation:'representation-v2'` for the legacy undated representation. No separate CLI flag. |
| Event time | Ordinary capture keeps its receive-time fallback for missing `occurredAt`; an explicit canonical UTC instant wins | On for ordinary capture and Raw capture | Timestamp metadata only | Set message `occurredAt` to assert event time. Session range metadata separately marks missing real event time and conservatively matches any local hide window. Legacy sessions without a range row are filled from their own messages and marked conservatively unknown. |
| Ordered reconciliation | Reconciles successive captures in a caller-declared causal stream | Off | One additional model call per capture that requires reconciliation | Caller supplies `causal:{streamId,sequence}` to `capture()`; omit to disable. MCP has no causal-sequence flag or argument. |
| Relation read sources | Adds eligible one-hop relations as retrieval sources | Off | Bounded local graph reads; no extra model call during reads | Core `contextRead.sources:['relations-one-hop-v1']`; MCP `contextReadSources:['relations-one-hop-v1']` / `--context-read-sources relations-one-hop-v1`. Omit to disable. |
| MOC read sources | Uses maps of content to find evidence | Off | Bounded local organization reads; no extra model call during reads | Core `contextRead.sources:['moc-v1']`; MCP `contextReadSources:['moc-v1']` / `--context-read-sources moc-v1`. Omit to disable. Both source IDs may be selected together. |
| Old recall | Lets a model browse a catalog and rank current memories | On, available alongside contextRead | Selection/ranking model calls; needs a model provider and has its existing budgets | Core `recall()` / MCP `recall_memory`. Use the contextRead tools to avoid those recall model calls. There is no separate tool-removal switch. |
| Submitted source-qualified capture | Extracts, qualifies and files explicitly submitted messages | Off in MCP; core `capture()` remains callable | Extraction, qualification and classification model calls when configured; Raw disk retention is independent | `captureQualification:'source-bound-v1'` or `'source-bound-v2'` / `--capture-qualification source-bound-v1` or `--capture-qualification source-bound-v2`; omit to remove the MCP capture tool. |
| Staged capture evidence | Keeps bounded capture evidence for inspection and recovery | Off | Local disk, bounded 24-hour evidence retention; no extra model call for staging | `captureEvidence:'staged-v1'` / `--capture-evidence staged-v1`, requiring source-bound-v2 capture. Omit to disable new staging. `captureEvidenceAccess:'staged-v1'` / `--capture-evidence-access staged-v1` enables only management tools. |
| Proposed rationale | Adds a proposed rationale pass after source-qualified capture | Off | Additional bounded model work and stored rationale | `captureRationale:'source-bound-v1'` / `--capture-rationale source-bound-v1`, requiring source-bound-v2 capture; omit to disable. |
| Classification recovery | Inspects capture admission and explicitly classifies inspected unfiled memories | Off in MCP | Inspection is local; explicit classification calls a model | `classificationRecovery:'guarded-v1'` / `--classification-recovery guarded-v1`; omit to disable these tools. |
| Whole-source snapshot tool | Reads a bounded current-admitted source set without ranking | Off in MCP | Local reads and token counting; no provider call | Server `sourceSnapshot:'current-admitted-v1'` / `--source-snapshot current-admitted-v1`; omit to remove the tool. Core `sourceSnapshot()` remains available. |
| Legacy source-only recall presentation | Returns retained receipts instead of generated summaries in old recall | Off | Existing model-guided recall costs plus larger source responses | Server `recallContext:'source-evidence'` / `--recall-context source-evidence`; omit to disable the default. Core/per-call `contextMode:'source-evidence'` selects it for one call. |
| Session interpretation access | Reads and manages retained session interpretations and next steps | Off in MCP | Local reads; token counting for start context | `sessionEpisodesAccess:'episode-v1'` / `--session-episodes-access episode-v1`; omit to remove the tools. |
| Session interpretation generation | Interprets messages from a separately trusted producer | Off | Additional interpretation model calls and bounded retained evidence | Core `sessionEpisodes:{mode:'episode-v1',draftEveryBatches:8}` with source-bound-v2 capture and staged evidence; omit to disable. MCP `--session-episodes episode-v1` records configuration but does not install that producer. |
| Engine Cards | Builds dated topic bundles from Memory content only; never sends Raw spans or receipt excerpts to consolidation | On when the model implements `consolidate` | Bounded maintenance model calls and local Card storage | No separate generation toggle; embedded hosts control the maintenance cadence and whether their model implements `consolidate`. The Raw opt-in no longer affects bundle building. Core `maintainCards({rawSpans:true})` permits receipt excerpts only at the token counter for four-Memory chain pressure; omission or `false` excludes them. MCP enables that pressure opt-in only with `rawSemantic:true` and `contextSemantic !== false`; Raw embedding controls remain separate. See [Engine Cards](engine-cards.md). |
| Private authored Cards | Reads, drafts and organizes authored Cards with supporting sources | Off for authoring tools; eligible retained Cards can be read through authorized contextRead | Local plaintext disk and reads; no automatic model call | Server `privateCards:'local-v1'` / `--private-cards local-v1`; omit to remove authoring tools. Core hosts configure a `privateCards` authority port. Local confirmation uses its separate terminal review. |
| Method packages | Stores and reads reusable method text and bindings | Off | Local plaintext disk; no execution or model call from reading a method | Server `methodPackages:'local-v1'` / `--method-packages local-v1`; omit to disable the tools. Core hosts configure a method-package authority port. |
| Assets | Stores asset versions and reads bounded derivatives | Off | Local blobs, derivatives and processing; no automatic model call | Server `assets:'local-v1'` / `--assets local-v1`; omit to disable the tools. Core hosts configure an asset authority port. |
| Role profiles | Resolves role-bound methods and role context | Off | Local profile storage and reads; no extra read-time model call | Server `roleProfiles:'local-v1'` / `--role-profiles local-v1`, requiring method packages and contextRead with matching read sets; omit to disable. |
| Card method dependencies | Reviews authored Card dependencies on method versions | Off for authoring; existing declarations remain enforced | Local dependency records and reads; no model call | Server `privateCardCurrentDependencies:'local-v1'` / `--private-card-current-dependencies local-v1`, requiring private Cards and method packages; omit to disable authoring tools. |
| Personal reads from a project server | Expands the fixed read set to the same owner's personal namespace | Off | More eligible local data; configured semantic refresh may embed that data | `contextReadPersonal:true` / `--context-read-personal`; method reads use `methodReadPersonal:true` / `--method-read-personal`. Both require project scope; omit to keep project-only reads. |
| Local embedding model | Uses an explicitly installed local embedding pack | Off; no model is downloaded automatically | Local model disk and CPU; no embedding API charge | Use the complete `--context-embedder local` group, or supply a local `contextRead.embedder` and policy. `--no-context-semantic` disables semantic reads; see [the local model guide](local-embedder-bge-m3.md). |
| Memory decision review | Holds selected inferred decisions for explicit review | Off | Local review metadata; existing capture model work | Core `decisionReview:'required-v1'`; omit to disable new review holds. There is no MCP startup flag. |
| Attested content-safety layout | Enables the separately versioned content-safety schema and suppression facts | Off for new stores unless explicitly selected; installed protections remain enforced | Local schema/fact metadata; no provider call | Core `contentSafety:'s2h-v1'` for supported new stores; existing stores use the explicit offline safety migration. There is no default-on migration CLI flag. |
| Automatic transcript hooks | Submits selected conversation messages without an explicit MCP capture call | Off in the standalone MCP server | When separately installed: Raw disk plus configured capture model calls | No MCP flag installs hooks. Installer `setup --local` installs Raw-only hooks by default; use `--no-capture` or `config --local-capture off`. Only before upgrading can you use `config --local-capture on`. Standalone engine setup remains separate. |

Embedded `contextRead` and the read-only path accept
`representation:'memory-compact-v1'` (unadvertised, direct engine API only) with
`types:['memory']`, explicit `raw:false`, and `sources:[]` when extras are
configured. It emits whole `{date,body}` items addressed by diagnostic position
within a 6,000-token engine ceiling. In the previous local engine, the compact
candidate horizon is 64, and `budget.maxItems` defaults to 64 with a maximum
of 64. Its signed v1 snapshot is available for up to 24 selected items when
it fits the snapshot and response byte limits; selections above 24 items
return `snapshot:null`. In the upgraded local engine, `budget.maxItems`
defaults to 96 with a maximum of 96, compact channel depth stays at 64, and a
signed compact snapshot can carry up to 96 memory refs within the snapshot and
response byte limits. Installed local compact reads on the upgraded engine
default to up to 96 items within 3,000 tokens; the tool schema caps an
explicit `maxItems` at 24.
Capabilities omit this option. The MCP schema and the product engine refuse it. See
[local context reads](context-read-local.md) for diagnostics and snapshot behavior.

Card bundles use Memory content only with the Raw opt-in on or off. Without Raw
spans, the feature is slightly weaker at telling that something is no longer true.

In the previous local engine, for local Raw selections, forget/correct terminally hide every source session
whose event-time range overlaps ±30 minutes around an old receipt's creation
time, plus every real receipt-named session. This includes concurrent sessions
and can hide more than the affected memory. Permanent content-free namespace
windows also fence later arrivals; both Raw search intents enforce the fence.
Hiding anchors on when the memory was saved or corrected; the saving turn
normally has a captured message nearby. A conversation with no captured message
near that time, no range crossing the window and no named receipt is not hidden.
Use `raw delete` to remove it. This is a known limit for delayed memory saves.

The upgraded local engine hides less when the memory was saved on request: the
messages recorded from 30 minutes before to 30 minutes after it was saved or
corrected, but not the rest of their conversation, and not a message without a
recorded time. Forgetting a memory that was taken from a conversation hides that
whole conversation; correcting one does not. Windows recorded before the upgrade
keep hiding whole conversations.

If an existing attested layout cannot hold the Raw capabilities, `raw:true`
opens Memory-only and reports `raw:'unsupported_store'` in Raw search status;
contextRead diagnostics report the same Raw coverage reason. The failed Raw
attempt closes its handle and rolls back before reopening. Corrupt, foreign or
otherwise unsupported databases still fail; explicit `rawConversations`
profiles retain their existing refusal behavior. No Raw index is started for
these Memory-only stores.

Default Raw retention supports `claude-code` and `codex`; other clients capture Memory as before without retaining Raw.

Raw and its derived index are local plaintext by default, including vocabulary,
metadata and any vectors in sidecars. A custom Raw sealing port changes Raw
storage, not the plaintext nature of the local search index. Keep the database,
sidecars and backups private. Excluded, suppressed, forgotten or unauthorized
Raw must never be delivered; owner and namespace boundaries apply to both Raw
and Memory. Turning a feature off stops future work and does not erase retained
files or backups.

## Keys and embeddings in installer 0.7.3

These defaults apply after you confirm the 0.7.3 upgrade. Memory embeddings
require a key and consent recorded by running `setup --local` with
`OPENAI_API_KEY`. With that consent and the key, Cairn sends memory text to
OpenAI for embeddings when you save a memory or change its text. `recall_memory`
sends only the query for embeddings. Without a key, Cairn sends no data to OpenAI.

Card embeddings are off until you agree separately. Cairn builds cards on your
computer, each from the text of one selected saved message. Cairn sends its
title, if it has one, and up to the first 4,000 UTF-16 units of its body to
OpenAI for embeddings. The total is capped at 8,176 bytes of UTF-8 text. Cairn
masks likely secrets in card text and search queries. Masking is best-effort.
Background work can also send text from eligible cards made from messages saved
before you agreed.

After you agree, `find_memory_candidates` and `read_memory_context` send the
query to OpenAI for embeddings only if the search can use stored memory or card
vectors. They send it at most once per search, with at most one more request per
further page of `find_memory_candidates` results. The query is usually your whole
message, because the tools ask your assistant to pass it on. Your assistant also
searches before it starts work in a project, so the message in which you give it
work is sent too. You can set `semantic: false` for a keyword-only search in
either tool.

The memory, card and query requests all use `text-embedding-3-small` and share
one embedding allowance per running Cairn server. The estimated cost limit is
US$1 per day per server. The allowance resets at UTC midnight or when that
server restarts.

With a key, interactive `setup --local` asks you to agree and asks again on
later runs until you do. Press Enter to leave card embeddings off. In scripts,
use `--agree-card-embeddings` to opt in. Non-interactive setup leaves them off
until you explicitly agree. `setup --local` does not accept `--yes`. To stop
future requests after agreeing, remove `OPENAI_API_KEY` from your tools'
environment and restart them. Removing the key leaves the recorded consent in
place, and if you add the key back later, requests start again without asking.

Use `npx @cairn-ink/memory setup --local --withdraw-card-embeddings` before or
after you confirm the upgrade to delete the recorded consent. When you delete
consent for a confirmed upgrade, Cairn reports “Card-embedding consent deleted.
Cairn no longer sends text from this store to OpenAI. A request Cairn had
already started sending when you ran this command may still finish.” While
`OPENAI_API_KEY` is set, the next `setup --local` asks again, and even pressing
Enter records consent for memory text. To stop completely, also remove
`OPENAI_API_KEY` from your tools' environment and restart them.

Before you confirm, `npx @cairn-ink/memory local-cutover --abort` returns to the
previous engine and removes the upgrade, including the recorded consent. The
previous engine does not use that consent: if it can see `OPENAI_API_KEY`, it
sends memories and search text to OpenAI, so remove the key as well to stop
these requests.

When you delete consent while confirmation is pending, Cairn reports

> Card-embedding consent deleted. After you confirm the upgrade, Cairn will not
> send text from this store to OpenAI.
>
> Until then, your tools still use the previous engine, which ignores this
> setting: while your tools can see OPENAI_API_KEY, it sends memories and search
> text to OpenAI. The same applies if you run local-cutover --abort. To stop
> these requests, remove OPENAI_API_KEY from your tools' environment and restart
> them.

## Embeddings in the previous Local engine and standalone server

With `OPENAI_API_KEY` available to the Cairn MCP server, memories and search text
go to OpenAI for semantic search, up to an estimated US$1 per day per running Cairn server. Sessions
that use the same background server share its budget. Saved
conversations are sent only if you opt in with `--raw-semantic` or explicitly
configure `--context-embedder`. Raw document and query embeddings are both off
by default, with status reason `raw_semantic_not_enabled`; no Raw vectors are
pending. To keep everything on this computer, don't give the server a key.
`--no-context-semantic` only turns off embeddings (it also overrides Raw
opt-in); with a key, recall and other model features still send memory text to
OpenAI.

The embedding budget is process-local, shared by opted-in Raw document refresh,
Memory and Card refresh and query embeddings for the same provider ID and revision. It is not
persisted and resets at UTC midnight; restarting the server creates a fresh
allowance for that day. Reopening a store in the same process does not reset it. It is not an
account-wide spending cap. Automatic configuration allows up to an estimated US$1 per day per running Cairn server
and uses `Number.MAX_SAFE_INTEGER` for the request ceiling, replacing
the previous 1,000-request limit so ordinary daily capture does not exhaust a
small daily request allowance. Maintenance may use at most 90% of each configured
dollar and request cap; queries share the remainder up to 100%. Each connection
has one query slot, with four OpenAI queries server-wide by default (one for the
local CPU embedder) and a separate maintenance slot. The policy-only
`maxConcurrentQueries` ceiling accepts integers from 1 to 16; it has no CLI or
environment override. The legacy `maxConcurrent` field does not control these
query or maintenance slots. Busy slots refuse immediately. Reconnecting creates no new
spending allowance. Reservations settle against their original UTC day. Explicit provider request and dollar limits
remain supported.

At a request or dollar limit, further provider dispatch is refused with
`budget_denied`; existing data remains available through BM25. Raw semantic
search requires current vectors for every scoped row and uses BM25 during
catch-up. `getRawSearchStatus({namespace})` exposes the last search's semantic
state/reason and the embedding limits, their process scope and their shared
Memory budget. Read diagnostics identify budget refusal when query embedding
is denied. Raw and Memory can embed the same source separately; both document
calls and semantic query calls count toward the shared cap. Without a key, startup and
BM25 reads need no provider and make no embedding calls. The installer does not
copy credentials into registrations or generated files. `--check-config` makes
no provider request and does not open the database.

For a minimal keyless server:

```sh
node adapters/mcp/cli.mjs --db /absolute/private/memory.sqlite --owner local-user
```

For local reads without Raw retention or embedding calls:

```sh
node adapters/mcp/cli.mjs --db /absolute/private/memory.sqlite --owner local-user \
  --no-raw --no-context-semantic
```

See [context reads](context-read-local.md), [Raw retention](raw-local-journal.md),
and [standalone MCP](standalone-mcp.md) for the detailed API and control contracts.

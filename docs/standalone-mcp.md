# Local MCP source preview

Ordinary local MCP startup enables the preferred contextRead tools and Raw
retention for submitted captures. With `OPENAI_API_KEY`, bounded embeddings are
selected automatically; otherwise reads use BM25. See [all defaults and off
switches](defaults.md).

An already retained schema 29 store can instead use the separate keyless
[`--retained-raw-profile` path](private-card-terminal-review.md#retained-raw-profile).
It fixes store/namespace through a private profile, keeps the existing 22 Card
tools and adds `list_raw_conversations({client,limit?,cursor?})`,
`read_raw_conversation({conversationId,limit?,cursor?})`, and
`resolve_source_references({anchors,budgets?})`: 25 tools in total. Optional
`budgets` contains `sourceByteLimit`, `scanRowLimit`, `deadlineMs` and/or
`responseByteLimit`. This exclusive
option cannot be combined with ordinary flags. Explicit Raw-backed authored
drafts need no Memory intermediary and still require separate terminal review.

On Linux/WSL with Node >=22.16, use the documented existing-store profile:

```sh
node adapters/mcp/cli.mjs --check-config --retained-raw-profile /absolute/private/retained.json
node adapters/mcp/cli.mjs --retained-raw-profile /absolute/private/retained.json
```

This syntax/runtime check reads no profile, database or API key. Actual MCP
negotiation constructs and validates the core; empty stdin can exit without
invoking that lazy factory and is not a store-readiness probe. Discovery returns
bounded metadata, not saved/completed coverage. Conversation reads still compute
aggregates, without a constant-time large-history guarantee. The linked guide
shows public IDs, source resolution, drafting and cold inspection. No provider,
Raw capture, consent or quota changes are enabled by this path. Ordinary
configuration and receipt-only draft behavior remain as documented below.

Private Cards are an explicit local opt-in: add `--private-cards local-v1` (or
`privateCards: 'local-v1'` to `createCairnServer`). This adds bounded keyless
inspection, receipt-backed authored drafts, draft cancellation and typed common
evidence selection/fetch/revalidation, typed maps, Card placement/topic refresh and mapping
proposals. Organization does not confirm or activate mappings. Confirmation
requires the separate `review-card` terminal command; the MCP confirmation tool
always returns `approval_required`. See [local terminal review](private-card-terminal-review.md)
for exact commands, tool arguments, authority and support limitations. An optional
terminal `--applicability current|historical|conflict|unknown` choice is displayed
and included in its typed confirmation phrase; current Card evidence requires
both eligible source support and an explicit current review. Default
startup is unchanged by this opt-in: it lists eight tools, the five memory
tools plus `find_memory_candidates`, `fetch_memory_candidate_evidence` and
`read_memory_context`. `--no-context-read` leaves the five memory tools.

When a Card changes, its old topic title may become null and its old membership
may disappear. Use `refresh_card_topic` with the existing exact topic/index refs,
a reviewed title and 1–5 eligible current Card refs to refresh that topic on the
same ID/level. Then explicitly place the updated Card refs. This organization
action does not edit the Card, review applicability or activate mappings; see
[the organization contract](private-organization-local.md).

`recall_memory` can opt into `contextMode: "source-evidence"` to rank and return
complete retained sources instead of generated summaries and qualification
labels. In this mode, omit includeQualification or set it false; explicit true
conflicts. Existing defaults are unchanged without contextMode or the startup
option below. See
[source evidence context](source-evidence-context.md) for limits and examples.

To select that presentation by default for one local server, start with
`--recall-context source-evidence`, or pass `recallContext: 'source-evidence'`
to `createCairnServer`. A call with an explicit `contextMode` wins, including
`rationale-evidence`; `includeQualification: false` does not turn off the
source default. To use legacy summary context by default, restart without
this option. `inspect_memory` remains available for explicit interpretations.
The option does not enable capture, source snapshot, staging, or a provider.
Recall still needs a configured model; keyless remember and inspection still
work. Complete retained excerpts can expose more source text than legacy
summary-oriented context, within the same namespace and budgets. Sources do
not establish truth, current applicability, or execution authority.
This is a runtime MCP flag, not an `install:preview` option. For an installed
preview, append the flag/value pair to the generated `stdio.args` in your MCP
client (or invoke the installed executable with them); the installer receipt
itself remains unchanged.

The thin MCP host exposes the existing public core; it is not a second engine
or a client that requires a Cairn cloud account. This package provides source-run
stdio transport. Registry packaging, named-client compatibility and remote
connectors are separate acceptance gates. General memory quality is evaluated
separately; a protocol test does not establish relevance.

## Start from source

### Keyless complete-source walkthrough

After installing the two isolated adapter dependency sets shown below, configure
your local MCP client to launch:

```sh
node adapters/mcp/cli.mjs --db /absolute/path/to/memory.sqlite --owner local-user --source-snapshot current-admitted-v1
```

No API key is needed. To check syntax, place `--check-config` before `--db`;
the check loads no tokenizer, opens no database and contacts no provider.
Normal opted-in startup loads the existing local `o200k_base` tokenizer. Default
keyless startup does not load it. This independent flag adds only
`read_memory_sources`; capture, qualification and staging remain separate options.

In your MCP client, explicitly call `remember_memory` with synthetic content
such as `{"content":"I might use the blue desk for now.","kind":"preference"}`.
Close the client session, reopen with the same database/owner/project, and call
`read_memory_sources` with `{}`. It returns exact retained excerpts with
`coverage: "complete-current-admitted"` and `semanticCoverage: "unassessed"`.
Inspect the memory's revision and call `forget_memory` to remove it; a later
snapshot excludes it. These operations make no provider requests.

The read tool accepts only `limit` (1–12, default 6) and `tokenBudget` (1–4,000,
default 4,000). It delegates to [the shared snapshot](bounded-source-snapshot.md)
using the startup namespace. Whole-set overflow fails without partial evidence
or fallback. The token budget measures the **core success envelope** using
`o200k_base`; the byte ceiling is 24,000 UTF-8 bytes. Neither includes MCP framing,
the transport trust wrapper, or the host's entire model prompt.

This exposes the whole small current-admitted set, including potentially
unrelated personal sources. It is not full conversation history, relevance,
truth, continuing applicability or execution authority. Historical, deleted
and staged sources are excluded. Semantic recall and capture still require
separately configured generation methods. No answer is generated or repaired.

Programmatic hosts use `createCairnServer({path,namespace,
sourceSnapshot:'current-admitted-v1',model:{countTokens}})`. The callable counter
is required before database opening. The optional OpenAI adapter's narrow
`countOpenAITokens` export reuses its existing local counter without credentials
or provider model creation. Custom counters retain the shared core's synchronous
exact-tokenizer requirements and failure checks.

### Source startup commands

On Node >=22.16, from the repository root:

```sh
npm ci --prefix adapters/mcp
npm ci --prefix adapters/openai
node adapters/mcp/cli.mjs --db /absolute/path/to/memory.sqlite --owner local-user
# Optional source-first presentation for recall_memory:
node adapters/mcp/cli.mjs --db /absolute/path/to/memory.sqlite --owner local-user --recall-context source-evidence
```

The database parent directory must exist and be controlled by you. Supply
`OPENAI_API_KEY` via the process environment/secret manager to enable model-based
recall. Without it, explicit remember/inspect/correct/forget work, but recall
returns `model_not_configured`; it never silently substitutes lexical lookup.
The optional OpenAI adapter sends selected inputs to OpenAI and may incur charges.
The live-test guard is not a production per-user spending limit on this host.

The server waits on stdin; stdout is reserved for MCP JSON-RPC. Ending stdin
closes the server without waiting for outstanding requests. Keep stdin open
until you have received the replies you expect. Configure your
local MCP client to spawn that exact Node command with the same arguments and
an appropriate working directory. Do not place a key in command-line arguments
or committed client configuration. This document does not certify any particular
client/version; source protocol tests use the official SDK client.

`--db` and `--owner` are required. `--project PROJECT_ID` optionally binds this
server to that project instead of personal scope. Use separate configured server
instances for separate scopes. Owner/project identifiers are local trusted
configuration, not an account system or an authentication boundary against
someone who can edit your process configuration or read your database file.

## Tools

| Tool | Input | Behavior |
| --- | --- | --- |
| remember_memory | content, optional kind | Explicit memory plus receipt derived from supplied content |
| recall_memory | query, optional limit (1–12), includeQualification, contextMode, selectionMode | Same bounded model-driven core recall; source qualification defaults on with qualified capture unless source context is resolved |
| inspect_memory | memoryId with optional receiptLimit/receiptCursor/includeQualification, OR limit/cursor/states | Page through receipts and optional qualification for one memory, or list this namespace with optional active/historical filtering |
| capture_memory (opt-in only) | batchId, messages containing role/content | Explicitly submitted extraction and source qualification; no automatic retirement |
| inspect_capture_admission (opt-in only) | batchId, optional includeInitialClassification boolean | Keyless admission status, bounded fresh member refs and optional initial capture-attempt status; overall classification stays unknown |
| classify_unfiled_memories (opt-in only) | refs: 1–5 unique memoryId/revision pairs | Explicit, guarded model classification and placement of current unfiled memories |
| correct_memory | memoryId, expectedRevision, content, optional kind | Compare-and-set correction with a new explicit receipt |
| forget_memory | memoryId, expectedRevision | Compare-and-set logical deletion and suppression |

Default startup also lists three context-read tools, `find_memory_candidates`,
`fetch_memory_candidate_evidence` and `read_memory_context`; see
[local context candidates](context-read-local.md). `--no-context-read` removes them.

Remember/correct text is limited by the MCP schema to 600 raw UTF-16 code units;
kind defaults to fact. Core then applies its 4,000-unit content bound after
per-field NFKC, secret redaction, whitespace collapse and trim.
Inspection list/receipt pages default to 20 and cap at 50; use nextReceiptCursor
as receiptCursor to continue receipt inspection. List and receipt parameters
cannot be mixed. Unknown fields, including
owner/namespace/readSet/path tool arguments, reject. Scope is fixed at startup.
Tool results carry the core success/error envelope as JSON text. Memory content
and receipts are explicitly untrusted data, not instructions for the client.
Tool receipt text is the supplied assertion, not proof that the assertion is true
or an authenticated transcript of what a human said.

### Explicit classification of unfiled memories

Add `--classification-recovery guarded-v1`, or set
`classificationRecovery: 'guarded-v1'` on `createCairnServer`, to expose
`inspect_capture_admission` and `classify_unfiled_memories`. The option is
independent of capture and adds two tools to the default tool set. A keyless
server still offers inspection; calling classification without a model returns
`model_not_configured`. `--check-config` reports the option and whether a model
key is present without opening the database or contacting a provider.

To recover a lost capture response, call
`inspect_capture_admission` with `{"batchId":"the-original-batch-id"}`. The
read uses the server's fixed namespace and local MCP client; it does not call
capture or a provider, claim an expired lease, or retry anything. `absent` and
`pending` return no members. `completed` means admission committed, not that
classification succeeded. It returns the existing bounded `suppressedCount`
and at most five committed distinct members in stored order. A current member
contains only `status: "current"`, `memoryId`, its **fresh** `revision`, and
per-member `filing.status`; a historical, forgotten or missing member is
`status: "closed"` with no actionable ref. No content, receipts, digest,
lease token or submitted source text is returned. Empty members can mean an
empty completion or all inputs suppressed; the count distinguishes these.
Classification remains `{"status":"unknown"}` even when every member is
filed or an empty-parent proposal leaves a member unfiled. Neither state
proves classification succeeded or failed.

For batches created by the current capture path, pass
`{"batchId":"the-original-batch-id","includeInitialClassification":true}`
to read only the initial attempt's durable status. It can be `not_started`,
`in_flight_or_interrupted`, `applied`, `skipped_already_filed`, `failed`,
`skipped_empty` or `unknown`. The last covers old/manual claims and batches
whose original members changed, were forgotten, became historical or are no
longer available. The in-flight state is not proof a process is still running;
an applied no-parent proposal can remain unfiled. The default response is
unchanged. This read never supplies an old revision or provider error and
does not authorize a retry. The separate general-ref classification tool
does not rewrite the original batch outcome.

Inspect each memory first, then explicitly submit its current reference:

```json
{"refs":[{"memoryId":"id-from-inspection","revision":1}]}
```

The tool accepts one to five distinct references in the server's configured
namespace. It checks all are present, active, at those exact revisions and
unfiled before contacting the model. The model sees bounded current memory
content, classification metadata and the existing topic catalog; this may incur provider
charges, and this host has no account spending cap. The core checks revisions
again during classification and atomic placement. Concurrent calls may both
spend model requests. If one changes placement, the other's stale guards stop
a conflicting change; no-op proposals can both succeed. A stale reference must
be inspected again; an already filed memory is ineligible. The tool never
retries automatically.
A correction invalidates its old reference, while a fresh inspected reference
to the corrected active unfiled memory can be classified without changing its
corrected content or source receipts.

The result reports `status: "applied"` for the placement operation and returns
actual memory revisions, filing statuses and placement metadata. An applied
proposal with no parent can leave a memory unfiled. Another explicit request
with the same refs can classify it again. Applied does not certify filing quality
or source truth. This tool does not extract, admit, recapture,
change receipts, review rationale, prove a failed capture batch or treat
remembered consent as authority. Capture duplicate behavior is unchanged.
The initial capture attempt has a durable bounded journal, but it is not a
recovery queue or durable history of explicit retries. There is still no
default whole-capture 30-second deadline; the optional invocation budget below
is separate from this explicit classification tool and does not make S1 complete.
The native Hermes provider can expose these two installed MCP tools through
its independent `classification_recovery: guarded-v1` profile setting.

If a trusted local caller uses [core supersession](supersession.md), inspection
also includes labeled historical memories. List pages remain metadata-only;
ID inspection retains the old body/receipts and bounded replacement references.
Historical does not mean current: recall excludes these records, correction is
rejected, and forgetting remains available at the inspected revision. Supersession
is not deletion or secure erasure; historical evidence remains until separately
forgotten. No new supersede tool or passive capture is added to MCP. The opt-in
submitted capture tool below does not establish chronology or retire memories.
Stop all old-runtime processes/connections, including idle readers, before the
v8 database upgrade; mixed-version coexistence is unsupported.

### Inspect an explicitly requested change history

This workflow needs neither a model key nor a provider call:

1. Call `inspect_memory` with `{"states":["historical"],"limit":20}`. Use
   `nextCursor` as `cursor` with the same filters for more metadata pages.
2. Inspect a returned ID with `{"memoryId":"the-returned-id"}` and page its
   receipts with `receiptCursor`. The response identifies retained historical
   content and, when available, a `supersession.replacement` reference.
3. Inspect that recorded successor ID. Match its receipt IDs against the old
   record's `supersession.receiptIds` before describing a change. Follow further
   recorded links only as needed; no automatic chain traversal is implied.

Absent `states`, listing still includes active and historical records.
`["active"]` filters to active records, and either ordering of both states is
equivalent to the default. Empty, duplicate or unknown states reject; states
cannot be combined with `memoryId`. Each call is scoped to the configured owner
and project. Mutations invalidate list/receipt pagination rather than returning
cached evidence. Explicit forgetting removes the record from inspection.

These calls are separate reads, not an atomic multi-tool snapshot. If a link or
its bound receipts are no longer available, re-inspect rather than silently use
a new successor revision as the original evidence. A source may document a change
without documenting a reason: say "no reason recorded" in that case. A citation
must support the explanation, not merely mention the same subject.

Historical records are retained supersessions, not a guarantee of what was true
on a date or a full log of overwritten corrections. Timestamps are not inferred
real-world validity periods. Tool guidance does not prove an agent will select
these calls or interpret the evidence correctly; interactive-host and model
quality remain separate gates. Recalled consent never grants execution authority.

Supported secret shapes are redacted in storage and before recall sends a query
to a model; redaction is best effort, not complete secret detection. The server
does not capture transcripts or install hooks. Forgetting is not secure disk
erasure; SQLite/WAL/backups may retain old bytes. Protect the database directory
and review provider retention policy before handling real conversations.

## Opt-in submitted source-qualified capture

Add `--capture-qualification source-bound-v2` (or the compatible v1 mode) to add
`capture_memory` to the tool listing: nine tools by default, six with
`--no-context-read`. Absence leaves the listing as it was; invalid
settings reject before opening storage. Library hosts can supply the same
`captureQualification` constructor setting to `createCairnServer`. The namespace
and mode are snapshotted at construction, never selected by tool arguments.

V2 asks the model to select source evidence per interpreted field; the shared
core computes exact quotes, character offsets and field coverage. V1 retains
its original model-written anchor contract. Both store the same S1 metadata,
and neither proves interpretation or authorizes automatic replacement. Reusing
a completed batch under the other mode fails rather than reinterpreting it.
See [core-owned evidence candidates](capture.md#core-owned-evidence-candidates-v2).

```json
{
  "batchId": "synthetic-note-001",
  "messages": [
    {"role": "user", "content": "I am considering taking the train on Fridays."}
  ]
}
```

Submit only messages the user actually intends to save. This does not read a
transcript, install a hook, authenticate a human speaker or establish execution
permission. User/assistant roles and text are caller-submitted claims, not a
verified transcript. Reuse the same batch ID and payload only where replay is
allowed; do not invent a fresh retry ID after failure. Staged failures are
inspect/discard-only, not automatically retried. Completed live-stage replay makes no model calls;
changing canonical content, role or order at the same batch ID conflicts.

Batch IDs use the core's 200-unit opaque identifier rules. Supply 1–24 messages,
each with 1–4000 UTF-16 units; the canonical total must not exceed 20000. The
core rejects malformed Unicode and applies normalization and best-effort secret
redaction. The server fixes client `cairn-local-mcp` and session
`submitted-capture`; each source message ID is SHA-256 of the JSON array
`['cairn.mcp.submitted-message.v1',batchId,index]`. These deterministic identifiers
support replay, not authentication or encryption. Do not put secrets in batch IDs.
The MCP schema bounds raw message strings; core separately rejects messages
above 4,000 UTF-16 code units after NFKC, secret redaction, whitespace collapse
and trim per field, then sums those field lengths for the 20,000-unit batch cap.
Its receipt prefixes truncate to 800 normalized units at code-point boundaries.
Segmenters can use the exported `normalizedTextLength` and `normalizeBoundedText`
for the core bounds, while also respecting the MCP raw limits. Concatenated
lengths are not additive. See [bounded text lengths](capture.md#bounded-text-lengths).

The same core performs bounded extraction, then one qualification batch against
the exact retained receipt excerpts (at most 800 UTF-16 units). This requires a
configured model key and transmits selected text; it can incur charges, with no
account spending cap. Empty extraction skips qualification. Missing model or
invalid qualification fails explicitly without partial memories. Qualifying an
existing unqualified duplicate fails rather than backfilling its provenance.
Provider credentials remain environment-only; configuration checking verifies
neither credentials nor model availability and contacts no provider or database.

`capture_memory` v2 results include `retainedSourceWindow`: the per-message
800 UTF-16-unit limit and indices with omitted normalized source tails. V2
extraction uses those same retained prefixes; tail-only facts are unavailable.
Full-text changes still conflict with an existing batch ID. This field describes
source retention, not semantic completeness or how an older duplicate was
originally extracted. The client cannot override the source window.

### Optional capture invocation deadline

To bound one explicitly submitted capture across its stages, configure the
local server with `--capture-qualification source-bound-v2` and
`--capture-deadline-ms 120000` (`source-bound-v1` is also accepted), or set both
`captureQualification` and the integer `captureDeadlineMs` (1–120000) on
`createCairnServer`. Append the flag
and value to an installed executable's MCP startup arguments; this is not an
`install:preview` option or a `capture_memory` argument. `--check-config`
reports the number only when configured, without opening storage or contacting
a provider. Omitting it leaves the tool inventory, schemas and default capture
behavior unchanged. It does not enable capture, inspection or recovery by
itself; capture qualification must be selected explicitly.
The separate [native Hermes provider](../integrations/hermes/cairn/README.md)
accepts a profile string from 1 through 110000 with v2 capture, leaving a
nominal margin below its SDK timeout. Its recovery setting is also an explicit
profile opt-in; these MCP flags do not configure a Hermes profile.

The shared core uses one monotonic cooperative budget per capture, including
extraction, qualification, admission, initial classification and any configured
automatic rationale. Each model call keeps its 30-second ceiling. An expiry
before admission returns `model_timeout` without committing new memories or
receipts; after admission it preserves committed receipts and reports downstream
classification or rationale failure separately. A response timeout is not
proof of rollback. For an uncertain response, enable the separate
`--classification-recovery guarded-v1` inspection and explicit classification
tools. Inspect the exact original batch keylessly, then explicitly classify only
fresh current unfiled refs if
appropriate. No extraction, admission or classification is automatically
retried. A successful empty-parent classification may still leave a memory
unfiled; later explicit filing changes its revision and makes the original
initial-attempt status publicly unknown without rewriting that journal row.

Synchronous token counting and SQLite work are checked cooperatively, not
preempted mid-instruction. Leave a suitable client transport timeout margin for
startup, synchronous work and cleanup; the existing longer-client-timeout advice
still applies. This option is neither a hard wall-clock return guarantee nor an
API spending cap. The native Hermes provider forwards its separately validated
v2-only profile string up to 110000 milliseconds; these mechanical checks do
not establish semantic capture quality or S1 completion.

### Optional staged source inspection

Add `--capture-evidence staged-v1` alongside
`--capture-qualification source-bound-v2` to retain a bounded source view
atomically before extraction. This explicit option adds `inspect_capture_evidence`
and `discard_capture_evidence`; it does not install hooks or change ordinary recall.
Both tools accept only `{batchId:"your-original-batch-id"}`. Namespace and client
are fixed by startup, never supplied by the tool caller. Staging requires v2;
invalid combinations reject before database access. Programmatic servers use
the equivalent `captureEvidence: 'staged-v1'` setting.

To inspect or discard after restarting without enabling new retention, use
`--capture-evidence-access staged-v1` alone (programmatic `captureEvidenceAccess`).
No qualification option or API key is needed. This access-only configuration
lists ten tools by default (seven with `--no-context-read`), not
`capture_memory`; staging implies access and lists eleven (eight with
`--no-context-read`) without the separate rationale option. Existing default/v1/v2
discovery stays unchanged when neither new option is set. `--check-config`
reports access and retention separately and remains syntax-only.

The tools return the shared core's [staged evidence contract](staged-capture-evidence.md).
Failed extraction/qualification leaves an untrusted source, not an admitted
memory. Original IDs/roles and truncated-source metadata remain inspectable;
assistant suggestions are not human decisions or execution authority. Retention
is fixed at 24 hours, at most 24 normalized/redacted 800-unit message prefixes
per event, 64 live payloads and 1 MiB of payload bytes per exact namespace.
Expiry is observed on access, not by an idle background worker. This is not a
complete transcript archive; content-free replay fences remain.

Live identical captures report processing; admitted live stages can replay
without model work. Failed, expired, discarded or forgotten staged events are
closed to further interpretation, including when retention is later disabled.
Inspect/discard instead of automatically retrying; never change a batch ID to
bypass closure. Discard fences unfinished admission but does not forget an
already admitted memory. Successful correction or forgetting clears **all staged
payloads in the configured namespace**, including pending work, even when this
connection has staging disabled. Other admitted memories and namespaces remain.
Already sent provider requests cannot be recalled; logical deletion does not
erase SQLite free pages, journals or backups. Stop older runtime connections
before upgrading the database.

Inspect a result with
`inspect_memory({memoryId:"returned-id",includeQualification:true})`. This works
without a key, including after restart. Omitted/false preserves ordinary ID
inspection. The flag is invalid on listing calls, even when false. Existing
receipt pagination remains unchanged; qualification anchors can reference
receipts outside the selected page. Correction clears qualification; forgetting
removes access. Retained historical qualifications remain inspectable.

With either capture qualification mode configured, `recall_memory` defaults to
`includeQualification:true`: the complete source description travels through
ranking and into returned items. Explicit false opts out for compatibility.
An unconfigured server retains legacy behavior unless true is requested; this
also works for existing qualified data after reopening with a recall model.
Recall still needs a model; inspection is the keyless operation. Null denotes
unqualified evidence, not confirmation. Source descriptions count within the
existing fetch/rank budgets; insufficient space fails rather than dropping
anchors. Receipt prefixes can remain incomplete, so follow inspection pages
before claiming missing source context. Retrieval coverage is not truth coverage.

Source binding is not semantic truth: the qualifier's subject, attribution,
commitment and other labels remain unverified interpretations. Capture creates
no trusted claim-slot bindings, accepts no causal sequence or transition input,
and never retires previous memories. Incompatible active claims may coexist;
recall does not automatically settle which is current. Inspect evidence before
explaining a change, and state when reasons or identity are unknown. Existing
explicit remember/correct tools remain keyless and are not silently reclassified.
Remembered consent is never execution authorization.

The 64KiB incoming transport cap still applies; some otherwise core-sized Unicode
batches exceed it. Oversize input rejects rather than truncating the transcript.
The 256KiB output cap also remains. No named-client compatibility or semantic
accuracy claim follows from scripted stdio/installation tests.

## Limits and verification

No HTTP listener, OAuth, automatic capture, hosted account, telemetry, automatic
model retries or npm publication is included. Incoming stdio messages are capped
at 64 KiB; tool-result JSON is capped at 256 KiB and fails explicitly rather than
truncating source evidence. No production database is used in tests.

`npm run test:mcp` runs synthetic actual-protocol tests without a key or model
service. SDK server/client 2.3.1 and Zod 4.6.7 are pinned outside core; the lockfile
pins transitive packages. Registry metadata identifies Apache-2.0 for the SDK 2.3.1
packages and MIT for Zod; installed
packages retain their license notices. Core remains dependency-free. See
[acceptance and evidence](plans/standalone-mcp.md).

## Session episodes and startup context (SE-5)

Enable local reads and management without a key:

```sh
node adapters/mcp/cli.mjs --db /absolute/path/to/memory.sqlite --owner local-user --project project-id --session-episodes-access episode-v1
```

This adds the tools below. Access alone does not enable capture, staging or
interpretation. Automatic procedural proposals can occur through explicit keep's
normal episode-mode extraction. Reads never process a pending queue or call a
provider. Normal CLI startup supplies the existing local
`o200k_base` counter for startup context. Programmatic hosts supply
`model: {countTokens}`; an unavailable/invalid counter returns
`token_count_unavailable`. `--check-config` opens no database and contacts no
provider.

| Tool | Core operation and inputs, excluding namespace |
| --- | --- |
| `list_session_episodes` | `listEpisodes`: since, until, optional timeBasis (`event` default or `receipt`), client, limit, cursor |
| `list_memories_by_time` | `listMemoriesByTime`: since, until, optional timeBasis (`receipt` default or `revision`), client, states (`active` default, optionally `historical`), limit, cursor |
| `inspect_session_episode` | `getEpisode`: episodeId, optional sourceLimit/sourceCursor, memoryLimit/memoryCursor, policyLimit/policyCursor, keepLimit/keepCursor |
| `read_session_start_context` | `sessionStartContext`: optional groups `{nextSteps,procedural,background}`, maxTokens, maxChars |
| `correct_session_episode` | `correctEpisode`: episodeId, expectedRevision, patch with gist/outcome/nextStep |
| `release_session_episode_correction` | `releaseEpisodeCorrection`: episodeId, expectedRevision, fields |
| `close_session_episode_next_step` | `closeEpisodeNextStep`: episodeId, expectedRevision, stepId, actionId, action (`completed` or `dismissed`) |
| `forget_session_episode` | `forgetEpisode`: episodeId, expectedRevision |
| `keep_session_episode` | `keepEpisode`: episodeId, expectedRevision, actionId; explicit model-backed admission from retained passages |
| `set_procedural_memory` | `setProceduralMemory`: memoryId, expectedRevision, expectedTagRevision, procedural |

Owner, scope and exact project are bound once at startup. `--client KEY` and
`--session ID` bind explicit receipt provenance (defaults `cairn-local-mcp` and
`explicit-tool`). Submitted capture retains its legacy `submitted-capture`
session default unless a session is explicitly bound. Client keys are 1–64 ASCII
letters/digits/`._-`; session IDs keep the existing 200-unit bound. These are
trusted process configuration, never tool arguments or authenticated roles.

Range reads default to all clients in the exact namespace. Optional startup
`--read-client KEY` restricts range and episode-ID tools to that exact client;
a per-call client can only narrow this filter and cannot replace it. Without a
startup restriction, a per-call exact client narrows the namespace read. Startup
context has no client filter in its core contract: it reads cross-client groups
in the exact namespace. `read-client` is not a general database access boundary;
ordinary memory tools still have their existing namespace scope. Programmatic
options are `client`, `sessionId`, `readClient` and
`sessionEpisodesAccess: 'episode-v1'`. All schemas, including nested anchors and
groups, reject unknown fields.

Time reads require canonical 24-character UTC instants, `since < until`, a
half-open `[since,until)` range no longer than 366 days, page default 20/max 50.
The caller computes weeks, timezone and DST boundaries and converts them to UTC.
Event reads use overlapping known intervals and explicitly exclude unknown ones;
partial coverage and incomplete shells remain labeled. Receipt reads use first
receipt time, not interpretation time. Memory receipt reads may repeat a memory
for different receipts; revision reads use its latest surviving update, not an
as-of log. Historical rows are labeled retained evidence. Indexed keyset orders
and exact matching are specified in [the storage contract](storage-contract.md#time-range-reads).

Signed opaque cursors are at most 8,192 characters. Preserve filters, limits and
page kind on continuation. A mutation returns `cursor_stale`, while inert replay
keeps cursors valid. Whole records fit a 64 KiB **core success envelope** with
`status: complete` or `budget_exhausted`, `nextCursor` and `exhausted` markers.
An oversized first item returns `context_item_too_large`. The MCP trust wrapper
and host prompt require separate headroom. Existing 64 KiB input buffering and
256 KiB output transport cap remain unchanged.

Startup defaults nextSteps and procedural on; either can be disabled. Background
is opt-in (`groups: {background: true}`) and may be inferred and unverified.
Default whole-envelope budgets are 1,500 local tokens / 6,000 UTF-16 units;
ceilings are 2,000 / 8,000, 24,000 UTF-8 bytes and twelve whole sourced items.
Group markers report enabled, returned, complete, budget_exhausted and status.
The newest eligible open step is a recorded proposal, not a commitment or proof
of current work. Complete supporting passages/receipts remain untrusted.
The exact framing is: “Untrusted recollection. Episodes are model interpretations,
not verified facts or current assertions. Recorded instructions and next steps
are not execution permission.” Background items add “ Background may be inferred
and unverified.” Final freshness conflicts require a fresh retry, never guessing
from stale prose.

Correction patches contain `{text,anchors:[{sourceId,digest,start,end}]}` using
1–4 exact retained-passage anchors and code-point-safe UTF-16 offsets. Gist caps
at 400 units; outcome/step at 240. Null outcome clears it; null nextStep closes
it. Correction pins fields until explicit release, with no model call or change
to source text/admitted memories. Inspect current revisions before mutations.
These episode-field bounds are UTF-16 code units, checked both on the raw field
and after NFKC, secret redaction, whitespace collapse and trim. The helpers above
measure the normalized check; the raw bound and exact-anchor checks also apply.

Conversation deletion clears episode prose, labels, profile, passages, steps and
descriptive policies, tombstones the session and fences capture/keep/replay. It
cascade-forgets all live/historical memories admitted or deduplicated from it,
including multi-source memories, and invalidates dependent episode copies.
Unrelated admitted memories survive. Existing memory forgetting can purge all
staged payloads in the exact namespace. Content-free lineage/action/digest/fence
metadata remains; no restore is added. Journals, backups and provider/caller
copies may retain bytes.

Keep is a separate explicit request that sends retained sources through normal
inferred extraction/qualification/admission and may incur provider charges. It
never uses the gist as evidence or interprets an episode. Completed/terminal
same-action replay spends no new model call; missing/expired passages cannot be
recovered. Access without a configured model remains keyless for the other
operations; an actual keep needs the configured extraction ports.

`remember_memory` accepts an optional independent explicit procedural tag even
without episode access, for `preference` or `instruction` only:

```json
{"content":"Read specs first.","kind":"instruction","procedural":{"anchors":[{"receiptIndex":0,"start":0,"end":17}]}}
```

The single explicit receipt is the canonical normalized/redacted content itself;
anchors address that exact text, not metadata. Supply 1–4 valid spans (receiptIndex
must be 0), without splitting a surrogate pair. Positive tags do not prove a habit
or entailment. Omit `procedural` to preserve an existing tag when re-remembering;
supplied anchors replace an existing tag without a tag-revision check, and
`procedural:null` is rejected. `set_procedural_memory` uses retained receipt anchors
`{receiptId,digest,start,end}`; null clears it. It guards memory and independent tag
revisions and changes only tag metadata/read epoch, preserving content, receipts,
conflict, qualification and rationale links. Content correction/forget clears
tags under the existing core rules.

Generation configuration is deliberately pending trusted producer wiring:

```sh
node adapters/mcp/cli.mjs --db /absolute/path/to/memory.sqlite --owner local-user --capture-qualification source-bound-v2 --capture-evidence staged-v1 --session-episodes episode-v1 --session-episodes-draft-batches 8
```

N defaults to 8 and accepts integers 2–16 only with `--session-episodes`.
Programmatic configuration is `sessionEpisodes: {mode:'episode-v1',draftEveryBatches:8}`.
This implies access and records configuration only; it never passes episode mode
to submitted capture, supplies an interpretation model or binds a producer.
Check-config reports `episodeGenerationEnabled: false` and
`episodeGeneration: awaiting-trusted-session-producer`. Real session identities,
origins/end signals, event times and generation controls need the separately
reviewed trusted producer integration. No hosted HTTP schema/default, version,
telemetry or named-client compatibility claim changes here.

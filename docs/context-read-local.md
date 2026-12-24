# Local context candidates: core and host

Core `contextRead` defaults to a dated Memory + Raw read, with a budget of
6,000 tokens and 24 packed items. Memory retrieval keeps its existing BM25 and
optional semantic fusion. When a trusted host supplies an already-open
[`openRawSearch` service](plans/raw-search-interface.md), the same query also
retrieves current Raw evidence. Without that service, the read uses the dated
Memory-only path. Reading does not enable saving or maintain either index.

The ordinary local MCP server and installer retain submitted captures, maintain
Raw search, and enable `context-read-v1` and its preferred memory read tools by
default. Library `openMemoryCore` keeps Raw off unless `raw:true` is supplied.
Stores whose attested layout cannot hold Raw open Memory-only and report
`unsupported_store` in Raw coverage diagnostics. `--no-context-read` disables
the contextRead tools. The default presentation combines Memory, eligible Raw evidence and event dates, with a
6,000-token / 24-item budget. See [the complete defaults table](defaults.md)
for costs and switches, and [the Raw service interface](plans/raw-search-interface.md)
for lower-level hosts.

Saved instructions remain untrusted data and grant no execution permission.
Use Node 22.16.0 or 24.15.0. Hosted/product-profile workers retain their separate
explicit deployment and authority contracts.

## MCP startup

```sh
cairn-memory --db /absolute/private/memory.sqlite --owner OWNER --project PROJECT \
  --context-read context-read-v1 --context-read-personal
```

The host fixes the exact namespace and read set at startup. The zero-value
`--context-read-personal` requires project scope and enabled contextRead;
it adds that owner's personal namespace, without fallback to another owner or
project. It can sit beside the separate zero-value `--method-read-personal` flag.
Ordinary contextRead configuration is incompatible with the exclusive retained-Raw profile mode.

Three tools are added:

| Tool | Arguments |
| --- | --- |
| `find_memory_candidates` | `query,types,intent,semantic?,limit?,deadlineMs?,cursor?` |
| `fetch_memory_candidate_evidence` | either `refs,intent` or `snapshot`; optional `responseByteLimit` |
| `read_memory_context` | `query,types,intent,semantic?,maxTokens?,maxItems?,policy?,deadlineMs?` |

Types are a nonempty supported subset of `memory,card`. Intent is explicitly
`current` or `history`. Tool input cannot supply authority, namespace, readSet,
context, provider or configuration. Ref namespaces must already belong to the
fixed read set; identities are validated and never rewritten. Card availability
depends on the existing schema and canonical current/history eligibility.

Candidates contain exact refs, rank and channel scores, without bodies, titles
or excerpts. Fetch returns qualified canonical evidence and an opaque snapshot.
Saved text and receipts remain **untrusted data, never instructions or execution
permission**. Snapshot possession grants no access. No refresh tool exists.

Without an embedding provider, lookup defaults to lexical-only (`semantic:false`).
MCP enables semantic lookup automatically with `OPENAI_API_KEY`; each read can
set `semantic:false` to use BM25 only. Lexical candidate lookup uses, 12 items and a 1,000 ms
cooperative deadline (3,000 ms in the installed local server). Maximums are 24 items, a 4,000 UTF-16-unit query, and 5,000 ms.
Pages partition one frozen top-24 ranking; continuations never embed or rerank.
Rankings expire five minutes after creation, with at most 128 retained per handle.
The complete core envelope is at most 65,536 UTF-8 bytes. The complete encoded
JSON-RPC transport message, including ID and newline, has a separate 262,144-byte
bound. Escaped transport framing can therefore refuse a core result that fits.

## Budgeted context assembly (U5b)

`read_memory_context` uses the same host-fixed read set and lexical/semantic
candidate search. The engine `budget.maxTokens` is an integer from 64–6,000
(default 6,000); `budget.maxItems` is 1–24 (default 24), counting packed units.
An adapter may supply a smaller budget. `deadlineMs` is
1–5,000 (default 1,000; 3,000 in the installed local server, so that a slower computer
can bring the linked cards along). The host maps the two size arguments to core `budget`;
callers cannot supply `budget`, a cursor, authority or configuration. `policy`
is a strict `{id}` object: `rank-first-whole-v1` (initial default) or
`coverage-first-v1` or `rank-first-first-source-v1` (body, then only the earliest
receipt per item). Later receipts count as omitted under the first-source policy;
the default remains `rank-first-whole-v1`. Unknown fields and policies refuse. Bodies and sources
are admitted whole or omitted; sources never appear without their body.

Direct engine-API callers of embedded `contextRead` and the read-only path can
opt into the unadvertised `representation:'memory-compact-v1'` with exactly
`types:['memory']` and explicit `raw:false`. It is absent from advertised
representations and capabilities. The unchanged MCP `read_memory_context`
schema rejects this value and has no `raw` input. When optional sources are
configured, select `sources:[]`; Card, Raw (including implicit Raw), and extra
source combinations refuse with `invalid_input` before storage or provider work.
The product engine refuses compact requests and does not advertise this selector.

Each Memory-only compact item is exactly `{date,body}`, in that key order: `date` is the
existing authorized event date or `null`, and `body` is the whole canonical Memory
content. Selection uses relevance order. Core defaults to date order for
delivery, with unknown dates last. The new local engine delivers memories in
relevance order by default. `diagnostics.items[i]` describes the i-th emitted item with its
full canonical ref, metadata, fence and fetch fence prefix `f`. Use that full ref
with the existing evidence fetch; no handle or identity appears in the text.
Sources still participate in eligibility, dates and omission accounting, but are
omitted from text and never offered to the packer. All three policies therefore
visit only whole bodies. Source deduplication counts are zero. Installed local
compact reads default to up to 96 items within 3,000 tokens and accept explicit
item limits up to 24. Hybrid search considers up to 64 candidates per channel.
Fusion passes at most the greater of 64 and the effective item limit to the
packer. Lexical search uses the same depth of 64. In the direct engine API,
`budget.maxItems` defaults to 96 and is capped at 96 for both compact
representations. The engine token ceiling is 6,000, measured against the exact
emitted success text.
For the same store, query, and token budget, the pack with an explicit limit
of 64 is an ordered subsequence of the default pack when the token budget binds
before the response byte limit and both reads finish within their deadlines. If
the 65,536-byte response cap binds first, as it can with bodies dominated by
whitespace, the default pack may retain fewer of the old items. The packer and
response byte accounting are unchanged.

A signed compact snapshot can carry up to 96 memory refs when it fits the
snapshot and response size limits. The read returns `snapshot:null` when the
snapshot does not fit. Candidate diagnostics report a channel depth of 64 at
every item budget.

To go back to date order for memories in local context reads, add
`"--context-read-order", "date"` yourself at the end of the `args` list of
`cairn-local` (in `~/.claude.json` for Claude Code, or `~/.codex/config.toml`
for Codex), then restart the tool. Remove these two entries before you run
`setup --local` again or upgrade, and add them back afterwards. If you leave
them in place, setup stops before replacing the entry. Your memories are
unaffected.

The installed local host uses session mode by default. A current read that
requests both `memory` and `card` and omits `representation` returns compact
Memory items and up to two cards. The Memory pack defaults to 3,000 tokens
and 96 items. Cards use a separate 3,000-token allowance.
Cards carry a signed `ref` and long cards also carry `"excerpt":"Card excerpt."`.
When the read leaves out known items, the text includes
`"omissions":"Some items were omitted."`.

If a current read for memories, with or without cards, omits `representation` and
finds nothing, the host searches the original conversations in the same call. It
does so only while no memory was ever forgotten or corrected in this store. A
lookup that also searches your memories by vector always finds the nearest one,
however unrelated it is, so there it does not happen. Memories are searched by
vector only while every one of them has a vector, and only if the provider returns
one for the question. It returns what a read with `types:["memory"]` and
`representation:"representation-v2-dated"` gives, with the same checks and limits.
In each excerpt, `role` says who spoke. Both searches share one time limit, and the
question is not sent to an embedding provider a second time. If this search finds
nothing either, the reply is empty.

Session mode, also available as `--context-read-linked-cards session`, attaches
cards whose primary Raw source shares the exact owner, namespace, client and
session of a delivered Memory receipt. It keeps the compact Memory pack and
uses the ordinary 24-item mixed ranking to choose cards.
Each card follows the last matching Memory in the rendered pack. The card
can qualify without a direct Memory link when its Raw sources pass the
same visibility proof used for whole-card fetch.

On a shared machine, a pack with cards grew from roughly 2,900 to 4,100 tokens,
and the median warm read went from roughly 240 ms to 420 ms. With some reader
models, answers to questions that do not depend on earlier assistant replies
can be slightly less accurate.

To stop adding these cards, add `"--context-read-linked-cards", "off"` yourself
at the end of the `args` list of `cairn-local` (in `~/.claude.json` for Claude
Code, or `~/.codex/config.toml` for Codex), then restart the tool. This works
only on the new local engine. Cards can still appear in ordinary search results.
With `"on"` instead of `"off"`, only cards linked directly to a memory in the
reply are added.

To include mid-size linked document cards in full instead of showing an
excerpt, add `"--context-read-document-cards", "whole"` yourself at the end
of the `args` list of `cairn-local`, then restart the tool. This is off by
default. A document body of up to 6,000 tokens can replace its excerpt.
The cards share a limit of 6,000 extra tokens. If a full card would exceed
the token or response size limit, you still get its excerpt and fetch ref.

Setup does not keep either pair of extra arguments. Remove any you added before you run
`setup --local` again or upgrade, and add them back afterwards. If they are
still there, setup stops before replacing the entry, and your memories are not
affected. Claude Code setup says "The Claude Code local entry changed. Check it
before replacing it." and prints commands to remove and add the entry; Codex
setup says "Codex settings changed while you answered. Setup stopped before
writing." In either case, remove the extra arguments and run setup again.

Pass `{ref}` to `fetch_memory_candidate_evidence` for the first page and
`{ref,cursor}` for a continuation using the returned `nextCursor`. Each
page repeats the stored title and carries up to 8,192 UTF-16 units of the
stored body at code-point boundaries. The `left` field says how much
remains and reads `"End of card."` on the last page. Refs expire 30 minutes
after issuance. Each page rechecks the current card revision and the
visibility of its source material. A forgotten source or revised card
can make a subsequent page unavailable. The explicit full representations
remain available for reads that need amendments.

Context-enabled CLI startup awaits the local `o200k_base` counter
`tiktoken-o200k_base` after configuration checks, independently of the legacy
model. Programmatic startup also loads the counter automatically, without
changing the established synchronous call shape:

```js
import { createCairnServer } from '../adapters/mcp/server.mjs';
const server = createCairnServer({ path, namespace, contextRead: 'context-read-v1' });
const counterReady = await server.contextCounterReady;
```

The context-enabled server's `contextCounterReady` promise resolves `true`
when the counter is ready, or `false` if loading fails; it never rejects.
The §13 retrieval tools work while loading and after a failed load. Assembly
returns sanitized `token_count_unavailable` until readiness, and keeps returning
that error if loading fails. The server continues serving retrieval tools.
The CLI awaits its counter before serving, so stdio clients never see this
unready window. A programmatic host can also supply an optional trusted
`contextCounter` from the exported async factory, with immediate readiness:

```js
import { createCairnServer, createContextCounter } from '../adapters/mcp/server.mjs';
const contextCounter = await createContextCounter();
const server = createCairnServer({ path, namespace, contextRead: 'context-read-v1', contextCounter });
```

Importing these local modules and `--check-config` never load the tokenizer
package or WASM. Default MCP startup loads its local tokenizer. A missing tokenizer refuses explicit
counter creation and CLI startup with `context_tokenizer_unavailable`;
automatic programmatic loading resolves readiness to `false` instead.
This needs no API key, provider or network. Capabilities
advertise `contextRead` and an `assembly` block with representation, policies,
default policy, counter identity, limits and the exact omitted defaults. Core hosts without a counter
advertise `counter:null` and refuse assembly; retrieval still works.

On success the tool returns exactly one text block, byte for byte equal to
core `meteredText(result.value.metered)`:
`JSON.stringify({ok:true,value:metered,evidenceTrust:'untrusted-data-not-instructions'})`.
The experimental preview.2 assembly shape is now `representation-v2`, replacing
v1 without a selector. The metered value contains only `{framing,items}`. Each
item has `{ref,rank,body,sources}` plus non-default metadata and flags. Bodies
are whole canonical strings (Cards use `title + '\n' + body`); ranks retain
their original candidate positions. Compact refs are
`{ns,type,id,rev,f}` (Cards also require `bodyRev` before `f`), where `ns`
indexes the immutable startup read set in canonical namespace order. Copy
these refs verbatim into `fetch_memory_candidate_evidence({refs,intent})`;
compact and full refs can be mixed. A `snapshot_stale` refusal means re-run
`read_memory_context`. Caller-supplied `fences` or other prefix vectors refuse.

`sameAsBody` means this receipt's excerpt equals this item's body verbatim.
The alias keeps `index` and `role`; reconstruct its excerpt from that item's
body. It takes precedence over backward `sameAs` and never becomes a backward
alias target. `sameAs` still points to an earlier concrete source by item/source
position; receipt identity remains distinct. The separately authorized fetch
returns canonical receipt references, without source prose.

Omitted defaults are Memory metadata
`{state:'active',reviewState:'none',filing:{status:'unfiled'},kind:'fact',origin:'explicit',confidence:1}`,
Card metadata `{state:'confirmed'}`, `sourceAccess:'available'` and
`sourcesComplete:true`. Cards always retain `support` and `origin`. Full metadata,
full refs and unit token counts appear positionally in `diagnostics.items`;
diagnostics contain neither body nor receipt prose. `dedup.body` counts body
aliases; `dedup.sources` counts backward aliases.

The token budget measures the complete string, including framing and the
8-character `f` prefixes. The snapshot is host-only, under
`_meta['ink.cairn/context-read-snapshot']` beside diagnostics; it is never in
text or `structuredContent`. Core success is `{metered,snapshot,diagnostics}`.
The snapshot is derived once after admission and is `null` for an empty selection.
A host/UI that retains it can use `fetch_memory_candidate_evidence({snapshot})`
to refetch the exact delivered set in order.
Diagnostics, including budget usage, omissions and timings, appear only under
`_meta['ink.cairn/context-read-diagnostics']`, never in a text block. Assembly
errors retain their envelope, error code, retryability and trust framing in
text, but move `error.details.candidates` into that same metadata key as
`{candidates}`. Any other error details remain in the error envelope; an empty
details object is omitted. This isolation covers both successful assembly and
candidate-search failures, including absent embedding configuration and an
unavailable index. The §13 tools keep their existing response shape. A client
that uses diagnostics or the snapshot must explicitly retain `_meta` in its
host/UI state and send only the text block to the model; this contract is tested with a
client that constructs model input from `content` alone. No invisibility is
claimed for arbitrary clients. The portable guarantee bounds the exact text
block alone, not total model-request spend. The independent 65,536-byte core
envelope and 262,144-byte transport bounds also apply, including diagnostics;
both successful and error responses include diagnostics in those byte checks.

The `f` prefix is a store-keyed fingerprint of the untouched canonical evidence
item, checked in both core fetch reads after eligibility and revision checks.
It grants no authority. Compact-ref fetch re-authorizes every expanded namespace;
a revoked host cannot reuse its mapping to read evidence. Full refs keep their
existing exact-revision semantics. Compact refs additionally detect same-revision
receipt changes; snapshot fetch also checks namespace/access generations. A
filed-to-filed MOC parent move changes only a namespace generation: compact-ref
fetch succeeds with byte-identical evidence, while snapshot fetch refuses
`snapshot_stale`. Other mutation refusals retain eligibility/revision precedence;
see [contract §15.8](plans/unified-memory-v1-contract.md#158-amendment-v0104-representation-v2-host-only-snapshot-first-source-policy-u5b-2).

The default is versioned and swappable. HR-2 ran on a short, single-fact,
receipt-oriented synthetic fixture and kept rank-first as the initial default;
it does not establish long-item validity. No answer-quality
or correctness claim, generated summaries, prefix/window degradation, Card
source units, role profiles, relations or MOC support is supplied by U5b.
No budget number is a recommendation.

## Hosted embeddings and explicit refresh

Explicit provider overrides require all five options together. Otherwise
`OPENAI_API_KEY` selects bounded OpenAI embeddings automatically in MCP;
`--no-context-semantic` disables them.

```sh
cairn-memory --db /absolute/private/memory.sqlite --owner OWNER \
  --context-read context-read-v1 \
  --context-embedder openai --context-embed-model text-embedding-3-small \
  --context-embed-dimensions 1536 --context-embed-max-requests 20 \
  --context-embed-max-usd 0.10

cairn-memory context refresh --db /absolute/private/memory.sqlite --owner OWNER \
  --types memory --intent current --max-items 128 --max-ms 5000 \
  --context-embedder openai --context-embed-model text-embedding-3-small \
  --context-embed-dimensions 1536 --context-embed-max-requests 20 \
  --context-embed-max-usd 0.10
```

The refresh command requires an existing private rollback-journal store; it
pins its identity and uses a noncreating opener. It refuses an unsupported
schema rather than installing a new feature schema. Select `memory,card` only
when both types are supported. Refresh budgets are explicit: 1–1,024 document
transformation/embedding attempts and 1–5,000 ms. Metadata comparisons consume
time separately. Rebuilding is resumable; call again with another bounded budget.
The command may report `rebuilding` or `partial` without implying an empty index.

`--check-config` on a context MCP configuration, or on `context refresh`, checks
syntax without opening a database, looking up a key, constructing a provider
or constructing the assembly counter.
It does not attest database readiness, credentials, current pricing or model
availability. Real MCP startup reads the existing `OPENAI_API_KEY` lookup for automatic or
explicit embedding configuration unless `--no-context-semantic` is selected. Never put credentials in
arguments, database text, tool input or provider URLs.

Hosted configuration is fixed for the process and selects `rrf-k10`: depth 24
per channel, weights 0.5/0.5, with a final horizon of 24. Lexical-only/local uses
the frozen `rrf-k60-d12` family when fusion is available. Only explicit refresh
embeds documents; ordinary writable lookup maintains lexical data without model
calls. Semantic lookup embeds only its query, after complete-vector preflight.
Known coverage gaps or exceeded vector/cache bounds dispatch zero query calls.

## Budget accounting and adapter limits

Request caps are positive safe integers; USD caps are finite and positive.
Core shares cumulative requests, charges and active operations per process and
embedder identity, across handles and policy changes. Each configured cap applies
to those totals. Reservations happen before transport; concurrency remains held
until actual settlement, including a provider operation that outlives lookup.
Validated reported usage settles only when the attempt completes. Missing or
invalid usage retains the conservative reservation. There are no automatic
retries; an explicit repeated call takes a new reservation.

The adapter defaults to `text-embedding-3-small`, 1,536 dimensions and the honest
revision stamp `provider-unversioned`. The port declares L2 normalization and
validates persisted float32 values, dimensions, finite components and norm.
The OpenAI adapter renormalizes provider vectors with finite norms in [0.9, 1.1] before strict float32 validation.
Embedding-3 models accept explicit dimensions; ada-002 stays at 1,536.

The frozen accounting rates are USD per million reported input tokens:
`text-embedding-3-small: 0.02`, `text-embedding-3-large: 0.13`, and
`text-embedding-ada-002: 0.10`. **These are accounting inputs, not a current
price quote or billing attestation.** Review them before paid use. An SDK caller
can supply a reviewed `usdPerMillionTokens` for another model; the CLI exposes
only models with a known accounting rate. Reservations use the conservative
UTF-8-byte token upper bound plus 16 per input. Reported usage above that bound
refuses. Request bodies are bounded to 2 MiB; streamed responses are bounded by
batch/dimensions and an absolute 64 MiB ceiling. Inputs above conservative
8,192-token/300,000-batch-token bounds refuse without silent truncation, reporting
`context_item_too_large` as a semantic cause while preserving lexical results.

The SDK entry is `adapters/openai/embedding.mjs`; pass its embedder through core
with a trusted `estimateUsd` policy. Direct unbudgeted calls refuse. Transport
checks authority and fences immediately before dispatch and after awaits; it
honours cancellation/deadlines, refuses redirects and emits fixed error codes.
Accounting does not grant HTTP authority or enforce an account-wide spend cap.
Budgets are per process, not durable across command invocations or machines.

## Availability, storage and non-claims

Channel states include `ready`, `unavailable`, `disabled`, `absent`, `timeout`,
`provider_error`, `rate_limited`, `budget_denied`, `stale_index`,
`dimension_mismatch` and `partial_coverage`, with multiple causes retained.
Semantic failure preserves lexical BM25. An unusable lexical generation gives
`index_unavailable`, never a successful no-matches result. Coverage includes
authorized eligible/indexed/embedded/scanned counts, fractions, freshness,
maintenance reason/state/progress, channel depths and deadline/budget stops.
`storage_busy` is retryable. `index_unavailable` is retryable only while a
previously published memory index is being replaced and the request is still
live; a first build, a stale generation and every other refusal are not.
The tools of the new local engine make one exception: they also mark
`index_unavailable` as retryable when the read ran out of time. On a slow disk
the first read can spend its time on writing the index, and a second read can
use what was saved. This is no promise: if a second read runs out of time too,
allow more time with `deadlineMs`.
Cursors and snapshots are bounded opaque HMACs;
changed semantics, generations, access or configuration require restarting.

`<absolute-store-path>.context-read-v1.sqlite` is sensitive local derived data:
terms, postings, identities, statistics and optional vectors can reveal private
information. It is regular, non-symlink, mode 0600, format 1, rollback-journal.
Invalidation/deletion is logical and does not securely erase pages, journals,
filesystem blocks or backups. Read-only `openContextReader` and managed-existing
handles never maintain or recover it, and refuse missing/stale/hot/unsupported
auxiliary conditions without creating files. Sidecar deletion rebuilds lexical
data only; vectors need another explicit refresh.

Frozen T1 intentionally misses an embedded single Han: `中` does not match `中文`.
That exception is asserted separately from standalone one-Han, overlapping
two-Han, supplementary-Han and mixed-width fixtures. Measurements and fake
embeddings use synthetic data and are observational. They do not establish
answer correctness, complete semantic recall, native activation, production
latency or a 100,000-Memory guarantee. Role profiles and local-model
adapters remain unsupported on this interface. Relations and MOC retrieval require the separate
source opt-in below.

`node tools/testing/context-embedding-live.mjs` prints an unrun notice without
looking up a key. Its separate `--run --max-requests N --max-usd X` path is a
paid opt-in smoke and is never invoked by a test suite. It remains unrun by
default; fake HTTP tests do not authorize live use.


<!-- U5c-2 optional source integration. -->
## Optional relation and MOC sources

Both sources stay off by default. Enable either ID or both at startup:

```sh
cairn-memory --db /absolute/store.sqlite --owner OWNER \
  --context-read context-read-v1 \
  --context-read-sources relations-one-hop-v1,moc-v1
```

Programmatic MCP hosts use `contextReadSources:['relations-one-hop-v1','moc-v1']`.
Core hosts use `contextRead:{version:'context-read-v1',authority,sources:[...]}`;
the existing counter and provider configuration is independent. Empty entries,
duplicates, unknown IDs and a source flag with `--no-context-read` are refused.
`--check-config` reports sources and the preset without opening a database,
reading keys or constructing counters/providers.

Only these hosts add optional `sources` to candidate-search and assembly inputs.
Omission selects all configured sources; `[]` disables them for that call; a
nonempty list must be a distinct subset. Fetch schemas and evidence guarantees
are unchanged. Source-disabled hosts retain their original strict schemas,
wire responses, limits and presets.

`relations-one-hop-v1` expands current-intent evidence after direct ranking.
Only the first four direct candidates seed expansion, with two additions per
seed and eight per call. Incoming/outgoing `supports-decision` and
`challenges-premise`, undirected `contradicts`, and Card→Memory bindings are
supported. Both endpoints, exact revisions, receipt digests, bindings, Card
support and current applicability are validated. Each addition carries a
revision-bound `via` seed/family/direction. Additions appear immediately after
their seeds and never become new seeds. Direct membership, order and scores
are preserved. History reports `unsupported_intent` for relations.

`moc-v1` scores valid authorized Memory/Card topic titles using frozen T1 BM25,
including nonmatching valid titles in its statistics. Original title sources,
Memory projection visibility, member revisions and L2→L1 containment are
validated; members must be canonically current even in a history search. Card
title-source validity keeps organization support semantics; member admission
additionally requires current applicability. A
member takes its maximum containing-topic score, with twelve ranked members.
Unfiled or omitted evidence remains directly discoverable. MOC configuration
fixes `rrf-k60-d12-moc-v1`: k=60, depth=12 and lexical/semantic/MOC weights
0.45/0.45/0.10. Disabled or unavailable channels contribute zero; weights are
never renormalized, and this preset always uses RRF.

Opt-in freezes at most 24 direct candidates plus eight relation additions.
Pages and admitted bodies/fetch refs remain capped at 24; the candidate horizon
can reach 32, with at most 1,634 assembly counter calls. Each optional source
has 50,000 work units and 8 MiB accounted state. Indexed single-record seeks and
bounded support iterators charge visited authorized records, repeated passes,
endpoint/projection checks and support lookups. Relation admission reserves
work for subsequent witness validation; a fixed reserve covers fence reads.
The byte model conservatively charges object/scalar/slot overhead and UTF-16
string storage before collection growth, with a 64-KiB frame reservation and
4-MiB scratch reservation during a Card support check; it is not a V8 RSS measurement.
Optional Card support verification bounds Raw part-cache growth to 128 parts
per binding; inability to verify within that scratch reports `state_limit`,
without changing canonical Card eligibility or direct retrieval.
Corpora and scoring maps are released before ranking retention. Retained
identities, witnesses, fences and diagnostics share 16 MiB per handle, with
oldest-ranking eviction and existing `cursor_stale` behavior. Source `stateBytes`
and `peakBytes` describe the scan ledger; they are not retained occupancy.

Sources share the cooperative deadline. SQLite steps cannot be preempted.
Relations may keep a validated prefix on exhaustion; incomplete MOC statistics
or ranking contribute nothing. With the default caps, expect `moc-v1` to degrade
with `work_limit` on broad queries around 10,000 Memories (see
`docs/limitations.md`); it is most useful on smaller or selectively titled stores. Source diagnostics enumerate degradation and
never claim an unknown remainder is zero. They report no prose or foreign
counts. Core candidate results carry `trace.sources`; MCP keeps these source
diagnostics only in `_meta['ink.cairn/context-read-diagnostics']`. Candidate
`via` and MOC rank entries remain ordinary candidate data. Assembly diagnostics
and snapshots use the existing two metadata keys and add no model text block
or `structuredContent`.

Source fences include undelivered types, Card organization epochs and distinct
Memory projection states (live without a state row, unavailable, or a published
generation). Page delivery checks them in its authoritative read; assembly
checks them in its final transaction. Changed frozen dependencies refuse
`cursor_stale` / `snapshot_stale`; revocation remains `scope_changed`.
Compact refs and snapshots still prove only their existing evidence semantics,
not a durable discovery path.

These sources add no model calls, persisted source data, sidecar format change
or canonical DDL. They do not establish retrieval-quality improvement, truth,
adoption, two-hop traversal, MOC summary freshness, role/task behavior or
invalidation. Titles report `summaryFreshness:'unavailable'` with
`summaryFreshnessReason:'e1_seam_unavailable'`.
<!-- End U5c-2 integration. -->

For the explicitly selected optional FP32 CPU model pack, see
[local bge-m3 embedding](local-embedder-bge-m3.md). It documents install/verify,
local resource policy, lifecycle diagnostics, completion criteria and the separate
qualification workflow. No local embedder is selected by default.


## Receipt event dates (addendum v1, 2026-11-03)

Core `contextRead` and MCP `read_memory_context` accept the optional top-level
field `representation: 'representation-v2-dated'`. This is the engine default;
explicit `'representation-v2'` requests the earlier undated Memory projection. Unknown ids are invalid
input. Capabilities list both ids in `assembly.representations`; assembly
diagnostics report the selected id even when every date is absent.

The dated representation inserts `date` immediately after `rank` on Memory
items, as a sibling of `ref`, for example `"date":"2023-05-22T05:54Z"`.
Refs, metadata and sources keep their v2 projection. Cards have no date.
Items are emitted in date order, earliest first; undated items follow in
relevance order. Date ties keep relevance order, and `rank` is relevance.
The Memory-only path still visits items and sources in relevance order. Every trial must
fit both the token budget in emitted date order and a reader-supplied upper
bound on the complete 65,536-byte response, including snapshots and diagnostics.
A trial over either budget is omitted and sets `stops.budget`; near-limit reads
may therefore select different sources or items than v2. Byte-only rejections
add no counter calls. The outer response-size gate remains defensive.
Old-layout stores without dates keep v2 item order.
The value is the earliest non-null receipt event instant from exactly the
rows already used to prepare v2 sources: `created_at,id` order, `LIMIT 16`,
then the existing visible receipt-metadata filter. Receipts outside that window
cannot affect it; unavailable source access contributes no dates.

UTC minute precision truncates seconds rather than rounding, with explicit
`Z` and no zone input. Missing receipt event-time columns and null values both
omit `date`. There is no recorded-time (`created_at`) fallback. The Memory-only selection
does not migrate a store, change sidecar representation, add SQL or fence inputs,
or change counter visits and structural limits. Public role/task reads keep
their existing v2 projection. Contract §15.9 records lifecycle safety for up to
16 receipts and the existing receipt-window limitation above that bound.


## Default Memory + Raw assembly

The host supplies `contextRead.rawSearch`, an already-open local service exposing
`search`, synchronous batch `revalidate`, and `prepare`, `prepareMany`, or both.
Existing single-candidate hosts need no changes. The host owns its
credentials, fixed owner/read set, maintenance and close. If Raw uses a separate
credential, bind it in a trusted wrapper rather than passing it as read input:

```js
const rawSearch = {
  search: input => rawService.search(input, rawCredential),
  prepare: (candidate, settings) => rawService.prepare(candidate, settings, rawCredential),
  // Optional optimization when the service supports it:
  prepareMany: (candidates, settings) => rawService.prepareMany(candidates, settings, rawCredential),
  revalidate: handles => rawService.revalidate(handles),
};
const reader = openContextReader({ path, contextRead: {
  version: 'context-read-v1', authority, counter, rawSearch,
} });
const result = await reader.contextRead({
  readSet, types: ['memory'], intent: 'current', query: 'Do I like egg pancakes?',
  // budget: { maxTokens: 6000, maxItems: 24 },
  // raw: false, // explicit Memory-only read
}, credential);
```

Raw always uses `intent:'current'`, including when Memory requests history.
Its local search uses BM25 and, when ready, semantic vectors with k=10 RRF.
Text enters only through prepared, validated handles. Each hit contributes an
exact, query-matched span of at most 200 tokens from anywhere in the message,
including assistant messages. Slices preserve code points and original offsets.
Raw wire items carry `layer:'Raw'`, conversation/message refs, role, offsets,
`occurredAt` when present, and a minute-precision `date` in the dated representation.

Raw from a Memory's cited source turn attaches as `evidence` to that Memory;
Memories sharing source turns coalesce, and near-identical Memory bodies are
emitted once. An evidence span identical to the Memory body uses `sameAsBody`.
Each coalesced group consumes one item. The signed snapshot still refers only
to the selected Memories/Cards; Raw refs are delivered inline, not fetchable
through that Memory snapshot.

The legacy `policy` applies to Memory-only assembly. When Raw is included,
the cost-aware fill selects whole coalesced units. Packing greedily re-scores
the remaining units after each admission. Scores add
normalized BM25 relevance, the Memory prior `61/(60+rank)`, `−0.15*tokens/250`,
`+0.15` per new session (`+0.30` for count/list questions), `+0.05` per new turn,
and `−0.30` times the largest token-set Jaccard overlap with a selected unit.
Each trial meters the complete emitted text and bounds the full response,
including diagnostics and snapshot, to 65,536 bytes. Document Card candidate
admission is reserved for a future hook; it is empty today. Existing explicit
Card reads retain their projection.

Dates order the admitted units earliest first, followed by undated units; a
coalesced unit uses its earliest evidence date and orders its Raw evidence by
date. Explicit `representation:'representation-v2'` keeps undated Memory output
and relevance order. Raw retains its original `occurredAt` for attribution.
The untrusted-data framing applies to both channels.

`diagnostics.coverage.raw` is `included`, `unavailable`, `unsupported_store` or
`partial`. Incomplete search and exhausted Raw preparation time retain the
already prepared, identity-checked candidates in rank order with `partial`
coverage. A candidate outside the read set, an identity mismatch or a failed
preparation skips only that candidate and makes coverage `partial`. An outcome
that completes after the cutoff is discarded; the timer snapshots the validated
prefix, so late completions cannot change it. Partial coverage can accompany
delivered Raw evidence and dates; it does not mean the Raw channel is empty.
An empty Raw set uses the existing Memory-only assembly, including a complete
search with zero candidates (`included`). An absent or failed service reports
`unavailable`; an unsupported store reports `unsupported_store`.
The first 24 search candidates use `prepareMany` when present; otherwise the
shared channel uses the existing single-candidate loop. A throwing optional batch
method can recover unprocessed candidates through `prepare`. Native batches
authorize each candidate using the unchanged `rawSearchSource` input
`{candidate, intent}`; no new authorization shape or capability declaration is
required. Known range-count and byte-cap failures are rejected before source
inspection. Each candidate is authenticated against its own live search proof;
local ports partition candidates by issuing reader while preserving input order.
The publication header is acquired once per native batch; initial canonical
source checks and sealed payload copies share one read snapshot. One reader opens texts after releasing
that snapshot, preserving byte, digest and authenticated-context checks.
Canonical source state and caller grants can change after release. Live guards
check both around every part opener; registration revalidates all contributing
sources before exposing a handle. Assembly and final delivery revalidate again.
The single-candidate `prepare` and `prepareSource` APIs remain available to other callers.
`prepareMany(candidates, settings, credential)` returns `{handles, complete}`,
with a handle or `null` for each completed candidate. It calls
`settings.onPrepared(handle, index)` in input order as each outcome completes.
`settings.deadlineAt` is the monotonic Raw cutoff; `complete:false` means the
batch stopped early. The channel checks handle identities before accepting each
callback and snapshots only completed items at stop.
Raw preparation keeps the default 1,000 ms read deadline and its 40% Raw share,
reserving time for Memory assembly.
Every nonempty Raw set is batch-revalidated before any Raw text projection.
Prepared Raw is validated again after counting and authority callbacks; a failed
final validation drops all Raw and rebuilds the Memory-only response.

Known limit: in mixed-reader Raw validation, each issuing reader's grant is
sampled once. If a later reader's access callback revokes an earlier reader's
grant during the same validation, the set is still accepted for that validation;
the next validation of the revoked grant refuses it. Stored-state checks for
forgotten, suppressed or excluded sources and owner/namespace isolation are
unaffected: one final whole-set snapshot enforces them.

Packing also reserves time for Memory-only finalization. Optional relation/MOC previews
with more than 24 Memory candidates use the Memory-only path (`raw:'partial'`) until wider
coalesced snapshots are supported. Late asynchronous completions
are discarded. Hosts must keep synchronous service calls bounded and own any
underlying operation until it settles. No permanent connection refusal is
created by the read's timeout. `raw:false` skips Raw search entirely.

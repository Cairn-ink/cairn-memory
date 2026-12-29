# Privacy and threat model

This page describes the hosted plugin path, Local mode on the current
engine, and explicitly marked proposed local changes. Current
local storage and deletion boundaries are documented in
[Local store](local-store.md); local model/MCP data exposure is documented in
[Protocol](protocol.md). Core has no network client or telemetry, but a configured
injected model adapter can send source text to its provider. Local storage alone
is not a promise of offline interpretation.

The main risk in automatic memory is not bad retrieval. It is silently collecting more than the user intended or presenting an inference as trusted fact. Cairn Memory treats capture as a narrow, inspectable boundary.

## Data flow

Automatic memory is off until you turn it on (if you used it before plugin 0.3.13, the update keeps it on). While it is on, content-free telemetry is on too unless you turn it off, and the plugin saves only from the newly appended range of a Claude Code transcript. To find the end of Claude's answer it also looks at the last part of that file on your computer: at most 1 MiB, and whatever was added after Claude Code asked for the save. It selects textual blocks whose top-level role is `user` or `assistant`, redacts likely credentials, batches at most 24 messages, and sends them to the configured service.

From plugin 0.1.1, a user-role record is not sent if any of these apply: Claude Code marks it as meta (local-command caveats, image-source notes); it is a compaction summary; it carries a tool result (the whole record is skipped, except the answers described below); or its text starts with a Claude Code wrapper (slash-command and local-command output, bash-mode input and output, system reminders, prompt-submit hook output, task notifications). The wrapper check is skipped for a record Claude Code marks as a submitted prompt (`promptSource`), so such a prompt is sent whatever it starts with. This holds for every request 0.1.1 makes, including retries of a capture window 0.1.0 had queued before the upgrade. It does not remove anything 0.1.0 already delivered, and a request 0.1.0 had already sent may still complete. Ordinary assistant text, including quotes from excluded records, remains eligible except for the plugin's own skill turns below. Only the recognized record shapes and wrappers are filtered; see [limitations](limitations.md#claude-plugin-011-filter-rests-on-narrow-evidence).

From plugin 0.3.15, what you say to Claude while a turn is running is sent too, with a mark that says so:

- text that you type while Claude is working;
- your answer to a menu (the `AskUserQuestion` tool): the question as Claude's words, and as yours the names of the options you chose and what you typed. The descriptions, the previews and the options you did not choose are not sent;
- your answer to a plan: the plan as Claude's words, and as yours "Approved." or "Not approved." (in Chinese for a Chinese plan) with what you typed. A plan you sent back without a word is not sent.

Nothing else of a tool call or its result is sent. A menu or plan is sent only when Claude Code's own record says that you answered it. An answer that a settings hook or a subagent gave, and a record in a format the plugin does not know, are left out. The question and the answer go together or not at all. Credentials are masked in every part and once more in the joined text. What a subagent writes is not sent. A save that an earlier released version had already begun is finished as it was.

Also from 0.3.15, runs that a program starts (`claude -p` or the Agent SDK) are not sent. Claude Code writes into every record what started it, so when a person and a program use the same conversation, only the person's turns are sent.

Also from 0.3.15, the turn in which Claude calls Cairn to forget, delete or correct something is not sent: your message, the answer and everything in between, also when the call fails. When you sent several messages while Claude was still answering and they began this turn together, 0.3.15 still sends those before the last one; from 0.3.16 none of them is sent. What was sent before that call stays; see [limitations](limitations.md#what-the-claude-plugin-reads-during-a-turn-0315).

From plugin 0.3.16, a turn is sent only if one of the plugin's hooks saw it while it was to be saved. What you type while automatic memory is off, with `CAIRN_MEMORY_CAPTURE=off`, without a token, under another account or while the plugin is disabled is not sent later, also not when you turn saving on again in the same conversation. This needs a Claude Code version that gives hooks the id of the turn (from 2.1.196). See [the plugin guide](claude-plugin-details.md#which-turns-are-sent).

Cairn Memory's own skill turns (`status`, `pause`, `resume`, and future skills in
the same plugin namespace) are withheld from invocation through the next submitted
user prompt. The parser recognizes command XML, the `Skill` tool's qualified
name, and meta skill expansion headers identifying a direct skill directory
inside the exact loaded plugin root (including marketplace/plugin/version for
installed cache paths). A project directory or marketplace named `cairn-memory`
does not establish ownership. What you type, choose or approve during such a turn
is withheld with it.
Meta records and tool results do not end the turn. A plain user record also ends
it on older hosts without `promptSource`. The cursor retains only a boolean so
later capture hooks still withhold continued answers. Whole single-line assistant
status/pause/resume outputs are also withheld without an invocation marker.
Conversational mentions such as “cairn memory status” remain eligible. Filtering
does not change the existing 24-record batch boundaries or event IDs, and does
not remove previously stored memories.

Automatic recall separately sends the current prompt after local credential
redaction and truncation to at most 4,000 UTF-16 units without splitting Unicode
code points (also within the public schema's 4,000-character limit). Redaction runs
before truncation so a credential crossing that boundary is not partially sent.
Empty queries are skipped. Neither path can guarantee detection of every secret.
Tool blocks are excluded from capture, except menus and plans as described above,
but ordinary conversation can include
pasted files, terminal output, paths, and repository names.

The service may retain durable Memory text and bounded redacted Source Receipts.
The decided [raw-layer contract (RL-0)](plans/raw-layer-contract.md) additionally
requires complete selected, locally redacted user/assistant conversations when
raw mode ships, with no automatic expiry, a default-on per-tool switch and an
initial 200 MB per-person plaintext-byte cap. Turning raw off keeps memory capture
running and does not delete saved text. Pause still prevents saving paused text.
This documentation does not enable retention: production backups and H6 cutover,
account-erasure/restore fixtures, copy/listings/notices and quotas are launch gates.
The hosted privacy page must be updated before anyone else gets raw storage;
the plan requires all copy to merge before the production flag, including dogfood.

Cloud raw text is encrypted per user through the host port; operators holding
both database and master key can decrypt it. This is not end-to-end encryption.
Local raw text stays in the person's database. Only selected user/assistant text
is archived, with your answers to menus and plans as described above; other tool
calls, output and file reads stay excluded, and redaction cannot
detect every secret. Bounded extraction may still send conversation text to the
configured model provider. Stored raw is not a new recall/search input or a
read-triggered model call. Explicit re-extraction ships later in RL-9, uses model
quota and must respect suppression plus forgotten-span exclusion.

RL-2 conversation deletion removes raw/episodes, suppresses source-only memories
and removes its receipts from multi-source memories that stay. Forgetting a memory
keeps raw but excludes its source spans from later re-extraction. Confirmed Action
Captures, Commitments and promoted cards have their own collection deletion rules.
Logical deletion can leave free pages/WAL/backups and cannot retract provider
copies. Hosted backup retention is at most 30 days with erasure replay before
restored data serves; account deletion follows the existing 60-day completion
promise, including raw rows and wrapped owner keys. These are future RL-4/RL-5
operational obligations, not proof they run today. The hosted service currently
soft-deletes a Memory immediately from recall when the owner invokes
`forget_memory`.

Protocol/plugin 0.3.0 adds the existing host conversation id to prompt recall as
optional `session_id`. Claude reads it only from the trusted hook stdin field;
model text and other hook keys cannot supply or invent it. An id outside the
1–200 character ASCII allowlist (`A–Z`, `a–z`, `0–9`, `.`, `_`, `:`, `-`), including
trailing line terminators, is omitted. The server stores only an owner-scoped
SHA-256 hash. This links prompt reads and captures within one owner; hashing is
not anonymity and guessed ids can be tested. It grants no ownership or execution
authority. The id is never logged, added to telemetry or kept in a reverse map.
Recall continues to inject the existing explicitly untrusted memory context;
SessionStart retains its original telemetry-only behavior and sends no memory
read. Codex does not currently recall per prompt; its shared hosted recall port
accepts the same already opaque wire binding as capture if used by a qualified
caller. CX-5 installs qualified Codex hooks. Prompt-recall injection passed the
A7 pinned-host evaluation for codex-cli 0.160.1 and is on by default there,
with the same redacted query, untrusted framing and receipts. `memory
prompt-recall-off --client codex` turns it off without stopping capture.
Codex capture and recall cover interactive Codex conversations only: the CLI/TUI,
the VS Code extension and the desktop app. Automation is off by default; see
[automated Codex sessions](#automated-codex-sessions-and-app-server-clients).

The exact old strict recall schema rejection permits one retry without the id,
with the same query/scope/limit and cancellation. Its 2,500 ms deadline starts
at the first fetch after local waits, and is shared by fallback. Both
attempts use one quota reservation and recheck the local pause/generation barrier
only at HTTP dispatch. No control lock wraps another control lock or network
wait. Tests cover new/old replies reaching Claude context, ASCII omission,
fixed-UUID lock contention, fallback/error/pause/deadline behavior, and unchanged
startup behavior using synthetic data only.

### Local mode on the current engine

When setup turns saving on, it edits the tool's settings file (`settings.json` for Claude Code, `hooks.json` for Codex) and keeps a private copy in `~/.cairn-memory`, readable only by you. The copy includes any keys stored in that file. It stays after `uninstall --local`. `uninstall --local --purge-config` removes it.

Outside a pending upgrade, `setup --local --no-capture` and
`config --local-capture off` turn saving off before or after upgrading.
Without `--client`, this covers both tools, including tools you add later.
After you turn saving off for either tool, setup leaves the other tool as it is.
A tool already saving keeps saving. A new or returning tool waits for you to
turn saving on. If an upgrade is waiting for confirmation, Cairn tells you
when saving is not off yet and remembers your choice. Saving will be off
when the upgrade finishes. Text you type while saving is off is not saved
later. A message that is being saved when you turn saving off is finished. Any
other message not saved by then is not saved later.
With the previous engine, a conversation you branch is read from its beginning,
including text typed while saving was off. In Claude Code, reopen the conversation to resume saving. Codex resumes at the next prompt.
If you chose off on first install, request saving with `setup --local --capture`
without `--client` or answer `y` at the prompt. Otherwise, before upgrading,
you can use `config --local-capture on`. Once you turn saving off on the
current engine, you cannot turn it back on.

On Linux and macOS, a fresh `setup --local` with the default store and working
automatic capture normally upgrades in one run. There is no separate confirmation
or chance to abort that automatic upgrade. The previous engine can run during setup.

Choosing Local in `setup` follows the same steps as `setup --local`.
A fresh install stays on the previous engine if you use `--no-capture` or
`--client`, point `--db` to an external database, need manual registration,
find capture blocked, or encounter a failed upgrade. You can also stay on the
previous engine if the first install was interrupted or failed, or if Codex
is still awaiting format verification. If the first install fails and you uninstall,
a reinstall without either capture flag or a `y` answer keeps the previous
engine. If you opted out, a failed attempt to turn saving on leaves it off for that tool.
If the previous engine can see `OPENAI_API_KEY`, it may send memory and search
text to OpenAI regardless of recorded consent. `recall_memory` may also send
the text it selects.

Memory embeddings require a key and consent recorded by running `setup --local`
with `OPENAI_API_KEY`. With that consent and the key, Cairn sends memory text to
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
work is sent too. Turning off conversation saving does not stop these queries.

With a key, interactive `setup --local` asks you to agree and asks again on
later runs until you do. Press Enter to leave card embeddings off. In scripts,
use `--agree-card-embeddings` to opt in. Non-interactive setup leaves them off
until you explicitly agree. `setup --local` does not accept `--yes`. To stop
future requests after agreeing, remove `OPENAI_API_KEY` from your tools'
environment and restart them. Removing the key leaves the recorded consent in
place, and if you add the key back later, requests start again without asking.

Use `npx @cairn-ink/memory setup --local --withdraw-card-embeddings` to delete
the recorded consent on the current engine or during a pending two-step upgrade.
On the current engine, Cairn reports “Card-embedding consent deleted.
Cairn no longer sends text from this store to OpenAI. A request Cairn had
already started sending when you ran this command may still finish.” While
`OPENAI_API_KEY` is set, the next `setup --local` asks again, and even pressing
Enter records consent for memory text. To stop completely, also remove
`OPENAI_API_KEY` from your tools' environment and restart them.

For an existing installation awaiting manual confirmation, the command
`npx @cairn-ink/memory local-cutover --abort` returns to the
previous engine and removes the upgrade, including the recorded consent. The
previous engine does not use that consent: if it can see `OPENAI_API_KEY`, it
sends memories and search text to OpenAI, so remove the key as well to stop
these requests.

When you delete consent while manual confirmation is pending, Cairn reports

> Card-embedding consent deleted. After you confirm the upgrade, Cairn will not
> send text from this store to OpenAI.
>
> Until then, your tools still use the previous engine, which ignores this
> setting: while your tools can see OPENAI_API_KEY, it sends memories and search
> text to OpenAI. The same applies if you run local-cutover --abort. To stop
> these requests, remove OPENAI_API_KEY from your tools' environment and restart
> them.

## Local state

Claude Code exports sensitive plugin option values to hook processes, but not
to commands Claude runs through the Bash tool. The status skill passes the
substituted `${CLAUDE_PLUGIN_DATA}` path explicitly, as do pause and resume;
these controls do not inspect Claude Code's secure credential store. See the official
[variable environment rules](https://code.claude.com/docs/en/plugins-reference#where-each-variable-resolves)
and [saved option rules](https://code.claude.com/docs/en/plugins-reference#reference-a-saved-value).

Hooks keep a private 0600 `credential-state.json` in the plugin profile's data
directory (even when memory uses a paired shared root). Its strict fields are
`version: 1`, `configured` (boolean), normalized `endpoint` (or the fixed
`invalid (HTTPS required; HTTP is loopback-only)` diagnostic), `observed_at` (UTC
ISO timestamp), and `auth` (null or `{outcome, at}`). Outcomes are limited to
`ok`, `rejected` (HTTP 401/403), `unreachable` (fetch failure without a reply),
`server-busy` (HTTP 429), and `server-error` (other unsuccessful HTTP replies,
including 5xx). Busy/error status says the server answered; it does not claim
successful authentication. This file and its atomic-write/lock files contain
no conversation, token, token hash, token prefix, response body, or raw error.
Only hooks write observations; status never infers missing from its own empty
environment. Malformed, unreadable or unsafe observation files are unknown.
Observation write failures remain silent and cannot block normal host work.
Invalid configured URLs retain only that fixed diagnostic, never the rejected
raw URL, and cannot carry auth evidence. SessionStart still clears an old verdict
when the replacement endpoint is invalid.

Auth observations reuse actual authenticated recall/capture fetches. They add
no requests, retries or startup probes; unauthenticated telemetry is excluded.
An HTTP success records accepted authentication even if the memory response
later fails protocol validation. Empty prompts, pauses and quota gates that
prevent dispatch cannot verify credentials. SessionStart clears the previous
auth outcome without probing, because a token can change while paused or quota
gated and no credential identifier is retained. Removing the token or changing
endpoints also clears that outcome. Older in-flight requests and delayed
SessionStart writes cannot replace a newer configuration observation. A shown
verification time is a historical observation, not a guarantee that a token
has not since been rotated or revoked. The next actual request supplies new
auth evidence without retaining any token identifier. The observation is local
and never transmitted.

Ordinary standalone use selects `CLAUDE_PLUGIN_DATA` when supplied, otherwise
`~/.cairn-memory/` (the released temporary fallback applies only to a falsy home).
The legacy-gap adoption described below retains the already-used default root.
An explicitly paired plugin uses the recorded durable shared root:

- `install-id`: random id used only for anonymous lifecycle telemetry;
- `project-key`: separate random secret used to derive opaque project ids and never transmitted;
- `created-by`: private client-creator record and non-secret identity fingerprint;
- `.project-key.pending`: private staged secret during crash-safe key publication;
- `.project-key.lock`: publication ownership and recovery files;
- `control.json`: content-free pause state and generation barrier;
- `paired-root`: private 0600 JSON (`{"version":1,"paired":true}`) recording shared
  root history, published with the same owner/symlink checks as other private state;
- `paused`: compatibility marker also honored as a pause. Once Codex has run, it
  is a dangling symlink to `.paused-tripwire` while active; pausing through it
  creates that file, and resuming deletes the symlink;
- `codex-tripwire.json`: a random token only. Codex cursors record the same token,
  and a new one makes every Codex session start again at its next hook;
- `codex-short-recall.json` (from installer 0.8.1, not published yet): whether the service offers the short form of recall, and until
  when that is known: two times, and the name of the record in `hosted-pause/`;
- `sessions/*.json`: byte cursors, pending retry bounds, generation, incomplete-line discard state,
  and an optional `ownSkillTurn: true` boolean (no command or response content),
  keyed by a hash of the Claude session id. `hostedAccount` is a scrypt hash of the
  endpoint and token (native Windows from plugin 0.3.14, every system from 0.3.15). On
  native Windows also the website pause generation and target, and from 0.3.14
  `startHostedGeneration` for a start that is not used yet. From 0.3.15 also
  `windowMarked: true` and `windowBoundary: "PreCompact"`, so that a repeated save is the
  same as the first try. From 0.3.16 also `windowByTurn: true` for the same reason,
  `lastTurn` (a hash of the id of the last turn that was looked at), `unseenTurn: true`
  when the running turn is left out, `savedMeanwhile: true` when what is typed during it is
  to be saved all the same, `commandSince: true` when a command of Claude Code itself, such as
  `/model`, came after it, and `provenFrom`, a position in the transcript;
- `hosted-pause/` (Linux and macOS): whether memory was last seen paused on the website, and
  the number of that pause. From plugin 0.3.16, and with the Codex hooks of installer 0.8.1
  (not published yet), there is one record for each account. Its name is a hash of the endpoint and of the hash
  in `hostedAccount`. A pause that could not be written at once waits in
  `hosted-pause-pending/` under the same name;
- `hosted-pause-seen.json` (native Windows, from 0.3.14): the website pause generation
  that was last seen as active, with the same hash of the endpoint and token;
- `capture-due/` (from 0.3.14): an empty directory for each turn that is due and not saved
  yet. Its name holds a hash of the session id, the transcript's size in bytes, and a hash
  of the local pause generation and the account. It is removed when the turn is saved, after
  a pause or a change of account, when automatic memory is turned off, or after 30 days;
- `capture-missed/` (from 0.3.14): an empty directory for each save that never started. Its
  name holds the time and a random id. It is removed after 7 days;
- `turns-seen/` (from 0.3.16): empty directories for each turn that a hook saw while it was to be
  saved: one for its end, and two to four for each message that you sent. The name holds a
  hash of the session id, a hash of the id that Claude Code gives the turn, a hash of the pause
  generation and the account (or `off`), and for a message that you sent the transcript's size at
  that moment. Half of those for a message hold, in place of the turn's id, a hash of the session id
  and the words of the message together: that is how the plugin recognises a message that you sent
  while Claude was still answering. Whoever can read this folder could test with it whether you
  sent certain words in a conversation whose id they know; the transcript itself holds them in full.
  They are removed when automatic memory is turned off, or after 30 days. Before that, those of a turn
  are removed when a later one was saved, and those with the words when that message was saved, or
  otherwise when you sent a later message while Claude was not answering and it was saved;
- `turns-left-out/` (from 0.3.16): an empty directory for each save that left out turns of
  yours. Its name holds the time, how many they were and a random id. It is removed after 7 days;
- `automatic-memory-reminder/` (from 0.3.14): an empty directory whose time says when the
  last notice about a missing token was shown;
- process-owned lock files coordinating control changes and session capture.

These records stay on the computer and are never sent. They hold no text, path, session id
or token.

Version 0.1.2 also stores coordination metadata under
`~/.cairn-memory-clients/`, independently of `CLAUDE_PLUGIN_DATA`:

- `install.json`: version, established/pending client/root bindings and the
  registered Claude profile root, initialization and configuration progress;
  explicit resets retain invalidated binding metadata and Claude profile ownership;
- `pairing.json`: version, absolute shared root, participating clients, record ID,
  initialize/adopt policy;
- `setup.lock` and token-specific owner/recovery files: process ownership for
  registration, key eligibility and pairing, including boot/PID-namespace identity.

The coordination directory is 0700 and its files are 0600. Owners, permissions
and symlinks of Cairn-owned components are validated; host-owned ancestors use
`realpath`, and owner checks are skipped without `getuid`. Metadata contains
local paths but no project keys, credentials or conversation text, and is never
included in telemetry. Standalone use retains the falsy-home temporary fallback
for these paths; setup and pairing require a specified absolute durable home.

Every binding operation also writes private
`<profileRoot>/.cairn-memory-profile/binding.json` (0600 inside a 0700 directory),
containing version, profile root, bound root and a non-secret identity fingerprint.
It contains no key or conversation data and is never transmitted. Both reset primaries
rewrite it to the new root. Clearing an option does not remove it; CX-2 has no leave API.
With binding history, missing, empty or untrusted coordination disables memory with
`pairing_record_missing`, with no key creation or requests. Invalid binding history also
refuses. Trusted coordination with a different identity reports `binding_identity_mismatch`.
If both the key and coordination are lost, explicitly call `resetIdentity` with the affected
`claudeProfileRoot`, a new durable `root`, `primaryClient`, `confirmIdentityReset: true`, and
`hostsStopped: true`. Valid binding history authorizes this intentional new scope.

A `paired-root` entry prevents every ordinary key-creation path from replacing a lost
key, including standalone access to that same root. Only explicit original-backup repair
may restore it. An unset-plugin-data profile still shares an existing default-root key
and pause when it has no conflicting binding history. A never-paired profile whose own
root differs from the pair root cannot use that identity or change its pause. For state
carrying 0.1.2 history, these invariants take precedence over standalone parity.

Cursor-based legacy adoption requires a valid `project-key`, Claude-only cursor
evidence, no active or retired Claude registration, and no `paired-root` entry.
Garbage keys and directories named `project-key` do not qualify.

For profiles without 0.1.2 binding or legacy history, absent coordination preserves
normal 0.1.1 first use, including an unusable HOME, a missing path, ENOTDIR, or a
non-directory/foreign coordination entry. Degraded means an
owned coordination directory cannot be listed, or its existing records cannot be read or
trusted. It never creates a project key or infers adoption from Claude cursors. Without
a delivered record, it uses an existing profile key, or a validated profile-local
adoption record naming an existing default-root key. An eligible unretired root remains
active as `standalone_unregistered`, with separate detail `coordination unreadable`.
Otherwise memory is disabled with `pairing_needed`; a lost locally recorded standalone
key in an unmarked root reports `standalone_key_missing`, never `paired_key_missing`.

Explicit setup records adopted scope in the private profile-local `binding.json`.
Binding history contains the root and a non-secret fingerprint,
never a key or conversation. With absent or degraded coordination it refuses with
`pairing_record_missing` until repair or an explicit reset to a new root.
Initialization, adoption, completion, reset destinations and repair publish a private
`paired-root` marker in the shared
root. Its positive presence, valid or invalid, permanently excludes cursor-based legacy
adoption of that root, including after coordination loss. It does not pause or disable
an otherwise entitled client. A fresh profile gets its own key after loss; an explicitly
delivered missing record still reports `pairing_record_missing`. An existing profile key
takes precedence. With readable coordination, only the registered profile follows its
binding; another profile stays standalone. Unsupported registration on Windows adds no
unregistered status note. An unrelated damaged default root does not prevent
registration or add a status note. Only explicit setup registers absolute plugin-data
profiles, storing resolved real paths; relative, empty or invalid paths retain standalone
behavior without registration. Every install record is validated before publication.

Retirement is checked only at the selected root. A present `retired` entry,
valid or invalid, disables that root with `pairing_needed`; resume refuses to
unpause it. Missing or inaccessible entries, non-directory roots and roots owned
by another user are not retirement evidence. An unrelated default root cannot
disable an unpaired plugin-data profile. Setup refuses a marked destination with
`retired_root`, including an implicit default destination, and requires another
unmarked root. Status remains a single token; explanations are separate details.
Disabled hooks exit 0 without requests, while explicit controls fail visibly.

Pairing supports Linux within one PID namespace and macOS; Windows pairing is
unsupported. Boot identity affects stale setup locks, never durable pair validity.
On macOS, a wall-clock step over two seconds during a lock hold can make a live
owner look stale; lock holds are short and native host behavior is still to verify.
Crash recovery may leave private temporary or lock-recovery files. Successful
key probes clean publication staging and recover dead publication locks; other
cleanup remains limited to a process's own temporary files.

Pairing requires consent and stopped hosts/workers. Newcomers remain disabled with
`pairing_needed`; established conflicting clients keep their own existing keys.
Only Claude writes `sessions/`. A bounded check of valid cursor metadata there can
establish prior Claude use of a shared default root only when no Claude
registration exists, active or retired; shared telemetry/key/control files cannot.
No host directory search or conversation read is involved.
A delivered pairing record selects the shared root and pause generation;
`CAIRN_MEMORY_STATE_DIR` is validated for paired worker handoffs, never an
override; standalone hooks ignore inherited values, as 0.1.1 did. With readable
coordination, a different Claude plugin-data profile remains unregistered with
its own key and pause; pairing applies only to the registered profile.
Paired key loss disables memory with `paired_key_missing`, while hooks still exit
successfully. Restore the original backup key with stopped workers to retain IDs.
An explicit identity reset retains old state, changes addressable project scope,
starts paused at a fresh EOF barrier and requires new adoption by the second client.
The retired shared root is also paused with a rotated generation and stores a
private 0600 `retired` marker (`{"version":1,"retired":true}`), validated for ownership,
permissions and symlinks on publication like other private state. Resolution
uses positive entry presence, not JSON contents, to recognize retirement.
There is no automatic key regeneration, history merge or paused backfill for a pair.

Stop and PreCompact pipe only session id, transcript path, working directory,
a content-free control generation and, from 0.3.15, the hook's name and, when they
are known, the transcript's size, the id of the prompt and a hash of the last answer
directly to the detached worker. The
plugin does not write a capture queue to disk or add the handoff to the worker
environment, and assistant text present elsewhere in the raw hook event is
discarded before handoff. From 0.3.14 it notes on disk only that a turn is due, as
an empty directory in `capture-due` (see the list above). A turn whose save failed is
read again from Claude Code's own transcript: by the next save of that conversation,
which goes on from its last position, or when a new conversation starts in the same
project folder, and then only up to the size in that note or, if it is later, to the end
that the failed save had noted for itself. From 0.3.15 the plugin also looks at the lines
that follow, on your computer only: when that turn went on to forget something in Cairn,
what it said before is not sent any more. From 0.3.16 it reads the notes in `turns-seen`
again and sends only the turns that they name, except for what an earlier version still owed.

The API token is supplied by Claude Code plugin configuration and is not written by this plugin.

Identity files are atomically published using a hard link to a fully written
private temporary file. Concurrent callers reuse the winning key. The state
directory must support hard links; failures or malformed identity files stop the
affected operation rather than silently generating a new scope. A process crash
during initialization may leave an unreferenced `.*.tmp` file with mode `0600`;
it is not sent to the service. Do not delete or replace a valid `project-key`:
doing so changes the scope used to retrieve existing project memories.

At a marked root, a profile sharing its own existing key and pause never claims or changes
registration through hooks or reads; only explicit setup/pairing may register it. Readable
coordination also prevents minting at a recorded pair root when deletion removed its marker.
Codex's paired binding stores the same non-secret identity fingerprint in `install.json` and
refuses `binding_identity_mismatch` before sending if the key changed. Fingerprints are local
metadata and are never transmitted. Explicit setup validates its preconditions before durable
writes and rolls back caught failures; a failed operation preserves files, modes and markers.
Stopped-host original-backup repair checks the saved fingerprint inside the private key write.

Explicit setup owns registration for both clients. Hooks and resolve/status never write
`install.json`. Existing own-root sharing also leaves registration untouched. Readable pair
ownership includes fingerprint-bound client roots, reset destinations and retired roots;
a missing marker never makes these roots eligible for key creation. The shared mint gate
also protects identity-facade calls. Only original-backup repair may restore such a key.

Root identity uses real paths and device/inode, so symlink aliases cannot be new reset
identities. Reset accepts only a new path or an empty directory; otherwise it reports
`reset_destination_not_new`. Initialization at an existing key reports
`existing_key_requires_adoption` until the caller explicitly adopts it.

Private entry probes distinguish present, absent and unknown. ENOENT proves absence;
ENOTDIR does so only for a known controlled regular-file parent. Unknown selected state
refuses with a named status such as `state_unreadable`, keeping the system error in detail.
Unusable HOME and unrelated damaged paths keep history-free standalone parity. Invalid
repair history reports `binding_history_invalid`; invalid backup arguments report
`invalid_original_key`. Failed explicit operations restore files and modes, except for
legitimate setup-lock ownership and crashed-owner recovery artifacts.

Codex also keeps private non-secret binding history at
`<HOME>/.cairn-memory-profile/binding.json`. It retains current and retired pair roots,
so losing both coordination and a root cannot authorize a replacement key or legacy
adoption. Invalid history fails closed. Hooks and status never register either client.

### Identity creation and crash recovery

The key publisher records its creator in private `created-by` JSON (0600): version,
client (`claude` or `codex`) and a non-secret identity fingerprint. It is creation
evidence, not registration. A newcomer Claude beside a Codex-created standalone
root needs explicit pairing, with either set or unset plugin data; it sends nothing
and mints nothing. The established client reports `pairing_needed` when another
client is declared or detected; Codex-only use explicitly sets `usesClaude: false`
and stays `single`. Unreadable creator evidence reports `state_unreadable`.
Older keys without a creator record keep the legacy rules. Publication durably
stages the secret and creator intent before linking the key under `.project-key.lock`.
A retry keeps any published winner. A successful key probe or publication removes
leftover staging and recovers a dead publication owner; live publishers retain
ownership. A missing key is never restored from staging: creation must pass the
normal mint gate, or explicit repair must supply the original backup. Read paths
never write creator records or registration.

Interrupted setup is retried with the same explicit call. Pending initialization
reuses its winner without demanding adoption; pending reset to the same root skips
the fresh-destination test. A matching reset receipt permits a zero-write retry,
returning `identity_reset`, `alreadyComplete: true`, `writes: 0`, and the disclosure.
Later setup operations supersede it atomically with their install-record write;
reset to the current root then refuses with `identity_reset_requires_new_root`.
Initialization retains the original pause flag across its barrier.
Unreadable key probes refuse with `state_unreadable`, rather than treating the key
as absent or skipping retirement.

## Controls and residual risk

| Risk | Control | Residual risk |
|---|---|---|
| Tool or file data is uploaded | Parser allowlists user/assistant text blocks | A user or assistant may paste file contents into ordinary conversation text |
| Credential is retained | Deterministic local redaction plus service redaction | No regex recognizes every possible secret; revoke any credential suspected exposed |
| Common project path is reversed | HMAC with a separate never-transmitted local key | The service still sees a stable opaque id and access timing |
| Inference becomes shared truth | No shared scope in automatic capture | A private inference can still be wrong; origin, confidence, and receipt remain visible |
| Service outage disrupts work | Bounded timeouts and fail-open hooks | Capture may be delayed until a later hook retry |
| Telemetry reveals content | Strict content-free schema; disable switch | Service sees IP-level network metadata inherent to an HTTP request |
| Deleted conversation text is saved again | Deleting a local conversation fences it; text deleted from every copy is never captured again | Local releases through 0.6.12: if the same conversation is also kept as a project copy, that copy is separate. A later session that continues the conversation can capture its messages again into the project copy. Delete the project copy too |

### Optional OpenAI classification transport

The source-runnable OpenAI adapter's classification method replaces only target
memory IDs and visible catalog-MOC IDs with short request-local aliases before
its provider count and generation calls. This reduces repeated wire literals; it
does not anonymize provider input or change the untrusted-source boundary. The
same memory content, MOC titles and metadata are sent, and identifier-looking
text inside content or titles is deliberately unchanged.

Memory and MOC aliases are role-separated and decoded only through maps closed
over one invocation. The reverse maps are not included in provider requests,
written to the local store or emitted in diagnostics/telemetry. Malformed,
unknown, cross-role and raw UUID output references fail closed before core can
persist a placement. The original durable IDs remain in core and SQLite. Other
model methods and the hosted plugin wire are unchanged. `store:false` and
ephemeral local maps do not guarantee provider-side zero retention; the provider
still receives the aliased request's personal text and ordinary network metadata.

## Disable automatic behavior

Run `/cairn-memory:pause` to pause both automatic capture and recall, and `/cairn-memory:resume` to restore them. Disable telemetry independently in plugin configuration. Uninstalling the plugin stops future local processing; use `forget_memory` or the hosted memory UI when available to remove already stored Memories.

Pause creates a persistent generation barrier. Workers from an earlier
generation cannot send later batches after the barrier. A request already
started before pause may finish; pause cannot retract transmitted content.

After resume, the first capture hook for each session establishes a new cursor
at its current transcript end and sends nothing. This deliberately skips all
unprocessed history at that boundary, including text written after resume but
before that first hook. Subsequent complete messages can be captured normally.
An incomplete line spanning the boundary is discarded through its newline.
This conservative rule also applies to sessions first encountered after a
pause and persists across process restarts. It prevents paused text from being
backfilled without retaining transcript paths or content in control state.

Malformed control state disables automatic processing. Session locks are not
stolen merely because they are old while their owning process is still alive.
Control and session state belong to one machine; sharing the state directory
between hosts or PID namespaces is unsupported.

Lock recovery leaves small token-specific `.reap-*` markers and owner files
containing only process ids and random tokens. These markers are deliberately
retained to prevent a delayed recovery attempt from deleting a successor's lock.
If a recovering process crashes before completing recovery, or an older client
left an empty/malformed lock, acquisition may time out until manual recovery.
First stop all Cairn workers and Claude sessions that use this state directory;
then inspect and remove only the affected stale lock and its matching recovery
artifacts. Keep `control.json`, `paused`, cursor files, and identity keys intact.
Automatic hooks remain fail-open; explicit control commands report failure if
they cannot acquire the control lock.

## Proposed session episodes (local core)

This is the explicit threat-model update for the proposed
[session-episode contract](plans/session-episodes.md), not shipped behavior.
Core opts in with `sessionEpisodes: {mode:'episode-v1'}` and v2 capture/staging;
`draftEveryBatches` defaults to 8 and accepts integers 2–16. The **one-brain
configuration** is the product setup in which one person's Claude Code, Codex and
chat tools share one memory. It enables episodes by default with automatic capture
and discloses their retention. Staging alone never enables durable episodes.
Hosted behavior/schemas and telemetry are unchanged.
Intentional diary entry is consent to organize an ordinary submitted source,
not permission to share personal content or authenticate its claimed roles.

| Added or expanded field | Threat, control and residual limit | Gates |
| --- | --- | --- |
| Session identity/key | Dedicated private-store HMAC over namespace/client/session, no new raw session or reverse map. Not reversible encoding, encryption or anonymity: stable linkage remains and key holders can test guesses; old receipts are unchanged. | E1 |
| Namespace/project, generation and origin/end signals | Cross-scope leakage or forged triggers can bypass entry controls or inflate call cost. Claude/Codex client contracts bind trusted metadata, stop/pause generations and real lifecycle signals. No thread IDs, personal fallback or shared scope; controls cannot stop other devices. | E1/E3/E6/E11 |
| Event/receipt/revision times, ordinals and draft markers | Reveal routines and may imply false chronology. Validate UTC, preserve unknown/partial time, keep scheduling counters and consumed-trigger markers local; submitted clocks are unauthenticated. | E3/E9 |
| Client key/display label | Reveals tool use or identifying prose. Bounded host-configured labels, no user/device/path/version data, exact namespace/client filtering; label is not authenticated identity. | E1/E2/E9 |
| Type/language, gist/outcome/step, correction pins and procedural tags | Sensitive diary/habit descriptions, unsupported claims or instruction injection. Bounded source-anchored interpretations and untrusted framing; no truth or execution authority. Only the freshly classified batch may skip extraction. Automatic tags require episode-v1; explicit remember tags work independently. Legacy automatic prompts/outputs/fields/digests remain unchanged without the option. | E2/E8/E10 |
| Retained source passages, anchors/digests and memory lineage | More personal text persists than memory extraction selects. Bounded selected passages survive temporary staging; conversation deletion suppresses derived memories and invalidates dependent episodes, including copied sources. Hashes are guessable and redaction is best-effort. | E4/E7 |
| Model/profile/prompt-version, policy, action IDs, gap and release/bypass status | Processing records may leak secrets or hide failure. Bounded nonsecret IDs/finite codes only, no raw errors/prompts/responses. Debounced attempts have durable caps. Capacity first releases oldest admitted episode-only backlog with explicit gaps, then bypasses new staging if needed; ordinary admission continues even under sustained interpretation failure. Content-free fences survive. | E1/E3/E4/E4a/E8 |
| Time/startup reads and tag revisions | May expose unrelated personal data or erase relationship evidence. Exact scope, hard budgets, group opt-outs, final freshness checks and untrusted-data framing; tag-only sidecar updates preserve conflict/rationale links. Host interpretation remains untrusted. | E9/E10/E11 |

The injected episode-interpretation port receives bounded redacted source text,
claimed roles, request-local references and untrusted prior editing context.
Metadata identities/timestamps/control tokens remain local; source text can still
contain personal information or undetected secrets. Drop oldest prior cited
sources first to fit the prompt, record exclusions, and never treat omitted
passages or prior prose as evidence. Additional configured-provider exposure is
bounded by the plan's per-session attempt formula. Reads use only a local exact
counter, with no generation. No paid call is authorized by this documentation.

Reuse the existing pause/cursor barrier above for all drafts, including lazy work.
Project stop fences unfinished work; entry producers must never backfill paused
text. Local controls cannot retract previously transmitted requests. Selected
passages have no automatic age TTL. Episode-mode staging's 24-hour deadline is an
upper bound on live payloads, not guaranteed retention: pressure can release
admitted-but-undrafted/failed interpretation evidence sooner. Normal release
still occurs atomically after admission and selected-passage disposition complete.
At capacity, release eligible episode-mode payloads oldest-first (staging time,
then client/event ID), record gaps and fence in-flight drafts; never reclaim
unadmitted or ordinary staged-v1 payloads. If space still fails, register the new
batch without episode staging and run normal extraction/admission, with a visible
gap. Releases, gaps and registration commit atomically; replay cannot repeat them
or restore text. No alternative source store or new model trigger is introduced.

Inspection distinguishes `released` from `not-staged`; both have null source views
and `expiresAt:null`, with content-free reason/admission/coverage metadata.
Completed replay survives release; deletion fences still win. Protected pending
admissions retain their lease/backpressure rules, and legacy staging is unchanged;
neither justifies rejecting a new episode-mode batch for episode staging pressure.
E4a requires >64 captures with N=16, two concurrent sessions, about 16 KiB payloads,
sustained interpreter failure, protected-capacity bypass and crash/restart tests.
Conversation deletion clears descriptive policy/correction metadata as well as
prose/sources. The legacy runtime conservatively forgets even multi-source derived
memories; RL-2 replaces that rule with D5's preserved-other-source cascade.
Existing namespace-wide staged purges and source-consumer invalidation still apply.

No new field enters telemetry, payload logs or raw exception text. E1–E11 require
fake-provider payload and persisted-row inspection on Node 22.16 and 24. Private
filesystem and old-process migration precautions remain; SQLite free pages,
journals, snapshots, backups and provider/caller copies may retain bytes. No
secure-erasure, complete-history or semantic-fidelity guarantee follows.

### SE-1 implementation boundary

The episode persistence/inspection, correction/deletion and explicit
procedural-tag subset above is now implemented locally. Episode
capture/interpretation now uses an injected port; trusted producer integrations
remain separate work. Opening the store eagerly upgrades to v17 in either mode;
staging alone still never enables episodes. Hosts must stop/drain older
connections before upgrade; already-open old processes are not retroactively
fenced. Feature-off access retains deletion/source fences. New retained passages
are source evidence, not receipts for remembered assertions. Capacity release
and bypass leave content-free gaps and no active expiry. Legacy conversation
deletion suppresses even multi-source/historical derived memories. RL-2
supersedes it: source-only memories are suppressed, others lose the deleted
receipts and stay. Inspection
and tag writes invoke no model. Existing source/prompt/receipt contents remain
unchanged when neither opt-in is used.

### Durable message identity metadata

Schema v16 adds `episode_messages`: episode/message identity, first and coverage
event IDs, and an HMAC-SHA256 digest of `["m1", role, canonicalText,
eventTimeOrNull]`, using the existing private episode key. No message text or
role is stored in this ledger. It prevents reused IDs from silently changing
evidence after staging release. It remains content-free lineage/digest/fence
metadata after conversation deletion; key holders can still test guesses, and
identifiers retain correlation risk. Registration and capacity disposition are
atomic. Episode-off captures leave the ledger empty. Upgrades do not backfill
earlier messages, so overlap detection starts with post-upgrade registration.
Provider payloads receive no ledger IDs/digests. Batch rows also retain bounded
message-ID membership to fence superseded owners. Explicit keep records action
identity, creation ordinal/time, source IDs, source revision/fence and a
classified admission result in a separate keep-action table. It neither archives
additional transcript text nor turns interpretation into evidence.
E1/E3/E5/E7/E11 cover these boundaries.

### Local time reads and startup context

Range reads and session-start context perform no generation, capture, draft or
queue drain. They expose only one exact owner/namespace; client filters use exact
equality. Event bounds remain unauthenticated, unknown intervals stay excluded
with an explicit marker, and incomplete or partial coverage remains visible.
Metadata pages retain whole records within a 64-KiB success envelope. Signed
cursors correlate store, scope and page position; they are not encrypted credentials.
Mutations invalidate pagination through the namespace epoch.

Startup sources are sent only to the caller and its injected local exact token
counter. Procedures carry complete retained receipts; steps carry all supporting
passages. The response frames both as untrusted recollection without execution
permission. Opt-in background adds current facts and context from either origin,
including agent-inferred facts no one has reviewed. Awaiting rows remain
excluded; reviewing decisions does not certify these other kinds. Complete
receipts prove provenance, not truth. When background items are returned, the
framing retains the full episode interpretation and execution-permission
warnings and adds that background may be inferred and unverified. Without
background content, the original framing is used. Background items omit
procedural tag sidecars. The existing groups fill first; background and its
warning use remaining space and may be omitted. `backgroundOmitted: true` is
included only if it fits. A requested but absent background group always means
incomplete, even without that marker. No background text is sent when the group
is not requested. Disabled groups contribute no content. A final atomic reread
fences changed epochs, identities, tags and sources after counting, including
background rows when the group was omitted. A
concurrent forget of an omitted item can still fail the call with a conflict,
consistent with SE-3; a fresh retry drops the item without returning stale text.
A host forwarding this response to a provider must reserve its own framing
headroom and treat all content as data. Read budgets do not establish relevance
or semantic support.

Explicit step closure retains only content-free action/identity replay markers
in the existing journal, with action IDs HMAC-bound using the private episode
key. Replays cannot close a different step or advance a read epoch. Descriptive
closure evidence remains source-bound and is cleared by source invalidation or
conversation deletion. Schema v17 adds read indexes only; these indexes add no
new source text or retention policy. Existing file, journal and backup limits apply.

### Local MCP episode access and explicit tags (SE-5)

Local stdio exposes sensitive episode prose, retained passages, time/client
metadata, memory lineage and sourced startup context only in the exact startup
namespace. Tool arguments cannot change owner/scope/project, receipt client or
session authority. Optional read-client configuration restricts time ranges and
all episode-ID actions; per-call client only narrows it. Startup context retains
the core's namespace-wide cross-client groups; the read-client flag is not a
general memory access boundary. Process configuration and database-file access
remain trusted local authority, not authentication against the file owner.

Access-only startup enables no capture, retention, interpretation or telemetry.
Automatic tags can be proposed only through an explicit keep request. Reads use
local token counting and never invoke provider generation.
Selected passages already retained by a trusted producer can persist without an
age TTL. Explicit keep is the only episode-management request that sends retained
text through episode-mode extraction/qualification/admission to a separately
configured model, including source-anchored model-origin procedural proposals;
it may incur charges and cannot retract prior provider copies. Generation flags
are configuration only until trusted producer binding; submitted capture remains
in legacy mode, even with that configuration present.

Strict schemas and bounded UTC/page/cursor/core-envelope budgets prevent authority
injection and unbounded responses. Mutation-stale cursors and revision guards
preserve freshness; no-op replay is inert. Returned instructions, steps, roles and
background remain untrusted data, never execution permission. Read-only/closed-
world MCP hints describe read operations; hints themselves do not enforce trust.
Startup framing explicitly warns that episodes are interpretations, not verified
facts/current assertions; returned background adds its inferred/unverified warning.

Procedural remember is explicit intent independent of episode generation. Its
anchors address the canonical explicit text receipt and require preference or
instruction kind. Metadata alone is not evidence. Tag-only edits preserve
conflict/rationale/qualification links and memory revisions, but do not certify
recurrence or semantics. Episode corrections pin sourced prose without changing
source text/admitted memories. Conversation deletion clears descriptive fields,
retained passages and steps, tombstones/fences the session, and invalidates
source consumers. The legacy implementation suppresses all derived live/historical
memories including multi-source deduplication; RL-2's D5 cascade instead retains
memories with other live receipts and removes only this conversation's receipts.
Unrelated admitted memories survive; existing namespace-wide staged purges affect
staging only, never raw conversations, and content-free replay fences remain.
RL-2 adds precise lineage and D6 forgotten-span exclusions; these are future
mechanisms, not a change enabled by this documentation. Neither forgetting nor
redaction guarantees physical erasure of journals, free pages, backups or prior
provider/caller copies. Hosted schemas/defaults and paid-pilot boundaries are unchanged.

### Automated Codex sessions and app-server clients

Automatic Codex capture and prompt recall cover interactive conversations only:
the Codex CLI/TUI (including the TUI on the shared app-server daemon since Codex
0.160), the Codex VS Code extension and the Codex desktop app. Automated sessions
are not captured or given recall unless you opt in: `codex exec` runs, and any
other program that drives the Codex app-server. Installer 0.5.1 decides this from
the verified transcript header. `source: "cli"` is interactive. `source: "vscode"`,
which the app-server records for every thread, is interactive only when its
`originator` is `codex-tui`, `codex_vscode` or `Codex Desktop`. `source: "exec"`,
and a `vscode` thread with any other or no originator, is automated. The
originator is the name the client reports to Codex, so it is evidence, not proof:
a program that deliberately reports one of those names is treated as interactive.
Updating the hooks for TUI capture therefore also enables capture and recall for
eligible VS Code extension and desktop app conversations. Only the bounded first header line is read for this decision.

Installer 0.5.0 skips automated `codex exec` sessions by default, for both
conversation capture and prompt recall. No recall request or context injection
is made for a skipped session. The installed launcher and detached worker use
the authorized transcript's first `session_meta` record (`source`, plus
`originator` for app-server threads), verified against the hook session ID and
supported layout; hook extras cannot override it.
Native Codex process ancestry also supplies a trusted exec marker, including the
`e` alias and exec parents of app-server children. This prevents `exec resume`
of an originally interactive thread from evading the default: Codex's
[resume writer](https://github.com/openai/codex/blob/rust-v0.160.1/codex-rs/rollout/src/recorder.rs#L938)
appends without replacing its original source header. Only the boolean marker
is retained in the trusted worker handoff; command arguments are never persisted.
From installer 0.8.1 (not published yet), the hooks of such a run also note the id of
its turn next to the position in the
conversation, without any text. The worker leaves that turn out when it later
sends what the person said, and holds replies back until the person's next
message.
Missing, partial, unsafe or unsupported headers fail closed. This also means an
interactive prompt with no verifiable transcript header receives no recall.
No transcript enumeration or native credential read is added.

`npx @cairn-ink/memory config --codex-capture-exec on` explicitly enables both
capture and prompt recall for exec sessions, with the same masking, length,
pause and quota controls as interactive sessions. Use `off` to disable it.
Legacy installs with no stored setting inherit the off default; setup reruns
preserve the setting. Status mentions exec only when opted in. Changing the
setting revokes queued worker generations and keeps the existing daily cap and
usage. Older frozen runtimes must be updated through stopped-host setup before an exec
setting is changed; config refuses without changing configuration and prints the
exact setup command. This changes installed hooks only; explicit MCP tool calls
remain explicit.

### Hosted 0.2.0 client boundary

The Codex discriminator identifies filtered user/assistant conversation text;
it admits no tools, credentials, metadata or transcript paths. While a new copy of
Codex awaits a check, or if the check fails to run, Cairn still saves readable
messages from eligible conversations, unless a check on this computer has already
found a changed format. Prompt recall waits for a successful check. An unreadable
user message is skipped, and so are replies until the next readable one.

A known format change blocks saving even after Codex replaces itself, until
the running copy passes a check or Cairn is updated. If the update can read the
new format, chats with a recorded position catch up from there. Chats opened
during the block start at the first hook after the update. A pause, a new
sign-in or a change of project still excludes earlier text. The worker asks
again before each request whether saving is still allowed. The warning about
skipped content uses a private count, time and reader version. It contains no
message text or conversation identifiers.
Telemetry stays disabled for
Codex. Session-start may return owner-bound episode sources, memory receipts and
accessible claimed commitment provenance, all untrusted and budgeted together.
These fields can contain personal text; clients must not log response bodies.
Codex workers consume enforced hosted pause state and establish pause-generation
EOF boundaries; Stop/PreCompact foreground performs no remote pause query.
Codex prompt injection is on for hosts that pass the check, with an owner-private
kill switch. Startup context remains disabled pending a qualified local tokenizer
and sibling context acceptance. MCP recall is available.

Codex browser hook credentials are private 0600 plaintext under a 0700 config
directory, separate from MCP authorization; save/verification precedes delivery
ACK. They never enter config.toml, argv, child environment or logs. A hashed,
versioned runtime survives npx cache removal. Disable/uninstall removes all owned
registrations across node/runtime upgrades; uninstall also removes its credential,
runtime and endpoint policy, retaining memory/key/MCP. Codex uninstall also unpairs
pending/completed bindings and verifies Claude is enabled at its original root/key;
no new identity is minted. A private token-free uninstall ownership receipt survives
failed restoration and is removed after success; another config home cannot use
its absence to detach that binding. Failed recovery is explicitly nonzero while Codex
credential/state cleanup continues; unsafe policy paths are reported and never
followed. Claude status alarms only on observed endpoint problems, not absent or
stale healthy Codex observations. This local policy caps only
Codex workers. Missing/incompatible Claude plugins use an explicitly disclosed
standalone Codex target, preserving Claude keys/config. Pairing delivers only the
shared identity record; same account/endpoint remains the person's choice. Local
deletion does not revoke a server credential.

Hosted automatic recall and capture in both clients also require a freshly
validated, enforced `/api/memory/pause-state` observation. Recall observes
once immediately before its fetch, in Claude after project and quota preparation;
output checks only the local published pause barrier (in-process state on native
Windows). A fetch that is sent again observes again.
A recall already in flight when you pause can still complete for that one prompt;
nothing is sent after the pause is seen by that hook. Capture and its detached
worker retain their initial and pre-dispatch observations, in both clients. For
Codex, this describes the hooks of installer 0.8.1, which is not published yet.
Unavailable state blocks both operations. The foreground capture launcher does
not fetch hosted state; its detached worker performs the observations.

On Linux and macOS, pause publication and final request or context-write
admission share one filesystem gate, acquired before the local control lock.
Pause authority is committed only under that gate. Once a pause is recorded on
this machine, no request starts after that; work already admitted in another
process may complete. Context not yet admitted is suppressed. A content-free
pending marker keeps new admissions closed while pause publication waits,
including after a process restart.

Resume permits new work only after local publication. Local rotation and durable
pause publication precede a matching completion receipt; incomplete publication
never authorizes work. The publisher
continues waiting until it holds the gate or its process budget ends. A live
holder suspended by the operating system can delay publication indefinitely;
the admission deadline is cooperative and cannot bound OS suspension or disk I/O.

Final admission retains synchronous owner-checked reads of local authority and
checks for pending observations. The unchanged path adds no network call or
fsync. Network completion and the drain of an admitted output happen after the
gate is released.

A fixed high-water checkpoint and the latest immutable intent/receipt retain
crash authority across restarts. Changed observations prune dominated records
only after their replacement authority is durable; interrupted compaction is
repaired on a later observation. Successful cycles retain two journal files,
and repeated failed rotations retain only the highest pending intent. Availability
diagnostics never authorize dispatch. Complete, unchanged observations add no
durable writes before recall. Resume retains the hosted generation and permits
work only after publication.

Recall still aborts new work at 3,500 ms on the process clock, and output must
start before 3,450 ms. An admitted pipe write may finish draining after the abort;
only that pending write delays forced exit. A permanently blocked reader is
abandoned at the backstop: 3,750 ms from the process clock origin, reserving
100 ms for spawn-to-origin latency and 150 ms for exit before the host's
4,000 ms timeout. First-prompt classification and diagnostics cannot use the drain
window. These are cooperative
timers: process suspension can delay them, and regular-file stdout is synchronous,
so a slow file write blocks the event loop and cannot be preempted by a timer.

The Claude plugin selects a portable capability on native Windows. On native
Windows, pause is checked right before every send, and a request that had already
started when you paused can finish. Observation authority there is
process-local: a delayed older active response in another hook can still authorize
a send after a different process has observed pause. Each observation validates
the full contract, enforcement, generation ordering and pause transitions.
Capture cursors persist the hosted generation and target and establish a fresh
EOF boundary when either changes, including after pause/resume and for old
detached handoffs. Before any capture and only when hosted tags are absent, the
first prompt can authorize bytes appended after one transcript-size snapshot at
hook entry, using only that recall's validated active observation. This adds at
most one stat, with no transcript read or extra network call. A prompt record
already on disk at that snapshot is conservatively omitted. Later prompts never
add or refresh these tags. From plugin 0.3.14 a new conversation (session start
`startup` or `clear`) whose transcript does not exist yet can be captured from its
first byte: the start hook records the account hash, the hosted generation last
seen for that account and the local generation, and the first capture uses the
start only when all three are unchanged. A pause, another account, a resumed or
forked conversation, an unknown source or an existing transcript leaves the first
capture at EOF. From 0.3.16 a capture that would establish EOF this way goes on from its old
position instead and sends only turns whose note in `turns-seen` names the same account, local
generation and hosted generation and was made before the turn's first line was in the
transcript, and the turns after such a one. Text waiting under one account is not sent to another one, from
0.3.15 on every system: when the saved position names another account, the conversation
goes on from the end of its transcript. The next session start does that, the next
prompt when the start could not, or else the next save, before it asks the network for
anything; the turn that is just ending is then normally left out as well. This does not separate two
windows that have the same conversation open under two accounts at the same time. The plugin sees only the token, so a new token of the
same account counts as another account. On Linux and macOS a position from before 0.3.15,
or one recorded while there was no token, names no account; it belongs to the account that
uses it first. The rules for a pause stay the same: text that waited when memory was paused
is not sent afterwards. A denied observation,
busy capture lock, unknown byte
boundary or insufficient recall cleanup time leaves the first capture to establish
EOF; Stop still requires a fresh observation matching both tags. POSIX-only
availability diagnostics and root revocation checkpoints are skipped there. Other platforms never
select this mode after a lock error. Non-HTTP local integrations retain their
existing behavior.

Upgraded Claude honors the shared hosted quota gate as the explicit D1 exception.
The selected private root retains `hosted-quota/<target digest>.json` and its
process-owned lock/recovery files. The 0600 record contains only version, a finite
operation states, reset/null, cooldown deadline and resumed-attempt PID/token/
deadline; no conversation, raw error, credential or
session ID. The digest binds the configured endpoint within the owner-bound root (or an
installer-supplied target ID), is sensitive identity metadata, not anonymization.
Credential rotation does not reopen the gate. The fallback conservatively gates
all credentials for that endpoint within the root; account migration needs setup.
Paired clients must share both root and target identity. Recall and capture have
separate gates within that target. Only verified refusal closes an operation;
normal interrupted requests retain normal retries. Resumed probes carry an
owner PID, token and deadline; stale markers restore their prior refusal.
Unrecognized 429 persists a bounded per-operation cooldown (Retry-After capped
at 24 hours, otherwise five minutes), which expires automatically. Resume clears
cooldowns and repairs malformed regular owned state. Pending cursor/event identity
is preserved. Status shows validated quota reset or “reset unknown”, or the
cooldown deadline; Retry-After never supplies a quota reset.

Gate publication uses a flushed temporary file and atomic rename, consistent
with standalone creator files; it does not promise power-loss durability.
Linux/WSL gate leaves are 0700/0600 and creator-owned. Native Windows standalone
relies on host ACLs; no shared private-state API or directory-fsync rule is
changed, and Windows pairing remains unsupported. Platform shims do not prove
native Windows/macOS acceptance. H5's hosted pause publication and CX-5's
observation remain separate gates. See [protocol 0.2.0](protocol.md#hosted-protocol-020).

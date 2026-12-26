# Cairn.ink Memory for Claude Code

Cross-session memory that keeps receipts. This plugin recalls relevant private context before a
prompt and captures durable user/assistant conversation context after a turn. It reads the
Claude-provided transcript path and working directory only to process the transcript and derive an
opaque project id. It does not read arbitrary project files and excludes tool-result/tool-use
blocks. Ordinary conversation text, including pasted files, terminal output, paths, or repository
names, can still be sent to the configured service.

## Install

With Node ≥22.16 and the Claude Code CLI:

```sh
npx @cairn-ink/memory setup
```

This checkout prepares installer **0.5.3**; publication is a separate step.
Try it with `node packages/setup/bin/memory.mjs setup`. The plugin is 0.3.16.
Setup asks about new tools, updates connected tools, and uses one browser sign-in
when connecting both. The default server is cairn.ink. Conflicting servers or
memory IDs present a choice; non-interactive conflicts change nothing.
Automated `codex exec` runs skip capture and prompt recall by default; opt in with
`npx @cairn-ink/memory config --codex-capture-exec on`.
Setup never reads or imports Claude Code's native secrets.
Claude first, Codex added later: one new browser approval in the same account.
Codex first: reuse its installer-owned sign-in when adding Claude.
Use `--client claude` to
restrict setup to this plugin. Setup prints the plugin and installer versions
separately and saves credentials through stdin. Enter the displayed code on
`/device`; use `--no-browser` to open it yourself or `--client claude --manual-token`
for hidden PAT paste. Existing credentials and endpoints stay unless
`--reauthorize` is specified; that run reports replacement. A kept credential plus
`--endpoint` requires `--reauthorize`, while `setup --dry-run --endpoint X` remains
a read-only preview. Legacy MCP removal requires confirmation after
configuration. `setup --dry-run` previews locally; unscoped `status` reports both
tools. Non-TTY unscoped setup never auto-consents or installs.
[Installer details](../packages/setup/README.md)

Manual fallback inside Claude Code:

```text
/plugin marketplace add Cairn-ink/cairn-memory
/plugin install cairn-memory@cairn-memory
```

1. Create a personal access token in Cairn.ink settings.
2. Add the `Cairn-ink/cairn-memory` marketplace.
3. Install `cairn-memory@cairn-memory` and supply the endpoint and token when prompted.

See the repository README for exact commands, privacy guarantees, and local development.

The plugin has no npm dependencies. It needs Node.js 22.16 or newer on the search path of Claude Code,
which itself may run without one. Without Node.js nothing is saved or recalled: a terminal shows
`Executable not found in $PATH: "node"`, and the editor extension shows nothing. From 0.3.16 the plugin
says so when it is started with a version that is too old for it (before 18.17, or 20.0 to 20.2).
The Cairn connector in the plugin also gives Claude tools to save, find, read and forget single
items: `save_to_cairn`, `find_in_cairn`, `read_from_cairn` and `forget_in_cairn`. Finding and
reading can also give Claude the original words of your saved conversations. From 0.3.16 it
connects to the endpoint in the plugin's settings and sends the token from there in a header of its
own, `X-Cairn-Claude-Code-Key`. So the tools work without another sign-in after setup, also while
automatic memory is off or paused. Without a token the header is empty, and `/mcp` offers the
sign-in in the browser. A sign-in there comes first; when it ends, Claude Code goes on with the
token. (The token is not in `Authorization`, because Claude Code then offers no sign-in at all.)

## Privacy controls

- Automatic capture is off in a new installation. It starts only after you turn automatic memory
  on, in the plugin's settings or with `npx @cairn-ink/memory setup`.
- Only textual user and assistant message blocks are allowlisted. From 0.1.1, user-role records that
  Claude Code writes itself are not sent. That covers meta records (local-command caveats,
  image-source notes), compaction summaries, records carrying a tool result, and text that starts
  with a Claude Code wrapper (slash-command, local-command or bash-mode output, and similar). This
  includes retries of a window 0.1.0 had queued before the upgrade. Anything 0.1.0 already delivered
  stays with the service. Assistant text is unchanged. Details and limits are in the repository's
  `docs/privacy.md`.
- From 0.3.15, what you say while a turn is running is sent too: text you type in between, your
  answers in menus with the question, and plans you approve or send back. See
  [What is saved](#what-is-saved).
- From 0.3.15, runs that a program starts (`claude -p` or the Agent SDK) are not saved.
- From 0.3.15, the turn in which Claude calls Cairn to forget, delete or correct something is not
  saved.
- From 0.3.16, what you type while saving is off, without a token or under another account is never
  sent later. See [Which turns are sent](#which-turns-are-sent).
- Supported credential shapes are replaced locally with `[REDACTED]` in capture text and automatic
  recall queries before transmission; unrecognized secrets may remain.
- Automatic recall sends the redacted current prompt, bounded to the protocol query limit, to the
  configured service.
- Project paths are hashed locally into an opaque scope id.
- Prompt recall sends the host's `session_id` only when it matches the 1–200
  character ASCII allowlist (`A–Z`, `a–z`, `0–9`, `.`, `_`, `:`, `-`). Invalid or
  unavailable ids are omitted. The server stores only an owner-scoped SHA-256
  hash. Models never supply this id, and it is never logged or sent in telemetry.
  Only the exact old recall schema rejection permits one retry without the field.
- `/cairn-memory:pause` and `/cairn-memory:resume` control automatic capture and recall.
- `/cairn-memory:status` reports state without printing the credential. From 0.3.15 it also says when
  nothing can be saved because other accounts on the computer can change the plugin's data folder. It
  still says active when the whole folder belongs to another account.
- Automatic memory requires HTTPS for remote endpoints; plain HTTP is accepted only on explicit
  loopback hosts for local development. The tools use the same address from 0.3.16, but nothing
  checks it for them, so write `https://`.
- Content-free telemetry can be disabled in plugin configuration. Its schema accepts only event
  name, plugin version, platform, and a random installation id.
- Context-read asks the service for a compact set of memories first when the service supports it,
  and falls back to plain recall when the service refuses it. From 0.3.16 it waits as long as plain
  recall does, up to 2.5 seconds, and does not ask again when that time has run out
  ([what that means](limitations.md#when-cairn-does-not-answer-in-time-0316)). Where the service offers them, short excerpts from
  your saved conversations come with the memories. It is on by default. Set `context_read` to
  `false` in the plugin configuration and the plugin will skip all reads and writes of its
  context-read state file. Recall then behaves as in earlier versions.

The optional context-read state file introduces a new way for the hook to stall. A read of that
file can block on a network home directory when another client holds a lock, or in a files-on-demand
folder when the file has been evicted. The hook does not wait for that read, so it sends plain recall
and writes its result on the same schedule as with `context_read` off. The process can only exit once
the read returns, so Claude Code may stop it at its timeout. Turning `context_read` off avoids this
stall. When `UV_THREADPOOL_SIZE` is set and its leading signed decimal integer is not between 2 and
2147483647 (for example empty, `0` or `1`), the hook behaves as if `context_read` were off. A stall
of the whole plugin data directory affects every plugin state file and behaves as in earlier
versions.

Hooks fail open: timeouts, auth errors, and service outages never block normal Claude Code work.
Explicit pause/resume commands report control failures rather than claiming success. From 0.3.16 a
pause that did not happen begins with "Cairn is NOT paused", and pause reads the switch again before
it says that it is paused. Where Claude Code and Codex share one memory, the three commands now move
and show the shared switch; before, they only answered `pairing_needed`. After resume,
sessions with a boundary from before the pause skip their unprocessed history; later complete messages are eligible.
On Linux and macOS, new sessions can be captured from their start, excluding copied
history, when the synchronous start hook finishes within its budget and validates
active local control. If the transcript is missing at start, this also requires locally
published active hosted authority; unknown pending starts remain conservative after a
pause. Existing transcripts still use only local control for their start boundary.
From 0.3.15, when the start hook ran out of its one second, for example on a very busy
computer, the hook of the first prompt can write that record instead, by the same rules. The
prompt itself is not in the transcript yet at that moment. It does so after recall, if less than
3.25 of its 3.5 seconds have passed, and only when no save of this conversation has left its mark.
An existing empty transcript then needs only local control, like any existing one; messages copied
into it are told apart by their time.
On native Windows, from 0.3.14, a new conversation can be captured from its start too, by the
rules in the native Windows section below.
Known gaps, which skip a turn and never send paused text: the first new session after
a hosted resume, started before another session on this computer has seen the resume,
loses its first turn; and on
an account that has ever paused, the first pause check after installing or upgrading
skips the turn then in progress in each open session. From 0.3.16 the plugin keeps the state of
the website's pause for each account, so this can also happen the first time you use another
account on this computer. A pause of one account does not stop another one. After a hosted resume, each open
session's first turn may not be captured, and the first prompt may get no recalled memories.
Requests already started before pause may still finish.

Hosted recall and capture require a freshly validated, enforced pause state.
Claude recall observes it once immediately before fetching, after project and
quota preparation, then checks only the local published barrier before emitting
context (in-process state on native Windows). A recall already in flight when
you pause can still complete for that one prompt; nothing is sent after the pause
is seen by that hook. Capture and its detached worker keep their initial and
pre-dispatch observations. Paused, unavailable, unenforced or regressing
observations block that operation. The foreground Stop/PreCompact launcher makes
no hosted request; its detached worker performs the observations.

On Linux and macOS, pause publication and final request/output admission share
one filesystem gate, acquired before the local control lock. Pause authority is
committed only under that gate. Once a pause is recorded on this machine, no
request starts after that; work already admitted in another process may complete.
A content-free pending marker keeps new admissions closed while pause publication
waits, including after a process restart. A suspended holder can delay publication;
resume permits work only after local publication. A high-water checkpoint and
crash-safe pruning bound completed journal history without warm-path fsyncs.
Shared observations apply across paired clients; the local daily cap remains
specific to Codex.

Recall aborts new work at 3,500 ms and admits output only before 3,450 ms.
Only an admitted pipe write may drain until the 3,750 ms process-clock backstop,
reserving 100 ms for spawn-to-origin latency and 150 ms for exit before the
host's four-second timeout. First-prompt classification and diagnostics cannot
use this drain window. These cooperative timers cannot preempt process suspension
or a synchronous regular-file output write.

On native Windows, pause is checked right before every send, and a request that
had already started when you paused can finish. This mode uses process-local
observations: a delayed older active response in another hook is not revoked by
a different process's observation. Capture cursors retain the hosted generation
and target; after either changes, the first capture skips to EOF so paused-period
text is not uploaded after resume. On upgrade, a Windows hosted session with
missing or invalid cursor authority also skips its pending bytes through that
first capture's EOF, even at generation zero. Before any capture and only when
hosted tags are absent, the first prompt can instead authorize bytes appended
after one transcript-size snapshot at hook entry. Authority comes only from that
recall's validated active observation; a later prompt never adds or refreshes it.
From 0.3.14, a new conversation is captured from its first turn. When it begins
(session start `startup` or `clear`) and its transcript does not exist yet, the start
hook records three things: a hash of the endpoint and token, the website pause
generation last seen for that account, and the local pause generation. The first
capture begins at the first byte only when all three are still the same. It begins at
EOF, as before, after any pause, under another account, for a resumed or forked
conversation or an unknown source, for a transcript that already existed, and when the
start hook ran out of its one second. Generations only go up, so an unchanged number
means that no pause happened in between. The number comes from `hosted-pause-seen.json`,
which captures keep up to date; only the first use of an account on a computer asks the
service once, inside the start hook's budget. A start is recorded only while automatic
memory is on and not paused, and never with `CAIRN_MEMORY_CAPTURE=off`.
From 0.3.16 a capture that would begin at EOF looks at the notes of the turns instead
([Which turns are sent](#which-turns-are-sent)), if Claude Code gives its hooks the id of
the turn. It goes on from its old position and sends the turns whose note was made before
their first line was in the transcript, under the same account, local pause generation and
website pause generation, and every turn after such a one. Turns from before a pause or
during one stay out. So the first turn is saved also when the start hook ran out of its
second, in a forked conversation, and after a resume.
For each message the prompt path adds at most one stat and, from 0.3.16, one or two small notes,
with no transcript read or extra network call.
A prompt record already on disk at that snapshot is conservatively omitted.
A denied observation, busy capture lock, unknown byte boundary or insufficient
recall cleanup time leaves the first capture to establish EOF. Stop still requires
a fresh observation matching both tags. Linux/macOS upgrades and local capture
retain their existing behavior. POSIX-only availability diagnostics and root
revocation checkpoints are skipped.
This capability is selected once by platform, never after a Linux/macOS lock
failure. Windows coverage uses injection only. Non-HTTP local integrations are
unchanged. See [privacy details](privacy.md) for the commit point and
content-free journal recovery rules.

Capture is handed to a detached worker so it survives the end of the session without delaying
Claude's response. The launcher pipes only session id, transcript path, working directory, a
content-free control generation and, from 0.3.15, the hook's name and, when they are known, the
transcript's size, the id of the prompt and a hash of the last answer directly to the worker. From 0.3.14
Claude Code waits up to ten seconds for the launcher (`timeout` in `hooks.json`) instead of one:
on a busy computer Node alone can need longer than a second to start, and the save was then lost.
It normally takes a fraction of a second. The worker environment adds `CAIRN_MEMORY_STATE_DIR` and, when supplied by the launcher, the
pairing-record option; it does not carry conversation text. See the repository security policy
before reporting a possible privacy issue. Unpaired hooks ignore that state-directory value; only
paired launcher handoffs validate it.

### What is saved

A save normally takes one turn: from your message to the end of Claude's answer. Turns that could not
be saved before go with it. Claude Code asks for the save a moment before it writes the end of that
answer. When it names that answer, the save waits for it, for about three seconds at most; an answer
that comes even later normally goes with the next save. The next message, if it is there already,
belongs to the next save too, as far as Claude Code names the turn of a line (from 2.1.73).
Both need the length of the transcript at the end of the turn. In the rare case that it could not be
read, the save takes what is there. Before a compaction, Claude Code may ask for a save in the middle
of a turn; the last request of that save says so, because the turn is not over. A save like that which
failed before it had settled what to send no longer says so when it is made up.

| In the conversation | What Cairn gets |
| --- | --- |
| Your message | your words |
| Claude's answer, and what it writes along the way | Claude's words |
| Text you type while Claude is working | your words |
| A menu that you answer | the question as Claude's words; the options you chose and what you typed as yours |
| A plan that you approve | the plan as Claude's words; "Approved." (「核准。」 for a plan in Chinese) and what you typed as yours |
| A plan that you send back with a reason | the plan as Claude's words; "Not approved." (「退回。」 for a plan in Chinese) and your reason as yours |

Not saved: every other tool call and result, the options you did not choose, option descriptions and
previews, thinking, what a subagent does, turns that use one of Cairn's own commands, and the turn in
which Claude calls Cairn to forget, delete or correct something. What was saved before that call
stays, for example an earlier turn in which Claude asked whether to delete it. Also not saved yet:
what you type after another slash command, and the reason you type when you refuse an ordinary action.
Menus and plans need a Claude Code version that records who answered them (seen from 2.1.307).

Each memory that Cairn adds to a prompt shows a date: the day it was saved, by the calendar of your
computer, or in the compact form the day of the conversation it comes from ("undated" when that is
not known).

### Which turns are sent

From 0.3.16 a turn is sent only if one of the plugin's hooks saw it while it was to be saved: with
automatic memory on and not paused, a token, and `CAIRN_MEMORY_CAPTURE` not `off`. What you type
while saving is off is never sent later, also not when you turn saving on again and go on with the
same conversation. That holds when the plugin itself was disabled, too: nothing has to notice that
saving is off, because without a note a turn stays out. It also holds for what you type under
another account, or before there was a token.

Two hooks can leave that note: the one that runs when you send a message, and the one that runs when
the turn ends. One of them is enough. When neither could, for example on a very busy computer, the
turn is not sent. `/cairn-memory:status` shows how many of your turns were left out in the last seven
days, for whichever reason. When `CAIRN_MEMORY_CAPTURE` is `off` during a part of a turn, and one of
the hooks runs in that time, all of that turn stays out.

Messages that you send while Claude still answers begin the next turn together. Their hook runs when
you send them, before that turn has an id, so the plugin also notes a hash of the words. The answer
is sent only when every one of these messages was noted that way, and nothing of the turn when
Claude forgets something in Cairn in it. When you stop that turn with Escape, it fails, or you close
the window, normally no hook learns which turn it was. Then only the messages are sent, and not what
Claude had already answered ([details](limitations.md#which-turns-the-claude-plugin-leaves-out-0316)).

The notes are empty directories in `turns-seen`. A name holds a hash of the session id, a hash of the
id that Claude Code gives the turn, and a hash of the pause generation and account, or `off`. The
note of a message also holds the transcript's size at that moment. A message leaves a second note, with
a hash of the session id and the words in place of the turn's id. There is no text, path or id. The
notes of a turn are removed after it was saved, except those of the last one, which can still go on. A
note of words counts once: it is removed when its message was saved, or otherwise when you sent
a later message while Claude was not answering and it was saved. All of them are removed when automatic
memory is turned off, and any that is older than 30 days. An empty
directory in `turns-left-out` holds the time of a save and how many turns it left out, for seven days.

This needs a Claude Code version that gives hooks the id of the turn (from 2.1.196). With an older
one the plugin works as 0.3.15 does. A conversation in which saving was only off for a while is then
sent from where the last save ended, with what you typed in between.

### Runs that a program starts

From 0.3.15, runs that a program starts (`claude -p` or the Agent SDK) are not saved. What a program
tells Claude to do is not your conversation. Cairn still adds memories to their prompts. To save
something from such a run, let it call Cairn's own tools. When you and a program use the same
conversation, only your turns are saved.

### Saves that did not get through

Before the launcher starts the worker it leaves a record that this turn is due, and the worker
removes it once the turn is saved. When it could not be saved, for example because the service did
not answer or the computer was shut down, the record stays and the turn is made up: by the next
save of the same conversation, which goes on from its last position, or when you start a new
conversation in the same project folder (at most five conversations per start, newest first; records
end after 30 days). A new conversation sends only the text that was due then, or up to the end that
the failed save had noted for itself. What you typed after it, for example with
`CAIRN_MEMORY_CAPTURE=off`, is not part of it. From 0.3.15 the plugin only looks there, on your
computer, whether the same turn went on to forget something in Cairn. It makes up nothing after a
pause, on the website or here, under another account or token, or after you turned automatic memory
off. What a version before 0.3.16 could not save is made up once after the update, by the rules of
that version.

The records are empty directories in `capture-due`. A name holds a hash of the session id, the
transcript's size, and a hash of the pause generation and account; there is no text, path or session
id. A launcher that never received its input leaves an empty directory with only the time in
`capture-missed`. That turn is saved with the next turn of the conversation.
`/cairn-memory:status` shows how many conversations still have a turn to be saved, and how many
saves could not start in the last seven days.

### When the account changes

What one account could not save is not sent to another one. Every saved position names its account
by a hash of the endpoint and token (native Windows from 0.3.14, every system from 0.3.15). When you
restart Claude Code under another account and resume a conversation, Cairn goes on from the end of its
transcript, so your next turn is the first one that the new account gets. If the start hook could not
record that, for example on a very busy computer, your next message does. If that fails too, the save
does it, and the turn that is just ending is normally skipped as well. A hook or save that the first
account had already begun by then normally changes nothing any more.

On Linux and macOS, turns that a version before 0.3.15 could not save name no account. They belong to
the first account that uses the conversation. Whose they are changes nothing about a pause: what was
still waiting when you paused memory is not sent afterwards. What you typed before there was a token
is not sent from 0.3.16 on ([Which turns are sent](#which-turns-are-sent)).

One case is not covered: the same conversation open in two windows under two accounts at the same
time. See [limitations](limitations.md#what-the-claude-plugin-reads-during-a-turn-0315).

Cairn sees only the token. A new token of the same account, for example after you signed out of
Claude Code and ran setup again, counts as another account: turns that were not saved before stay
unsaved. Running setup again while the token is still there keeps the token.

### When the token is missing

Signing out of Claude Code deletes every plugin's saved secrets, including Cairn's token, and signing
in again does not bring them back. From 0.3.14 a conversation that starts without a token says so in
one line, in English or Chinese, with what to do. In the editor's panel the line comes with your
first message, because the panel does not show what a hook says at the start. It appears at most
once in 24 hours, or only once if automatic memory was never set up (the empty directory
`automatic-memory-reminder` keeps the time). Nothing is said with `CAIRN_MEMORY_CAPTURE=off`, in
runs that a program starts (`claude -p` or the Agent SDK), in Claude Code on the web (from 0.3.15:
nobody can run setup there), or after you turned automatic memory off yourself.

If automatic memory was in use before 0.3.13, the update to 0.3.13 or later saves the
**Automatic memory** option as on, once. From 0.3.14 this also works when the token was missing at
the update and came back later, and when there is no `claude` command on the search path, as with
only the editor extension: the plugin then asks the program that runs the session. It never turns
the option on for someone who has chosen a value, has had it on and turned it off, or has never used
automatic memory.

### Turn off capture for a session

Run `export CAIRN_MEMORY_CAPTURE=off` in your shell before starting Claude Code.
For a per-project opt-out, put the following `env` setting in the project's `.claude/settings.local.json`.

```json
{"env": {"CAIRN_MEMORY_CAPTURE": "off"}}
```

The project setting reaches hooks only when Claude Code loads the project's settings in a trusted
folder. A shell export always reaches the hooks.

Cairn sends no turns for capture while the setting is in effect. Recall still works. From 0.3.16 you
can resume the session without the setting: only what you type from then on is saved
([Which turns are sent](#which-turns-are-sent)). With an earlier version, or a Claude Code version
before 2.1.196, keep the setting in place for the whole session, or Cairn can capture turns written
while it was off.
Only the exact value `off` turns capture off, and `/cairn-memory:status` shows when it is off.

## Explicit pairing (0.1.2)

Standalone Claude keeps its existing key and root. Leave `pairing_record` unset unless you have
explicitly adopted a shared Cairn root. Set it to the absolute
`~/.cairn-memory-clients/pairing.json` path in plugin configuration after both clients/workers are
stopped and the shared binding is prepared. The option reaches hooks as
`CLAUDE_PLUGIN_OPTION_PAIRING_RECORD`; setup tooling is not shipped here. Both clients must be
configured before the shared binding becomes active.

`pairing_needed` means a newcomer is disabled, or an established client retains its own key while
sharing awaits confirmation. `paired_key_missing` disables both clients' memory without blocking
host work. Do not generate a replacement key: restore the original 0600 backup with both clients
stopped, then verify project IDs. An explicitly confirmed identity reset changes scope and requires
fresh adoption.

Paired pause/resume uses one shared generation and discards paused history at EOF. Old workers must
be stopped during pairing. Shared state across PID namespaces is unsupported. Pairing supports Linux
within one PID namespace and macOS; native macOS host behavior and Claude configuration on real
hosts remain to verify. See [privacy](privacy.md) and the
[shared API](../integrations/client/README.md) for state and recovery details.

Distinct Claude plugin-data roots keep separate keys and pause state. With `CLAUDE_PLUGIN_DATA`
unset, Claude uses the default root as 0.1.1 did and can share its key and pause. A different
profile from the registered one runs as `standalone_unregistered`; it does not adopt that
registration. Only when no active or retired Claude registration exists may a keyless profile use
evidence of pre-0.1.2 Claude use in the legacy default root.

macOS setup-lock boot estimates tolerate two seconds of sampling drift. A wall clock step larger
than two seconds while a lock is held can make a live owner look stale; setup lock holds are short,
and native host verification is pending.

An explicitly delivered record for another profile fails with `pairing_record_mismatch`. Hooks still
exit successfully without memory requests; status and explicit controls report the mismatch.

Reset retains Claude's profile ownership even when Codex is primary. With Codex as primary, that
Claude remains disabled with `pairing_needed` until explicit re-adoption; a stale delivered record
reports `pairing_record_missing`. Setup profile conflicts report `claude_profile_mismatch`, distinct
from wrong-record delivery.

Every binding operation also writes private `<profileRoot>/.cairn-memory-profile/binding.json` (0600
inside a 0700 directory), containing version, profile root, bound root and a non-secret identity
fingerprint. It contains no key or conversation data and is never transmitted. Both reset primaries
rewrite it to the new root. Clearing an option does not remove it; CX-2 has no leave API. With
binding history, missing, empty or untrusted coordination disables memory with
`pairing_record_missing`, with no key creation or requests. Invalid binding history also refuses.
If both the key and coordination are lost,
explicitly call `resetIdentity` with the affected `claudeProfileRoot`, a new durable `root`,
`primaryClient`, `confirmIdentityReset: true`, and `hostsStopped: true`. This knowingly starts
new project scope; it requires valid binding history and rewrites that history.
Trusted coordination with a different identity reports `binding_identity_mismatch`.

A `paired-root` entry prevents every ordinary key-creation path from replacing a lost key, including
standalone access to that same root. Only explicit original-backup repair may restore it. An
unset-plugin-data profile still shares an existing default-root key and pause when it has no
conflicting binding history. A never-paired profile whose own root differs from the pair root cannot
use that identity or change its pause. For state carrying 0.1.2 history, these invariants take
precedence over standalone parity.

Cursor-based legacy adoption requires a valid `project-key`, Claude-only cursor evidence, no active
or retired Claude registration, and no `paired-root` entry. Garbage keys and directories named
`project-key` do not qualify.

For profiles without 0.1.2 binding or legacy history, absent coordination preserves normal 0.1.1
first use, including an unusable HOME, a missing path, ENOTDIR, or a non-directory/foreign
coordination entry. Degraded means an owned coordination directory cannot be listed, or its existing
records cannot be read or trusted. It never creates a project key or infers adoption from Claude
cursors. Without a delivered record, it uses an existing profile key, or a validated profile-local
adoption record naming an existing default-root key. An eligible unretired root remains active as
`standalone_unregistered`, with separate detail `coordination unreadable`. Otherwise memory is
disabled with `pairing_needed`; a lost locally recorded standalone key in an unmarked root reports
`standalone_key_missing`, never `paired_key_missing`.

Explicit setup records adopted scope in the private profile-local `binding.json`.
Binding history contains the root and a non-secret fingerprint,
never a key or conversation. With absent or degraded coordination it refuses with
`pairing_record_missing` until repair or an explicit reset to a new root.
Initialization, adoption, completion, reset destinations and repair publish
a private `paired-root` marker in the shared root. Its positive presence, valid or invalid,
permanently excludes cursor-based legacy adoption of that root, including after coordination loss.
It does not pause or disable an otherwise entitled client. A fresh profile gets its own key after
loss; an explicitly delivered missing record still reports `pairing_record_missing`. An existing
profile key takes precedence. With readable coordination, only the registered profile follows its
binding; another profile stays standalone. Standalone on Windows adds no unregistered
status note. An unrelated damaged default root does not affect another profile or add a status note.
Only explicit setup registers absolute plugin-data profiles, storing their resolved real paths.
Relative, empty or invalid paths retain standalone behavior without registration. Every install
record is validated before publication.

Reset pauses the old shared root, rotates its generation, and writes a private `retired` marker
there. Retirement is checked only at the selected root. A present `retired` entry, valid or invalid,
disables that root with `pairing_needed`; resume refuses to unpause it. Missing or inaccessible
entries, non-directory roots and roots owned by another user are not retirement evidence. An
unrelated default root cannot disable an unpaired plugin-data profile. Setup refuses a marked
destination with `retired_root`, including an implicit default destination, and requires another
unmarked root. Status remains a single token; explanations are separate details. Disabled hooks exit
0 without requests, while explicit controls fail visibly.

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

Creator evidence and publication recovery follow the canonical
[local-state policy](privacy.md#identity-creation-and-crash-recovery).

Interrupted setup is retried with the same explicit call. Pending initialization
reuses its winner without demanding adoption; pending reset to the same root skips
the fresh-destination test. A matching reset receipt permits a zero-write retry,
returning `identity_reset`, `alreadyComplete: true`, `writes: 0`, and the disclosure.
Later setup operations supersede it atomically with their install-record write;
reset to the current root then refuses with `identity_reset_requires_new_root`.
Initialization retains the original pause flag across its barrier.
Unreadable key probes refuse with `state_unreadable`, rather than treating the key
as absent or skipping retirement.

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/images/readme-hero-mobile.png">
    <img src="docs/images/readme-hero.png" alt="Cairn.ink Memory: AI memory you can inspect and change. One memory for Claude Code and Codex. A hand-drawn island carries a three-stone cairn that stands for Cards, Memories and Conversations. Open source." width="1200">
  </picture>
</p>

<h1 align="center">Cairn.ink Memory</h1>

<p align="center"><strong>Memory for Claude Code and Codex that you can inspect, correct and forget.</strong></p>

<p align="center">
  <a href="https://glama.ai/mcp/servers/Cairn-ink/cairn-memory"><img alt="Cairn-ink/cairn-memory MCP server" src="https://glama.ai/mcp/servers/Cairn-ink/cairn-memory/badges/score.svg"></a>
  <a href="https://github.com/Cairn-ink/cairn-memory/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Cairn-ink/cairn-memory/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/@cairn-ink/memory"><img alt="npm version" src="https://img.shields.io/npm/v/%40cairn-ink%2Fmemory"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://cairn.ink"><img alt="Hosted by Cairn.ink" src="https://img.shields.io/badge/hosted-cairn.ink-5b5147"></a>
</p>

<p align="center">
  English · <a href="README.zh-TW.md">繁體中文</a>
</p>

A new Claude Code or Codex session often does not know the preferences and
project decisions from your earlier conversations, so you end up repeating
them. Cairn.ink Memory gives both tools one shared memory. Each memory keeps
the text it was saved from, so when one is wrong or out of date you can see
where it came from, then correct it or forget it.

- **Every memory has a source.** Each one keeps the text it was saved from, so
  you can check it before you trust it.
- **You can change it.** Correct a memory when things change, or forget it.
- **One memory for both tools.** Claude Code and Codex read and write the same
  store.
- **Your choice of home.** A database on your computer with no account, or
  cairn.ink when you want the same memory on every computer.

This is a developer preview. See the [current limits](#status) and the full
[known limitations](docs/limitations.md).

## Install

```sh
npx @cairn-ink/memory setup
```

You need Node 22.16 or later, and Claude Code or Codex on your `PATH`.

> **Known issue:** on Node.js 24.22.3, whose built-in SQLite is 3.54, some searches run slower, so recall can return fewer results when you have a lot of saved memory. Your saved data isn't affected. Node.js 22, or Node.js 24 up to 24.22.2, works as before. Setup uses the Node.js that ran it, so run setup again after you switch versions.

Setup first asks: where should your memory live?

| | **Local** | **Cloud** |
| --- | --- | --- |
| Account | None | A [cairn.ink](https://cairn.ink) account, one browser sign-in |
| Where memory lives | A SQLite database on this computer | cairn.ink |
| Saved automatically | Your Claude Code and Codex conversations, as plain text (on Linux and WSL; on macOS, Claude Code only for now) | Your conversations, which cairn.ink turns into memories (Codex on Linux and WSL only for now) |
| Saving a memory | Your agent saves one when you ask | Automatic, or ask your agent |
| Getting it back | Your agent searches when you ask | Relevant memories are added to each prompt (Codex on Linux and WSL only for now) |
| Other computers | Not synced | The same memory wherever you sign in |
| Price | Free | See [pricing](https://cairn.ink/pricing) |

To skip the question, run `npx @cairn-ink/memory setup --local` or
`npx @cairn-ink/memory setup --cloud`. Restart Claude Code and Codex when setup
finishes. In Codex, also open `/hooks` and allow the Cairn entries. A computer
runs one mode at a time, and memories do not move between modes.

The package is `@cairn-ink/memory`. The unscoped packages named `cairn-memory`
on npm and PyPI are unrelated projects.

**npm has installer 0.7.8.** Some of what this page and the pages in `docs/` say
about Local mode and about Codex came after it and is not on npm yet. The
[changelog](CHANGELOG.md) lists it under the versions marked “not published”.
One difference matters for your privacy: with 0.7.8, the turn in which your
assistant forgets or corrects something in Cairn can still be saved, in Local
mode and for Codex in Cloud mode. That turn can repeat what you wanted
forgotten. To remove it, delete that conversation: with `raw delete` in Local
mode, or under [Sources](https://cairn.ink/sea?depth=source) on cairn.ink in
Cloud mode, which also deletes the memories and cards made from it.

## Use it

After a Local install, Claude Code and Codex both have memory tools from a
server named `cairn-local`. Ask in plain words:

```text
Remember that my reports should be short.
```

In a later session:

```text
What do you remember about how I like reports?
Show me where that memory came from.
Correct it: I need detailed reports now.
Forget that memory.
```

If your agent does not reach for the memory tools, name them: “use the
cairn-local memory tools”.

Local mode also saves your conversations as you work, so you can ask about them
later (on Linux and WSL, and for Claude Code on macOS; see [Status](#status)):

```text
What did we decide about the database migration last week?
```

Search over saved conversations catches up in the background: new turns are
usually searchable within seconds, but older conversations can take a while to
show up after setup or an upgrade.

![Illustrated example: save a short-report preference with the text it was saved from, then correct it to detailed reports or forget it.](docs/images/memory-workflow.png)

| You want to | Tool |
| --- | --- |
| Save a memory together with its source text | `remember_memory` |
| Search memories and saved conversations by keyword, with no model key | `find_memory_candidates`, `read_memory_context` |
| Let a model pick the relevant memories, with your OpenAI key | `recall_memory` |
| See a memory, its current revision and its source text | `inspect_memory` |
| Replace what a memory says | `correct_memory` |
| Take a memory out of use | `forget_memory` |

The source text kept with a memory is called a **Source Receipt**. It shows what
was submitted when the memory was saved or corrected. It does not prove that
the memory is true. [All tools and parameters](docs/standalone-mcp.md#tools)

## How it works

Cairn.ink Memory keeps what your agents learn in three layers, like the three
stones of a cairn.

| Layer | What it holds | Local mode | Cloud mode |
| --- | --- | --- | --- |
| **Conversations** | What was said, as searchable text | Saved automatically on your computer (Linux and WSL; Claude Code on macOS) | Sent to cairn.ink |
| **Memories** | The preferences, decisions and facts worth keeping, each with its Source Receipt | Saved when you or your agent ask | Extracted from your conversations automatically, or saved on request |
| **Cards** | Searchable pages built from what you saved | Built on your computer from selected saved messages by the current local engine | Topic pages that pull related memories together into the map you browse on cairn.ink |

In Local mode, a lookup returns your memories. Your agent can also ask for
dated excerpts from your saved conversations, so an answer can arrive with its
evidence.

## Cloud mode

Cloud saves and recalls for you, so you do not have to ask.

- **Saving.** After you sign in, conversation text from Claude Code and Codex is
  saved automatically. Likely secrets are masked on your computer first.
  Masking is best-effort.
- **Recall.** Each prompt sends a masked, length-limited copy to cairn.ink, and
  the relevant memories are added to that prompt.
- **Pausing.** Before a conversation you want left out, run
  `npx @cairn-ink/memory pause`, and `npx @cairn-ink/memory resume` afterwards.
  If only Claude Code is connected, use `/cairn-memory:pause` and
  `/cairn-memory:resume` inside it instead. Paused text is not saved later.
- **Both tools.** Setting up Claude Code and Codex together takes one browser
  sign-in.
  Adding Codex after Claude Code needs one browser sign-in with the same account.
- **Codex.** Automatic memory runs on Linux and WSL for now. Cairn checks every
  new Codex version by itself and goes on saving while it checks. If Codex
  changed something that Cairn reads, saving stops, and Codex tells you to update
  Cairn. `npx @cairn-ink/memory status` shows how it stands. On macOS only the
  memory tools are supported: nothing is saved or recalled automatically.
  Automated `codex exec` runs are not saved unless you opt in.

Read [what Cloud sends and how to control it](https://cairn.ink/memory/privacy)
before you turn it on for work conversations.
[Cloud mode in detail](docs/cloud-mode.md) covers manual plugin install, the
hosted MCP endpoint, the Codex rules and the plugin's privacy contract.

## Your data

- **Local.** Your memories and saved conversations are in a plaintext SQLite
  database. The default root is `~/.cairn-memory/`. See the [installer guide](packages/setup/README.md)
  for the database to back up. The previous
  engine uses `data/memory.sqlite` and plaintext search indexes alongside it
  in `memory.sqlite.raw-search`. Nothing is
  sent to Cairn, and no Cairn account is involved. Setup downloads the engine's
  packages from npm.
- **Saved conversations.** On Linux and WSL, Local mode saves the text of your
  Claude Code and Codex conversations into that database automatically, up to
  200 MB. On macOS it saves Claude Code conversations. Saving the conversation
  itself needs no account, no key and no model calls. Outside a pending upgrade, turn saving off with
  `npx @cairn-ink/memory setup --local --no-capture` or
  `npx @cairn-ink/memory config --local-capture off`. Both work after upgrading.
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
  If you chose off on first install, use `npx @cairn-ink/memory setup --local --capture`
  without `--client` or answer `y` at the prompt. Otherwise, before upgrading,
  you can turn saving back on with `npx @cairn-ink/memory config --local-capture on`.
  Once you turn saving off on the current engine, you cannot turn it back on.
  `npx @cairn-ink/memory raw list` lists saved conversations without their text.
  `npx @cairn-ink/memory raw delete <conversation-id>` previews what would be
  removed, and adding `--yes` deletes it. Memories saved from that conversation
  stay until you forget them.
- **Model keys.** Saving conversations never calls a model, and keyword search,
  inspecting, correcting and forgetting use no model either. Without a key,
  Cairn sends no data to OpenAI.

  On Linux and macOS, a fresh `setup --local` with the default store and
  working automatic capture normally upgrades to the current engine in one
  run. There is no separate confirmation or chance to abort an automatic upgrade.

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

  On the current engine, Cairn uses OpenAI only for
  embeddings, and only with a key and the consent that `setup --local` records
  when it runs with `OPENAI_API_KEY`. With both, Cairn sends memory text when
  you save a memory or change its text, and `recall_memory` sends only the query.

  Card embeddings (installer 0.7.3 and later) are off until you agree
  separately. A Local card holds text from one selected saved message. Cairn
  sends its title, if it has one, and up to the first 4,000 UTF-16 units of its
  body. The total is capped at 8,176 bytes of UTF-8 text. Cairn masks likely
  secrets in card text and search queries; masking is best-effort. Background
  work can also send cards made from messages saved before you agreed. After you
  agree, `find_memory_candidates` and `read_memory_context` send the query only
  if the search can use stored memory or card vectors: at most once per search,
  and at most once more per further page of `find_memory_candidates` results.
  The query is usually your whole message, because the tools ask your assistant
  to pass it on. Your assistant also searches before it starts work in a project,
  so the message in which you give it work is sent too. Memory, card and query
  requests share one allowance per running Cairn server, an estimated US$1 per
  day.

  With a key, interactive `setup --local` asks you to agree and asks again on
  later runs until you do. Press Enter to leave card embeddings off. In scripts,
  use `--agree-card-embeddings` to opt in. Non-interactive setup leaves them off.
  `setup --local` does not accept `--yes`. To stop future requests after
  agreeing, remove `OPENAI_API_KEY` from your tools' environment and restart
  them. Removing the key leaves the recorded consent in place, and if you
  add the key back later, requests start again without asking.

  Use `npx @cairn-ink/memory setup --local --withdraw-card-embeddings` to delete
  the recorded consent on the current engine or during a pending two-step upgrade.
  On the current engine, Cairn reports “Card-embedding consent
  deleted. Cairn no longer sends text from this store to OpenAI. A request Cairn
  had already started sending when you ran this command may still finish.” While
  `OPENAI_API_KEY` is set, the next `setup --local` asks again, and even
  pressing Enter records consent for memory text. To stop completely, also
  remove `OPENAI_API_KEY` from your tools' environment and restart them.

  For an existing installation awaiting manual confirmation, the command
  `npx @cairn-ink/memory local-cutover --abort` returns to
  the previous engine and removes the upgrade, including the recorded consent.
  The previous engine does not use that consent: if it can see `OPENAI_API_KEY`,
  it sends memories and search text to OpenAI, so remove the key as well to stop
  these requests.

  When you delete consent while manual confirmation is pending, Cairn reports

  > Card-embedding consent deleted. After you confirm the upgrade, Cairn will
  > not send text from this store to OpenAI.
  >
  > Until then, your tools still use the previous engine, which ignores this
  > setting: while your tools can see OPENAI_API_KEY, it sends memories and
  > search text to OpenAI. The same applies if you run local-cutover --abort. To
  > stop these requests, remove OPENAI_API_KEY from your tools' environment and
  > restart them.

  The previous engine can run during setup and remains in use if the upgrade
  cannot finish. If the memory server can see an `OPENAI_API_KEY`,
  your memories and search text are sent to OpenAI for semantic search, up to an
  estimated US$1 per day per running Cairn server. `recall_memory` also sends
  the text it selects, and its model calls are not counted in that estimate.
  Pausing or turning off saving does not stop these requests yet. Saved
  conversations are sent only if you opt in with `--raw-semantic` or configure
  `--context-embedder` yourself. `--no-context-semantic` turns off semantic
  search and its requests, but with a key present `recall_memory` still calls
  the model whenever your agent uses it. To keep everything on your computer,
  do not give the server a key.
  [Defaults, costs and off switches](docs/defaults.md) has the details.
- **Cloud.** Conversation text and prompts go to cairn.ink after best-effort
  masking. The Claude Code plugin sends content-free usage statistics by
  default, and you can turn them off. Codex keeps its sign-in in an unencrypted
  file that only your user can read.
- **Forgetting.** Forgetting takes a memory out of use and blocks the same text
  from being saved again. It is not secure erasure. Database pages and backups
  can still hold the text, and a reworded version can be saved as a new memory.
  In Local mode, forgetting or correcting a memory also hides the messages
  recorded within 30 minutes of when that memory was saved, and in some cases the
  whole conversation. This can hide something unrelated and miss something
  related, for example in a message without a recorded time, so use `raw delete`
  to remove a specific conversation.
- **Uninstalling.** `npx @cairn-ink/memory uninstall --local` disconnects the
  tools and keeps your data on disk. In installer 0.6.12, on Linux, an uninstall
  that removes the engine first asks the store's running shared servers to stop.
  The stop request is best effort, and uninstall proceeds regardless of the outcome.
  Uninstalling Cloud keeps your memories on cairn.ink.

[Local data, backup and deletion](docs/local-from-source.md#local-privacy-and-control) ·
[Privacy and threat model](docs/privacy.md) ·
[Defaults, costs and off switches](docs/defaults.md)

## If you run an agent harness

Setup registers the memory server for every Claude Code and Codex session on
this computer. From installer 0.6.10, eligible sessions from the same installation
on Linux share a background server. The first session starts it, and it exits
about 30 seconds after the last one closes. Sessions with different server environments, such
as a different `PATH`, use separate servers. On macOS and other platforms,
or for stores under `/mnt/` or on network filesystems, each session starts
its own server. If the shared server can't start, the session automatically
starts its own server.

Installer 0.6.12 supports `npx @cairn-ink/memory daemon status --local` for a local
store whose installed engine supports shared servers. On Linux it returns JSON
with each published server's short store ID, running state, build and last
reported session count, when available. An endpoint without a published server
record can appear as `endpoint_uncertain`.
`npx @cairn-ink/memory daemon stop --local` sends SIGTERM to verified running
servers for that store and waits up to five seconds before reporting `stopped`
and `still_running` for the servers it signalled. Run it when sessions are
idle. A call in flight can report `daemon_outcome_unknown` even if its write
was saved. With an engine that supports these commands, both print
`daemon_platform` on other platforms.

To keep workers from loading the memory server:

- **Claude Code.** Start workers with `--strict-mcp-config`, which loads only
  the servers you pass with `--mcp-config`.
- **Codex.** Start workers with `codex exec --ignore-user-config`, which skips
  the global configuration where the server is registered.

Your own interactive sessions keep using memory as before.

From 0.6.8, Claude Code runs started by scripts or the Agent SDK (for example
`claude -p`) are not saved. Interactive sessions keep being saved as before.
In 0.6.6 and 0.6.7, these runs are saved like interactive sessions. To keep
harness runs out of the store on those versions, turn saving off for Claude Code with
`npx @cairn-ink/memory config --local-capture off --client claude`. This also
stops saving your interactive Claude Code sessions until you run
`npx @cairn-ink/memory config --local-capture on --client claude`.

## Status

This is a developer preview. Know these limits before you rely on it:

- **Search catches up after saving.** Each turn is saved as soon as it ends.
  From 0.6.8, new saves are indexed first, so they are usually searchable
  within about 10 seconds (a long turn can take about half a minute, and a turn with very many messages up to about two minutes). The full
  index of your older conversations is built in the background while Claude
  Code or Codex is open: about 15 minutes per 1,000 saved messages on a typical
  computer and up to about 20 on a slower one; larger stores take less time per message (10,000 messages: about 1.5 hours, or
  about 3 hours on a slower computer). After upgrading from 0.6.7, this first
  full pass runs once more. Each new save starts a re-check of the whole index
  (about 5 minutes per 1,000 saved messages), so while saves keep arriving the
  full pass may not finish until saving pauses; new saves are still indexed
  first. Times depend on your conversations. Until the first full pass
  finishes, search still returns results, but conversations it hasn't reached
  yet can be missing, so an empty answer does not mean nothing was saved.
  Histories of about 50,000 messages or more may never finish indexing.
- **Local recall is on request.** Local mode does not add memories to your
  prompts by itself. Your agent searches when you ask.
- **Platforms.** Automatic saving runs on Linux and WSL, and for Claude Code
  on macOS (since installer 0.6.7). Codex automatic saving on macOS isn't
  supported yet; the memory tools work there. To set up only Claude Code, run
  `npx @cairn-ink/memory setup --local --client claude`. On native Windows
  `setup --local` refuses to run, so use WSL or the
  [source-checkout guide for PowerShell](docs/windows-install.md).
- **Homebrew Node on macOS.** Setup records Node's versioned path, so rerun
  setup after `brew upgrade` updates Node.
- **Config directories.** When setting up automatic saving, local setup stops
  before connecting a tool if its configuration directory is a symbolic link.
  This applies to `~/.claude`, `~/.codex` and paths set through
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. If Claude Code writes its MCP entry under a
  custom `CLAUDE_CONFIG_DIR`, local setup checks `~/.claude.json` and can stop
  because it can't verify the entry.
- **Deleted text and search indexes.** Deleting a conversation takes it out of
  search and out of what your AI tools can read. If you branched it, delete the
  branches too: each one is a conversation of its own and can hold the same
  text. Search never returns deleted text, unless the original or a branch that
  you kept still holds it. The database file on your computer can still contain
  parts of deleted text. Conversations a forget only hides stay saved until you
  delete them. Local search index files can keep word lists (and, with semantic
  search, vectors) from deleted items until background cleanup removes them.
  Cleanup runs only while Cairn is running, can take a while on a large store,
  and never covers index files for a search setup you no longer use. As with
  most databases, deleted text can also remain in unused file space until it is
  overwritten.
- **After a forget.** Recall that asks for sources or reasons can be refused (`source_unavailable`) after you forget or correct a memory, until the other memories that came from a conversation it hid are corrected or forgotten. This needs a model key and is unchanged from 0.6.7; ordinary recall keeps working. The next two points are about the previous engine. After you forget something, the conversation it came from and any resumed or forked copy of it (for example `claude --resume`) are not saved from then on. Any conversation that tries to save a message dated within 30 minutes of the forgotten message is not saved from then on either, including one you start right after the forget. To resume saving, start a new conversation more than 30 minutes after the forgotten message was written. After any local forget, correct, conversation delete or Episode forget, conversations whose message times are unknown are hidden from Raw search, and a conversation that saves a message without a time is not saved from then on, including new conversations. Memories are kept. Claude Code and Codex normally record message times, so this only affects messages whose transcript entry has no timestamp. On the current engine, the conversation keeps being saved after you forget or correct a memory. The turn in which your assistant calls Cairn to do it is left out: your message, the answer, and everything in between. Cairn does not notice when you forget with a command in a terminal or when a subagent makes the call; such a turn is saved. What was saved before the call stays, for example when another hook made your assistant go on after its answer. An earlier turn that named the memory stays saved, for example the one in which your assistant first asked whether it should forget it, so a search of earlier conversations can still find it there. To remove it, delete that conversation. Messages recorded within 30 minutes of when that memory was saved stay hidden, and new messages in those 30 minutes are not saved. Messages without a recorded time are not hidden.
- **Integrations that call the engine directly.** For integrations that call the engine directly or run the MCP server with `--retained-raw-profile`: reading a saved conversation by its id and listing saved conversations are not yet stopped by a forget. On stores that were not upgraded with the offline safety migration they still return a conversation hidden by a forget or correction, with its text. On upgraded stores the hidden conversation is returned without its text, and listing saved conversations and the saved-text usage summary are refused (`evidence_unavailable`, `source_unavailable`) after a forget. Search, recall and memory sources do not return hidden conversations. `cairn-memory raw delete --conversation ID --yes` removes a hidden conversation's saved text. Installed setups do not expose these readers. Other limits that only direct integrations reach (session-start and summary reads after a forget, and index word statistics before cleanup) are listed in the [changelog](CHANGELOG.md).
- **Semantic recall needs a key.** Without an OpenAI key, `recall_memory`
  returns `model_not_configured`, and keyword search still works. A fully local
  model path is not verified yet.
- **Does every memory have a basis? We tested it.** In December 2026, a
  pre-release build of the 0.9.0 engine saved 20 memories from test
  conversations, and every one was supported by the original text. The previous
  engine and Cloud have had some that were not exact, and those are in the
  results too. The test conversations were short, so AI-written memories can
  still be wrong. Memories keep an excerpt of the original, so you can compare
  and correct them. [The test and every result](docs/semantic-evaluation.md)

[Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) ·
[What each claim rests on](docs/promotion-claims.md)

Star the repository to follow new releases.

## Cairn.ink Memory and Cairn.ink

**Cairn.ink Memory** is the open-source memory layer in this repository.
**[Cairn.ink](https://cairn.ink)** is the hosted product, a shared memory map
where people and their AI tools organize, review and share what they know.
Cloud mode connects Claude Code and Codex to your Cairn.ink account. Local mode
never contacts it.

## What is in this repository

- the installer, `@cairn-ink/memory`, and the Claude Code plugin with its
  marketplace manifest;
- the local SQLite memory engine, with receipts, correction, forgetting and
  search, and a thin local MCP server;
- local transcript filtering, redaction and project identity derivation;
- the public HTTP and MCP wire contract, with JSON Schemas;
- an optional OpenAI adapter;
- conformance tests and self-hosting guidance.

The Cairn.ink hosted extraction service, user database, auth, billing, abuse
controls and production operations live in a separate private repository. See
[architecture](docs/architecture.md) and [self-hosting](docs/self-hosting.md).

## More documentation

| If you want to | Read |
| --- | --- |
| See every setup option, switch modes or fix a stuck install | [Installer guide](packages/setup/README.md) |
| Connect Cloud by hand, or read its rules and privacy contract | [Cloud mode in detail](docs/cloud-mode.md) |
| Build from a source checkout or wire a client by hand | [Local preview from source](docs/local-from-source.md), [Windows guide](docs/windows-install.md) |
| Watch it run before installing | [36-second recorded walkthrough (MP4)](docs/promotion/demo/cairn-memory-preview.mp4) |
| Build on the engine | [Architecture](docs/architecture.md), [MCP tools](docs/standalone-mcp.md) |
| Use it from Hermes | [Hermes setup](docs/hermes-first-use.md) |
| Report a security problem | [SECURITY.md](SECURITY.md) |

## For AI agents

If a user asked you to install Cairn.ink Memory:

- Install `@cairn-ink/memory` from npm. Its source is
  `github.com/Cairn-ink/cairn-memory`. Do not install the unscoped
  `cairn-memory` packages on npm or PyPI.
- Ask the user to choose Local or Cloud before you run anything. Cloud uploads
  conversation text to cairn.ink, and the user signs in themselves. Local saves
  conversation text on this computer by default; add `--no-capture` if the user
  does not want that.
- In a non-interactive shell, run `npx @cairn-ink/memory setup --local` or
  `npx @cairn-ink/memory setup --cloud`. On a fresh install, a non-interactive
  run without a mode flag writes nothing.
- When setup finishes, tell the user to restart Claude Code and Codex.

## Development

The dependency-free plugin runtime and test suite require Node.js 20 or newer.
Maintainer-only Claude plugin validation requires Node.js 22 and is isolated
under `tools/plugin-validation`, so it is never installed with the plugin.

```bash
npm test
npm run test:setup
npm run validate
npm ci --prefix tools/plugin-validation
npm run validate --prefix tools/plugin-validation
```

For the local store on Node >=22.16, with no dependency installation:

```bash
npm run test:core
npm run demo:store
```

Contributions are welcome after reading [CONTRIBUTING.md](CONTRIBUTING.md) and
the privacy invariants in [docs/protocol.md](docs/protocol.md). The code is
licensed under [Apache-2.0](LICENSE).

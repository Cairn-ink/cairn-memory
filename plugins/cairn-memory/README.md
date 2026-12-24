# Cairn.ink Memory

Cairn gives Claude a memory you own. Ask Claude to remember something and it is saved to your
Cairn account with a source receipt, so you can see where every memory came from. Later, in any
Claude app or any other AI tool connected to the same account, ask what you saved and Claude finds
it. A save stays private unless you name a team or collection.

In Claude Code you can also turn on **automatic memory**, which a new install leaves off until you turn it on.

## What's included

- **Cairn tools** in Claude Code. If you ran `npx @cairn-ink/memory setup`, they work at once, with
  the account you set up there. In claude.ai and Cowork, add the connector
  `https://cairn.ink/api/mcp` instead. Saving
  and forgetting are for when you ask. Claude searches when you ask, and may also search when your
  question depends on something you saved. The four memory tools:
  - `save_to_cairn`: saves the text Claude sends as a private memory, or as a card when it has a
    title or is long. It saves only that text, never the chat history.
  - `find_in_cairn`: searches your memories and your collections' cards.
  - `read_from_cairn`: opens one item in full.
  - `forget_in_cairn`: forgets a memory or deletes a card, with no undo. The longer text or saved
    conversation it came from, the cards made from that text, the memories linked to a card, and any
    team card you wrote that says nearly the same thing go with it. Your own card is deleted even
    when it is in a public collection of yours. A team card is removed for the whole team, and only
    its author or the team owner can remove it.
- **Cairn skill**: tells Claude which tool fits a request such as "remember this" or "what did I
  save about…".
- **Automatic memory hooks** (Claude Code, off by default): see below.
- **Commands** `/cairn-memory:status`, `/cairn-memory:pause` and `/cairn-memory:resume`
  (Claude Code).

## Setup

1. Install the plugin from the Claude directory, or in Claude Code:

   ```text
   /plugin marketplace add Cairn-ink/cairn-memory
   /plugin install cairn-memory@cairn-memory
   ```

2. Run `npx @cairn-ink/memory setup` and restart Claude Code. You sign in to Cairn.ink in your
   browser and approve the connection. A free Cairn account works. This also turns on automatic
   memory (see below). To use only the tools, run `/mcp` in Claude Code instead and sign in there.
3. Ask Claude to remember something.

## Try it

- "Remember that I prefer meetings after 2 pm."
- "What did I save about the launch checklist?"
- "Save this plan as a card titled Launch checklist in my team collection."
- "Forget the memory about my old address."

## Automatic memory (Claude Code, optional)

Automatic memory is off when you install the plugin, and the hooks send nothing while it is off.
To turn it on, set **Automatic memory** to on in the plugin's settings and enter a Cairn
personal access token from Cairn.ink settings. Running `npx @cairn-ink/memory setup` turns it on
for you and saves the token.

If you already used automatic memory with a Cairn token before plugin 0.3.13, it stays on after the
update: the first session after the update saves the setting as on, once, and it works again from the
session after that. That first session runs without automatic memory. Turning it off later keeps it
off.

Signing out of Claude Code deletes the token, and signing in again does not bring it back. Claude
Code then tells you, at most once a day, that conversations are not being saved. Run
`npx @cairn-ink/memory setup` again and restart Claude Code to turn saving back on. Claude Code on the
web does not show this, because setup cannot run there.

If you sign in with `/mcp` as well, the tools use that account, and automatic memory keeps the one
from setup. When that sign-in ends, the tools go back to the account from setup. The reply to every
save says which account it went to.

While it is on:

- **Before each prompt**, the current prompt, with known credential formats masked and cut to the
  protocol's length limit, is sent to Cairn to find related memories, which Claude Code adds to the
  context.
- **After each turn and before compaction**, the text of your messages and Claude's replies from
  that turn, with known credential formats masked, is sent to Cairn to be saved. This includes what
  you type while Claude is working, your answers in Claude's menus with the question, and plans you
  approve or send back. Other tool calls and tool results are not sent. Text you paste into a
  message, such as file contents or terminal output, is part of the message and is sent.
- **Runs that a program starts** (`claude -p` or the Agent SDK) are not saved.
- **The turn in which Claude forgets or deletes something in Cairn** is not saved. An earlier turn in
  which it asked whether to do it can be.
- The project's folder path is hashed on your computer into an opaque id and only that id is sent.
- Content-free usage events (event name, plugin version, platform and a random install id) are
  sent unless you turn off **Anonymous product telemetry**.

Everything goes only to the Cairn endpoint in the plugin's settings (`https://cairn.ink` by
default) over HTTPS. Use `/cairn-memory:pause` and `/cairn-memory:resume` to stop and restart it,
and `/cairn-memory:status` to see whether it is on. To skip capture for one session, start Claude
Code with `CAIRN_MEMORY_CAPTURE=off`. What you type while saving is off or paused is not sent later,
also not when you turn saving on again in the same conversation (while it is off, this needs Claude
Code 2.1.196 or later). Hooks never block Claude Code: if Cairn is slow or down, the
turn goes on without memory. A turn that could not be saved is normally saved with the next turn, or
when you start a new conversation in the same folder, unless you paused memory or changed the account
in between.

How capture, pause and multi-client pairing work in detail is in
[Claude plugin details](https://github.com/Cairn-ink/cairn-memory/blob/main/docs/claude-plugin-details.md).

## Privacy

See the [Cairn privacy policy](https://cairn.ink/privacy) for what Cairn stores, how long it keeps
it, and how to delete your data. The repository's
[privacy notes](https://github.com/Cairn-ink/cairn-memory/blob/main/docs/privacy.md) describe the
plugin's local files.

## Support

Questions and bug reports: support@cairn.ink or
[GitHub issues](https://github.com/Cairn-ink/cairn-memory/issues). Report security problems
privately as described in the repository's
[security policy](https://github.com/Cairn-ink/cairn-memory/blob/main/SECURITY.md).

## License

Apache-2.0

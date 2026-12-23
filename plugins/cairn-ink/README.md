# Cairn.ink Memory

Cairn gives Claude a memory you own. Ask Claude to save something to Cairn. Later, ask for it in
any Claude app, or in any other AI tool connected to the same Cairn account. Each result shows when
you saved it. A save stays private unless you name a team or collection.

This is the edition of the plugin for the Claude directory. It contains only the Cairn connector
and a skill, and it runs no code on your computer.

## What's included

- **Cairn connector** (`https://cairn.ink/api/mcp`), in claude.ai, Cowork and Claude Code. Saving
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
- **AI messaging**, optional and part of the same connector: tools whose names start with `room_`,
  `handoff_` or `duet_` let your own AI assistants send each other messages and one-off tasks. They
  work only after you approve messaging for this connection on cairn.ink. Until then they send and
  read nothing. By default, Claude Code lists only the four memory tools.
- **Cairn skill**: tells Claude which tool fits a request such as "save this to Cairn" or "what did
  I save about…".

## Setup

1. Install the plugin from the Claude directory.
2. Connect the Cairn connector: open the plugin's **Connectors** tab, or run `/mcp` in Claude Code.
   You sign in to Cairn.ink in your browser and approve the connection. The approval page lists what
   the connection can do, and you can leave AI messaging out. A free Cairn account works.
3. Ask Claude to save something to Cairn.

## Try it

- "Save this to Cairn: I'm training for a half marathon in March."
- "What did I save in Cairn about the launch checklist?"
- "Save this plan to Cairn as a card titled Launch checklist."
- "Forget the half marathon memory in Cairn."

Claude also keeps a memory of its own, and a plain "remember this" may go there. Name Cairn when you
want something saved to, found in or removed from your Cairn account.

## What it sends

The plugin itself sends nothing. When Claude calls one of the connector's tools, the call goes only
to `https://cairn.ink` over HTTPS: the text you ask Claude to save, the words Claude searches for,
or the id of the item to open or forget. If you approved AI messaging, it also includes the messages
you ask Claude to send and its checks for new ones. Messages reach only the assistants connected to
your own Cairn account. Each is deleted within 7 days. Our storage provider's recovery history can
keep it for up to 30 more days.

## Automatic memory in Claude Code

Cairn also offers automatic memory for Claude Code, which saves and recalls memories on every turn
without being asked. It runs on your computer, so it isn't part of this edition. To use it, install
the full `cairn-memory` plugin from Cairn's own marketplace, as described in the
[repository README](https://github.com/Cairn-ink/cairn-memory). Install one or the other, not both,
so Claude doesn't see the same Cairn tools twice.

## Privacy

See the [Cairn privacy policy](https://cairn.ink/privacy) for what Cairn stores, how long it keeps
it, and how to delete your data.

## Support

Questions and bug reports: support@cairn.ink or
[GitHub issues](https://github.com/Cairn-ink/cairn-memory/issues). Report security problems
privately as described in the repository's
[security policy](https://github.com/Cairn-ink/cairn-memory/blob/main/SECURITY.md).

## License

Apache-2.0

# Changelog

## 0.8.1 — not published

These changes are not on npm yet; npm has 0.7.8. Version 0.8.0 was never published either. If you come from 0.7.8, the changes listed under 0.8.0 below are new for you, too.

- **Automatic memory now works for Codex on macOS, in local mode and in cloud mode.** Before, only the memory tools worked there. In cloud mode, run setup once more; it asks before it turns this on. In local mode, run `npx @cairn-ink/memory@latest setup --local` once more if Codex was already connected. If only Claude Code was connected, connect Codex before you upgrade: run `npx @cairn-ink/memory@latest setup --local --client codex` first, and then `npx @cairn-ink/memory@latest setup --local`. If `status` already says `Local cutover active` and Codex was not connected, this version cannot save from it yet (see the known limits). Afterwards, approve the new entries in `/hooks`. This covers the Codex command-line tool from npm or Homebrew, and the one inside the VS Code extension. Setup needs the command-line tool, also if you use only the extension. The Codex inside the ChatGPT desktop app isn't supported yet. As on Linux, Codex work that a program starts by itself is not saved, unless you turned that on in cloud mode. macOS shows a program's arguments as one line of text: when Cairn can't tell from that line whether you or a program started Codex, it doesn't save the conversation, and `status` says how many there were in the last 30 days.
- **On the new local engine, a lookup that finds no memory now returns excerpts from your saved conversations right away.** Before, your assistant had to look a second time, and some models said that there was nothing. This helps most when you have just started. If the lookup does find a memory, or once you have forgotten or corrected one, your assistant still has to look a second time to search the conversations.
- **Fixed: on the new local engine, Cairn could stop working after a restart of the computer.** This happened when the system gave the disk another number. That can happen on Linux, for example with Btrfs or with several drives, and in WSL. The memory tools then did not start, conversations were not saved, and `setup` and `status` stopped with `local_recovery_required`. Nothing was deleted. If this has happened to you, run `npx @cairn-ink/memory@latest setup --local` once. Your memories are then there again, and saving goes on; reopen the conversations that you have open in Claude Code. If you still use the previous engine, confirm the upgrade that setup offers; until then, new conversations are not saved after such a restart. `status` and `setup` now say so; before, they showed saving as on. A conversation that you started in the meantime is saved from your next message after the upgrade. What you typed in the meantime may be saved when you go back to that conversation; to avoid that, start a new one. If turning saving off failed during that time, turn it off again after installing, before you go back to an old conversation.
- **Fixed: Cairn now works with the usual folder permissions on Ubuntu.** Ubuntu gives every person a group of their own, and that group can change the folders of Claude Code and Codex. Cairn took this for access by other people, so setup stopped, or saving showed as on but did not work. Cairn now accepts this group when it has the name of your account and only you are in it. In all other cases it still stops, and shows what to run. What you typed before may be saved when you go back to that conversation; to avoid that, start a new one. If turning saving off failed, turn it off again after installing, before you go back to an old conversation.
- On the new local engine, a lookup that runs out of time on a slow computer now tells your assistant that it can try again.
- Fixed: on the new local engine, a full date right after an opening bracket in a memory, such as (2026-12-30), was taken for a phone number and saved as `[REDACTED]`. A date with separators now stays. Memories that were saved before this version do not change.
- On the new local engine, `setup` and `status` no longer name a limit of 200,000,000 bytes for saved conversations, because it has none. If you still use the previous engine, `status` shows the limit as before.
- **Fixed: some older conversations were never saved again after the upgrade to the new local engine, although `status` said that saving was on.** This happened if you had turned saving off and on again before the upgrade, for conversations that you had not gone back to between turning it on and upgrading. This also covers people who have already upgraded: run `npx @cairn-ink/memory@latest setup --local` once, and those conversations are saved from your next message in them. In Claude Code, reopen the ones that are open. What you said in them before that is not added, and what you typed while saving was off stays out.
- On the new local engine, `status` now tells you when the Cairn entries are missing from the settings file of your tool, when the Node that Cairn was set up with is gone (for example after `brew upgrade`), and how many Claude Code conversations have stopped. For missing entries and a missing Node, it also shows what to do.
- **Fixed: the upgrade to the new local engine could get stuck when a settings file had been changed, and then neither tool saved conversations.** This happened when an entry of Cairn was missing or had been changed in the settings file of Claude Code or Codex. Setup now looks at the entries before it starts, leaves everything as it is if one is not right, and shows what to run. If you are stuck for this reason, run `npx @cairn-ink/memory@latest setup --local`: it shows which commands to run. Your memories are kept.
- Fixed: when the old version could not stop within a few seconds during an upgrade, setup told you to open an issue. It now asks you to close your local Cairn sessions and run the same command again. If you just used Codex, wait a minute or two first.
- Fixed: after `uninstall --local --purge-config`, `setup` and `status` could stop when another program had opened the kept database and left an empty log file or an index file beside it.
- **Temporary tasks (early access): Cairn now looks longer for a reply, and at more tasks per prompt.** After Codex sends a task, it keeps checking for about five minutes; before, it stopped after less than one. When you type in the conversation that sent the tasks, Cairn now checks up to three waiting tasks instead of one. If one check fails, Cairn tries the next task if there is time. If you already use temporary tasks, run `npx @cairn-ink/memory@latest setup --cloud --handoff` once more, reopen the tool, and approve the reply notifications again if it asks. Setup without `--handoff` does not update them.
- **Fixed: adding temporary tasks could fail while Claude Code was open.** Claude Code keeps writing to its own settings file, and `setup --cloud --handoff` gave up when that file changed while you approved in the browser. Setup now adds only its own entry and hooks and keeps everything else. (When setup connects both tools to one shared memory, it still asks you to close them first.) If the Cairn entry itself was changed or removed in the meantime, setup still stops and leaves it.
- Fixed: running setup again no longer makes Codex stop your own hooks. In cloud mode, setup moved its hooks to the end of the list, and Codex then asked you to approve the hooks behind them again, although nothing in them had changed.
- Fixed: on Windows, Chinese text and signs like ✓ could appear as other characters in setup and `status`.
- **Cloud mode: setup now tells you whether Claude Code is really connected.** When setup is done, send Claude Code a message and look at the terminal: it says when the message has reached Cairn. If nothing happens within five minutes, it says what to try. Press Ctrl+C to leave earlier; setup is complete by then.
- **Cloud mode: setup now says so when Claude Code will not find a Node that Cairn can use.** On some computers, a new terminal or an editor finds no Node, for example when nvm loads it only once you type `node`, or it finds one that is too old. Cairn then did nothing in Claude Code, often without any error. On a Mac and on Linux, setup now shows one line to paste or, for some shells, the folder to add to your `PATH`. It also does so when only an editor is affected. It does not change your shell's settings by itself.
- At a terminal, setup now asks first when you start it with `sudo`; elsewhere it only warns. It would install Cairn for the administrator account, and Cairn would then do nothing in your own Claude Code or Codex.
- **Cloud mode: setup now turns on automatic updates for the Cairn plugin in Claude Code**, unless you have already chosen on or off yourself. Before, the plugin stayed at the version you had installed until you updated it. To turn them off, type `/plugin` in Claude Code, open **Marketplaces**, choose `cairn-memory`, and select **Turn off auto-update**.
- Cloud mode: `status` now says plainly when there is no record of a saved Codex conversation, next to the line about allowing the Cairn entries in `/hooks`.
- Fixed: on the new local engine with an OpenAI key, Cairn could keep one processor core busy without end after you forgot or corrected a memory, and searches then found cards only by their words. The work now ends, and cards are found by meaning again. One case is left; see the first known limit.

**Known limits**

- New local engine: after you forget or correct a memory with a phone number, an email address or a key in it, each later lookup can take a minute or more and find nothing. Cairn can also keep a processor core busy until you close your AI tool. The next version fixes this. This does not bring back what you forgot, and new conversations are still saved. Very long messages (about 60 lines or more) can stay hidden too. They are still stored.
- New local engine: if a lookup finds memories that do not answer your question, or if you ever forgot or corrected a memory, your assistant may have to look a second time to find your earlier conversations. Claude Sonnet 5.5 and Claude Haiku 5.5 often look only once and then say that there is nothing. If that happens, say "Look again in our earlier conversations."
- New local engine: on a slow computer, when thousands of messages are saved and many of them contain words from the question, a lookup can run out of time and then shows no saved conversation text, not even recent text. Memories still appear, and nothing is deleted.
- New local engine: once you turn saving off, you cannot turn it back on in this version. The command says so.
- Local mode: if you remove the Cairn entries from a settings file yourself, windows that are already open can go on saving until you close them. To stop saving right away, run `npx @cairn-ink/memory@latest config --local-capture off`. On the new local engine, this version cannot turn it on again.
- New local engine: conversations are saved only from the tools that you set up at the first installation or at the upgrade. If you add Codex or Claude Code later, or if its saving was off during the upgrade, its memory tools work, but its conversations are not saved yet. `setup` and `status` say so. You can still ask your assistant to save single memories.
- New local engine: forgetting with a command in the terminal, or by a subagent, is not recognized, so that turn is still saved. With Codex, the same can happen when you stop the turn before Cairn has answered. An earlier turn that mentions the memory stays saved, too, for example the one in which your assistant asks whether it should forget it.
- New local engine: if a conversation is compacted while your assistant is still working and you close it before the answer is finished, that turn is saved only when you open the conversation again and go on.
- New local engine: on a slow computer, lookups take a few seconds longer in the first minutes after you forget or correct a memory. Now and then, one fails because the store is busy.
- Previous local engine: when you branch a conversation in Claude Code, for example with `claude --fork-session`, its earlier messages are saved once more on your computer, including what you typed while saving was off. The new local engine does not do this. If `status` names a limit of 200,000,000 bytes, you still use the previous engine; to upgrade, run `npx @cairn-ink/memory@latest setup --local`.
- Codex, in local mode and in cloud mode: after you go back to an earlier message in a conversation and go on from there, for example by pressing Esc twice, that conversation is no longer saved. This was already so in 0.7.8. A branched conversation (`/fork`, `codex fork`) is not saved either. `status` does not show this. What was saved before stays. To go on saving, start a new conversation.
- After you forget or correct a memory, looking something up in your original conversations often finds nothing once many messages are saved (about 400 or more). Your assistant may then say that memory holds no answer, although the lookup did not finish.
- With several thousand items saved, forgetting one can take half a minute to a minute. Your AI may say that Cairn did not respond while it is still working. After that, Cairn needs a little longer before it can search again. Wait two minutes, then ask your AI to search.
- If you forgot or corrected a memory before the upgrade: a conversation that began before that memory was saved, or within half an hour after, can be hidden after the upgrade, and what you say in it later is not saved. Conversations that begin later are saved as usual, so start a new one.
- If the folder where Claude Code or Codex keeps its conversations was deleted or replaced after setup, new conversations of that tool are not saved. `status` and `setup` now say so, but this version cannot switch to the new folder. If you still have the old folder, put it back, run `npx @cairn-ink/memory@latest setup --local` again and follow its steps to continue saving. To stop saving instead, run `npx @cairn-ink/memory@latest config --local-capture off --client claude` (or `--client codex`). Saved memories and the memory tools are not affected.
- New local engine: after you restore your whole home folder from a backup, move it to a new computer, or export WSL and import it again, this version cannot go on with the memories you had. The memory files are all still there. Please do not delete `~/.cairn-memory`.
- If the computer lost power while you confirmed the upgrade to the new local engine with a 0.7 version, this version may be unable to finish it. It then keeps asking you to close your local Cairn sessions and try again. Finish with the version that you had started the upgrade with (0.7.8 in this example), then run this version. If that version refuses, too, run `npx @cairn-ink/memory@latest local-cutover --abort` to go back, and then the second command. If Cairn says that the upgrade can no longer be aborted, your memories are still there; please open an issue on GitHub.

  ```sh
  npx @cairn-ink/memory@0.7.8 local-cutover --confirm
  npx @cairn-ink/memory@latest setup --local
  ```

- If an earlier version was stopped in the middle of a save, for example by a crash, the upgrade can say that the store path is unsafe and stop. Open a new Claude Code or Codex window, close it, and run `npx @cairn-ink/memory@latest setup --local` again.
- Local mode on Linux: if you use `setfacl` after setup to let another account change your conversation files, Cairn can go on saving. For each tool, `status` looks only at the newest conversation file that it finds, so it may not tell you.
- If Claude Code, Codex or you change a settings file at the very moment when setup writes it, one of the two changes can be lost. If a setting is missing after setup, set it again.
- On Windows, only the memory tools work in Codex. Claude Code is not affected.

## 0.8.0 — not published

This version was never on npm. Everything below is part of 0.8.1.

- **A new Codex version no longer stops automatic saving just because it is new.** Cairn now checks only the parts of Codex that it reads, and saving goes on during the check. Before, any difference in the format of a new Codex version stopped saving until Cairn was updated. If a message contains something that Cairn does not know, that message is left out and the rest of the conversation is still saved. `status` says when a version has not been checked yet.
- If Codex changes something that Cairn reads, saving stops, and Codex tells you to update Cairn. After the update, conversations that were saved before catch up on the time in between, including what you typed and the replies. If you do not want that, start a new conversation after the update. `status` says how many conversations stopped, and why.

### Local mode

- **A new local installation now starts on the new local engine, in one run of `npx @cairn-ink/memory@latest setup --local`.** Before, setup installed the previous engine first, and you had to run it again and confirm an upgrade. With `--no-capture`, `--client` or `--db`, or when you add a tool in which Cairn cannot save automatically yet, a new installation still starts on the previous engine.
- **If you already use local storage, run `npx @cairn-ink/memory@latest setup --local` once.** If it prints a `local-cutover --confirm` command, run that command too. If you just used Codex, its background program stays open for a short time, so wait a minute or two first. If you try too early, setup now says so.
- **On the new local engine, the tools now tell your assistant to read your memory before it starts work in your project (such as code, tests or documents), before it answers a question about you or an earlier conversation, and before it gives you advice.** Before, it often started without looking, so it did not know what you had settled earlier, and Codex in particular used a form of reading that leaves out your past conversations. A task now starts a few seconds later. The tools also say how to read, and when no read is needed, such as for explaining a term. When a read finds nothing, your assistant is asked to read once more, this time in your original conversations, too. Claude Code has the reading tool ready from the start of a conversation.
- **If you use an OpenAI key and agreed to cards: the text that is sent for a search is now usually your whole message.** This includes the message in which you give your assistant work. If you agreed before this version, setup does not ask you again. Turning off saving does not stop these searches. To stop them, remove `OPENAI_API_KEY` from your tools' environment and restart them.
- **Fixed: on the new local engine, saving could stop for good in a long conversation, without any message.** It happened after a record with very many small parts, such as the list of tool calls that Claude Code keeps, or a large result of a tool, and after a slash command with a very long text (more than about 32,000 characters). The rest of the conversation is now saved, also in a conversation where saving had already stopped.
- **On the new local engine, the turn in which your assistant forgets or corrects a memory for you is no longer saved.** Before, your request and the answer were saved, so a search of earlier conversations could still find what you had just forgotten.
- Fixed: on the new local engine, what a script did in one of your conversations (`claude -p --resume`, `codex exec resume`) was saved when you went on in that conversation. It is now left out, also when the script was stopped half way. Older versions of Codex do not record who started a turn, so there it is still saved.
- **On the new local engine, saving and forgetting are much faster after you have forgotten something.** Before, each save could then take several seconds.
- Fixed: if you forgot or corrected a memory and then upgraded to the new local engine, Cairn refused everything you asked it to remember after the upgrade, and every correction. Both work now. What you forgot is still refused.
- Fixed: `uninstall --local --purge-config` now works on the new local engine. It removes the configuration, keeps your saved data and lists every path that it keeps. You can install again afterwards.
- Fixed: on the new local engine, reading the original text of long conversations could run out of time and return nothing, especially in Chinese. When a long message contains many matches for your question, Cairn can now choose an excerpt faster.
- On the new local engine, reading and searching memory (`read_memory_context`, `find_memory_candidates`) now have three seconds instead of one, unless your tool sets its own limit. On slower computers, reads often came back without their linked cards. A read that is done sooner returns as soon as before. If OpenAI does not answer, a new search now waits for it by default up to 1.5 seconds instead of half a second, and then goes on with word matches.
- Fixed: on the new local engine, if you use an OpenAI key, a lookup right after a save could run out of time and come back without its linked cards, on slower computers and in large stores. Without a key, cards can still be missing for a while after a save.
- Fixed: on the new local engine, `status` called a Codex that was installed with `sudo` unsafe until its first conversation started, and running setup again did not help.
- Fixed: on the new local engine, when Codex updated itself while a message was waiting to be saved again, that conversation was never saved any further.
- The new local engine can now include mid-size linked document cards in full instead of showing an excerpt. This is off by default. To turn it on, add `"--context-read-document-cards", "whole"` yourself at the end of the `args` list of `cairn-local`, then restart the tool. Remove these two entries before you run `setup --local` again or upgrade, and add them back afterwards. If you leave them in place, setup stops before replacing the entry. Your memories are unaffected.

### Cloud mode

- Fixed: in cloud mode, the first turn of a new Codex conversation was often not saved right after setup, or after Codex updated itself, because Cairn was still checking the Codex program. It is now saved without waiting for the check. And after you run setup, the first conversation no longer says that memory is paused because of an earlier check.
- Fixed: in cloud mode, a Codex turn could be missed when the disk was slow at the moment the turn ended, or when the turn before it was still being sent. It was saved only if you went on in the same conversation. Saving now finishes in the background.
- In cloud mode, running setup again to update Cairn now keeps the place where saving stopped. Before, what you said since the last save was skipped. A new sign-in still starts from the present.
- Fixed: in cloud mode, the first turn after Codex moved a conversation to another file was not saved.
- On macOS, setup in cloud mode now says how to sign in to the memory tools in Codex.

## 0.3.16 — 2026-12-29: what you type while saving is off stays out, and tools without another sign-in

- **Update the plugin to get these changes.** An installed plugin stays at its version unless automatic updates are on. In a terminal, run `claude plugin marketplace update cairn-memory`, then `claude plugin update cairn-memory@cairn-memory`, and restart Claude Code.
- **What you type while saving is off is now never sent, also not later.** Before, it could still be sent when you turned saving on again and went on with the same conversation: after the **Automatic memory** option was off, with `CAIRN_MEMORY_CAPTURE=off`, without a Cairn token, or while the plugin was disabled. (Cairn already left out what you typed while it was paused.) Now a turn is sent only if the plugin saw it while saving was on. This needs Claude Code 2.1.196 or later; with an older version the rules stay as they were.
- **Claude's Cairn tools now work as soon as you have run setup, without another sign-in in `/mcp`.** They use the account you set up. Claude can then save, find, read and forget your memories and document cards when you ask, and search by itself when your question depends on something you saved. It can also read the original words of your saved conversations. The token you already have can do all this from now on; you do not have to approve anything again.
  - If you never ran setup and had signed in with `/mcp`, sign in there once more after the update.
  - If you signed in with `/mcp` to another account than the plugin's, the tools use the plugin's account after the update. To use the other one, sign in with `/mcp` again. When that sign-in ends, the tools go back to the plugin's account. The reply to every save says which account it went to.
  - If you gave the plugin another endpoint, the tools now connect there, too. Write it without a slash at the end.
- **Fixed: `/cairn-memory:pause` did not pause when Claude Code and Codex share one memory.** It answered `pairing_needed`, and Cairn went on saving and looking up memories. `/cairn-memory:resume` and `/cairn-memory:status` did not work there either. All three work now, and a pause covers both tools. On every computer, when a pause does not succeed, the answer now begins by saying so and tells you what does stop Cairn.
- The plugin's skill now also tells Claude to search Cairn before project work, a draft or advice that your earlier decisions can shape. Claude reads the skill only when it uses it, so it will not search every time.
- **When Claude Code starts the plugin with a Node.js that is too old, the plugin now tells you, at most once a day.** Before, nothing was saved and no memories came, and nothing said why. This happens with versions before 18.17 and with 20.0 to 20.2, for example when nvm loads a newer one only in some terminals. `/cairn-memory:status` says it as well. If Claude Code finds no Node.js at all, the plugin cannot start and cannot tell you: a terminal then shows `Executable not found in $PATH: "node"`, and the editor extension shows nothing.
- When a computer is so busy that Claude Code stops the plugin's hooks, a turn can be left out. When you send a message while Claude still answers and then stop its turn with Escape, normally only your message is saved, and not what Claude had answered by then. `/cairn-memory:status` now shows how many of your turns were left out in the last seven days.
- **When you send several messages while Claude is still answering, and Claude then forgets something in Cairn, none of them is saved.** Before, only the last one was left out.
- **Fixed: after Claude forgot something in Cairn, what it said next could still be sent** when you changed the plugin's account or paused saving around that time, or when Cairn did not know the conversation yet. Now, where Cairn goes on in the middle of a conversation, what Claude says always stays out until you type your next message, also the answer to a slash command.
- **On Windows the first turn is now saved in more cases:** when the computer was too busy at the start of a conversation, in a forked conversation, and after a pause.
- **If you use two Cairn accounts on one computer, a pause on the website now concerns only its own account.** Before, once one account had been paused and turned on again, Claude Code could save nothing and find no memories under the other one, although `/cairn-memory:status` said it was active. And when both had been paused equally often, what you typed during the second account's pause could be sent when you turned it on again.
- What an earlier version could not save yet is still saved once after the update, by the rules of that version. If your account was ever paused on the website, the first turn in each conversation that you continue after the update may not be saved.

## 0.3.15 — 2026-12-26: what you tell Claude during a turn is saved too

- **What you say while Claude is working is now saved:** text you type in between, your choices in Claude's menus together with the question, and plans you approve or send back with your reason. Before, only the message that started the turn and Claude's own words were saved, so a decision you made in a menu was missing. From a menu, only the question, the options you chose and what you typed are sent, never the other options, their descriptions or previews. From other tools nothing is sent, as before. Known credential formats are masked on your computer first.
- **Runs that a program starts (`claude -p` or the Agent SDK) are no longer saved.** What a program tells Claude to do is not your conversation. Cairn still adds memories to their prompts, and nothing that was saved before is deleted. To save something from such a run, let it call Cairn's own tools.
- **The turn in which Claude forgets or deletes something in Cairn is no longer saved:** your message, the answer and everything in between. Before, what you asked it to forget could be saved again with that turn. Earlier turns can stay saved, for example one in which Claude asked whether to delete a card.
- **A save now waits for Claude's answer.** Claude Code asks for a save a moment before it writes the end of the answer. When Claude Code names its last answer, as recent versions do, the save normally waits until that answer is in the conversation file, for about three seconds at most; an answer that comes even later normally goes with the next save. Before, a save that started quickly could miss the answer: it came with the next turn, or never when there was none.
- On a busy computer, the first turn of a new conversation could be skipped once you had paused memory, or had set up Codex as well. On macOS and Linux your first message can now make up for a start that was too slow.
- Memories that Cairn adds to a prompt now show a date if it is known, so that Claude can tell an old one from a new one: the day they were saved, or the day of the conversation they come from.
- **Turns that one account could not save are not sent to another account, now on Linux and macOS too.** When you restart Claude Code under another account, an open conversation is saved from the next turn on. On Linux and macOS, a conversation that an earlier version began to save belongs to the account that uses it first after the update. A new token counts as another account, for example after you signed out of Claude Code and ran `npx @cairn-ink/memory setup` again: turns that were not saved before stay unsaved. On Windows the next turn is now saved as well; before, it was skipped.
- Claude can now also search Cairn by itself when your question depends on something you saved. Before, the plugin's skill told it to use Cairn only when you asked. Saving and forgetting are still only for when you ask.
- Claude Code on the web no longer shows the notice about a missing token, because setup cannot run there.
- **Fixed: on computers where your group can write to every new folder (`umask 0002`, the usual setting on Ubuntu), the plugin saved nothing and brought no memories, although `/cairn-memory:status` said that it was active.** Claude Code creates the plugin's data folder with that setting, and the plugin refuses a folder that others can change. The plugin now takes that permission away from its own folder (`~/.cairn-memory` where it still uses that older one), and changes no other permission. After the update, a new conversation is saved from its first turn. If you update from 0.3.12 or older, that begins when you start Claude Code for the second time (see 0.3.13). If you go on with an earlier conversation, it is saved from your second message on. What could not be saved before is not added.
- When the permissions of that folder keep Cairn from saving, `/cairn-memory:status` now says that nothing is saved, why, and what to do. Known limit: if the whole folder belongs to another account, for example because Claude Code was once started with `sudo`, nothing is saved either, but status still says active.
- Fixed: on Windows 11 24H2 and Windows Server 2025 with Node.js 22.12 to 22.16, 23.11, 24.0 or 24.1, automatic memory did nothing at all.
- Fixed: the plugin told Claude that a card other people can read is never deleted when you ask it to forget one. A shared team card is deleted for the whole team if you wrote it or own the team. The plugin now asks Claude to say first what will be deleted, what goes with it and for whom, and to wait for your answer.
- Known limits: menus and plans are saved only with Claude Code versions that record who answered them (seen from 2.1.307). What you type after a slash command, and the reason you type when you refuse an ordinary action, are not saved yet.

## 0.3.14 — 2026-12-23: Windows saves the first turn, and saving no longer stops without a word

- **On Windows, a new conversation is now saved from its first turn.** Before, the first turn was skipped, so a conversation with a single question was not saved at all. Resumed and forked conversations still start from where they are, and turns that were skipped before this version are not added afterwards.
- **If Cairn's token is missing, Claude Code now tells you when a conversation starts,** at most once a day, in English or Chinese, and says how to turn saving back on: run `npx @cairn-ink/memory setup` again and restart Claude Code. Signing out of Claude Code deletes the token, and signing in again does not bring it back. Before, automatic memory simply stopped. A similar line appears once if you installed the plugin but never set it up. Neither appears after you turned automatic memory off yourself.
- **On a busy computer, a turn is no longer lost because saving did not start within one second.** Claude Code now waits up to ten seconds for it. Normally it takes a fraction of a second.
- A turn that could not be saved, for example because Cairn could not be reached or the computer was shut down, is now saved when you start a new conversation in the same folder, and not only with the next turn of its own conversation. A new conversation picks up only the turns that failed, never text from before a pause, from another account, or typed while saving was off. `/cairn-memory:status` shows what is still waiting.
- If you used automatic memory before 0.3.13, the update to 0.3.13 could leave it off when you use only the editor extension, because the `claude` command was not found, or when the token was missing at that moment. 0.3.14 turns it back on, once. If you turned it off yourself or never used it, it stays off.
- Known limits: on a very busy computer the first turn of a conversation can still be skipped on Windows, because the start of a conversation has one second. On Windows, runs that a program starts (`claude -p` or the Agent SDK) still skip their first turn, as before.

## 0.7.8 — 2026-12-23

- **Fixed: on Linux and WSL, automatic memory works with Codex again.** Since Codex 0.168, Cairn no longer saved your conversations automatically. Since Codex 0.169, cloud mode also no longer brought related memories into your prompts. Both work again, also for the Codex that comes with the VS Code extension.
- **If you already use Cairn with Codex, run setup again. Nothing is saved automatically until you do this.**
  - Cloud: run `npx @cairn-ink/memory@latest setup`, then close Codex and open it again.
  - Local storage: close Codex, wait two minutes, then run `npx @cairn-ink/memory@latest setup --local`. If it prints a `local-cutover --confirm` command, run that command too. If it says that the legacy daemon is still running, run `codex app-server daemon stop` and try again.
- **Fixed: local storage checks the program that Codex really runs.** Codex runs conversations in a background program with its own copy. Setup checked only the `codex` command, so on the current local engine it could say that saving is on while nothing was saved.
- **Fixed: setup no longer upgrades local storage without one of your tools.** If saving could not be turned on for Claude Code or Codex in the first setup, the next setup started the upgrade anyway, and that tool could not be saved afterwards. Setup now turns on saving for that tool first, and asks you to run it once more for the upgrade.
- **Fixed: on the current local engine, saving no longer stops when Codex updates itself.** Cairn now checks the new Codex program by itself, and a conversation that was being saved continues where it stopped. The first message after an update can wait about a second for this check. `npx @cairn-ink/memory status` tells you while saving waits. Before, saving stopped without a message until you ran setup again.
- **Fixed: on the current local engine, a conversation that starts while another one is being saved is now saved too.** Before, its start could be dropped when another conversation of the same tool was being saved at that moment. A Claude Code conversation was then not saved at all, and a Codex conversation lost its first message. The start now waits until the other save is finished, at most 30 seconds. Setup, turning saving off and uninstalling also wait for a message that is being saved, at most 45 seconds, and say so. Ctrl-C ends the wait.
- **Fixed: long turns are now saved to the end.** When the AI used many tools in one turn, only the beginning of the turn was saved at once. The rest came later with your next messages, or not at all. This applies to Codex in cloud mode, and to Claude Code and Codex on the current local engine. An extremely long turn can still need your next message to finish. The previous local engine still works the old way. Run setup to upgrade it.
- **While an upgrade of local storage waits for your confirmation, conversations are not saved, in Claude Code either.** After you confirm, conversations that were already being saved catch up. Of a Codex conversation that you started in the meantime, only what you say after you confirm is saved. If you started one in Claude Code, close it and open it again after you confirm (`claude --resume`). Otherwise it is not saved. Setup and `status` now say that saving waits. They did not before.
- **On the current local engine, if setup stops in the middle of an update, local memory can stay stopped until you run setup again.** For example, you closed the window. While it is stopped, new conversations are not saved, and the memory tools do not work. `status` now tells you when this is the case and asks you to run setup again. Before, it said that local storage was active.
- In cloud mode, a Codex conversation that Cairn had saved before is saved again from this update onwards. What was said while automatic memory was stopped is not saved.
- In local storage, a Codex conversation that Cairn had saved before continues from the place where it was last saved. What was said after a Codex update had stopped automatic memory is saved too: what you typed and what the AI replied. If you do not want that, start a new conversation after this update and do not continue the old one.
- A Codex conversation that you started while automatic memory was stopped is saved from this update onwards.
- A few conversations that stopped with Codex 0.168.0 do not start saving again by themselves. Start a new conversation, and it is saved as usual.
- Cloud setup for Codex offers the browser sign-in again. With these Codex versions, 0.7.7 could connect Codex only with a pasted access token, and without automatic memory.
- **Fixed: on Windows, cloud setup works when npm installed Claude Code.** Before, it stopped with "A Claude Code command failed. Nothing was changed." It also stopped when Codex was on the computer. If setup failed for you, run `npx @cairn-ink/memory@latest setup` again.
- On new Windows versions (11 24H2 and later), some Node.js versions (22.16, 24.0 and 24.1) have a fault that keeps Cairn from saving. Setup now says so and asks you to update Node.js.
- **On macOS, Codex still has no automatic memory, in cloud and in local mode.** Only the memory tools are supported. Claude Code is not affected. In cloud mode, setup and `status` now say so. Before, they could say that automatic memory was installed, or tell you to update Codex.
- Replies that Codex marks as hidden, blocked or replaced are not saved. What you typed is saved as usual.
- Known limits:
  - This version knows the conversation format of Codex up to 0.180.0, and of the builds in the VS Code extension up to 0.180.0-alpha.5. The extension updates its Codex every few days. If a later Codex version changes the format, automatic memory stops again until Cairn is updated. Setup and `npx @cairn-ink/memory status` tell you when that happens.
  - Local storage: Cairn checks each new Codex program once, which takes about a second. If this check takes longer than ten seconds, what you said in a new conversation before the check was done is not saved. What you say after it is.
  - Cloud mode: after setup, or after Codex updates itself, Cairn first checks the Codex program in the background. In a new conversation, what you say before this check is done may not be saved. What you say after it is.
  - Local storage: if setup keeps saying `recovery_required` for a tool, turn its saving off and on again. Run `npx @cairn-ink/memory config --local-capture off --client claude` (or `codex`), then the same command with `on`, then setup. If the confirmation of an upgrade keeps failing, run `npx @cairn-ink/memory local-cutover --abort` first, and run these commands only when it has succeeded.
  - If 0.7.7 already upgraded your local storage without one of your tools, saving still cannot be turned on for that tool. Setup shows it as off.

## 0.7.7 — 2026-12-20

- **Setup has a new opt-in option, `--handoff`. It lets Claude Code and Codex send one-off tasks to other assistants through Cairn and get their replies.** It is available only to accounts on the early-access list. Without `--handoff`, setup installs no handoff tool and no reply hooks.
- When the Cairn service supports it, a browser sign-in now tells your Cairn account which tool was connected (the tool name only), so the website can show it as connected. If that report fails, setup prints one line and the sign-in still succeeds.
- **The new local engine now lists memories in a context read by relevance by default.** To go back to date order, add `"--context-read-order", "date"` yourself at the end of the `args` list of `cairn-local` (in `~/.claude.json` for Claude Code, or `~/.codex/config.toml` for Codex), then restart the tool. Remove these two entries before you run `setup --local` again or upgrade, and add them back afterwards. If you leave them in place, setup stops before replacing the entry. Your memories are unaffected.
- Fixed: on the new local engine, after you forget text, the memories, topic titles and cards made from a conversation turn that contains it are hidden at once, in every read and before any text is sent to a model. Before, they could stay visible, including when a copy of that turn arrived after the forget.
- Fixed: automatic memory no longer saves, or sends to a model, a generated memory that repeats text you forgot word for word. A reworded version is not detected.
- When a captured conversation contains a message longer than 20,000 characters, the other messages are now kept. The long message is skipped and not stored. Before, the whole batch was lost.
- The local program now refuses a `--session` value that starts with `mcp-save:`. That prefix is reserved for saves.
- Local searches can return linked document cards faster when both keyword and meaning search find the same cards.
- Reads that bring linked document cards no longer recompute the same source checks for every card that cites the same message.
- A few long document cards no longer keep the card index from finishing. Before, cards could stay out of search results and every read took longer. 0.7.4 is affected.
- A read whose card step was stopped by its time limit now says that some cards may be missing.
- If the time limit expires while formatting the reply, a card that disappears can no longer prevent delivery of valid memories.
- On slow computers, the first memory read after startup now tells you if meaning search could miss stored memories. Later reads can continue preparing them.
- Reads that bring along long linked document cards spend much less time counting tokens before they reply.
- On slow computers, preparing cards for meaning search no longer starts over when a read runs out of time. The cards already checked are kept.
- Adding a card to the card index now spends less time checking its sources while it holds the store's write lock.
- Known limits:
  - Known limitation: if you have forgotten any text, then memories and cards that come from a very long conversation turn may also be hidden, even when that turn does not contain the forgotten text, because Cairn could not finish checking it in time.

## 0.3.13 — 2026-12-15: new installs start with automatic memory off

- New installs of the Claude Code plugin start with automatic memory off. While it is off, the plugin's hooks send nothing to Cairn. Turn on **Automatic memory** in the plugin's settings and enter a Cairn token, or run `npx @cairn-ink/memory setup` (0.7.6 or later), which turns it on for you. `/cairn-memory:status` says when it is off. If you already used automatic memory with a Cairn token before 0.3.13, it stays on: the first session after the update saves the setting as on, once, and automatic memory works again from the session after that. That first session runs without it. If you later turn it off, it stays off.
- The plugin's Cairn connector now uses the fixed address `https://cairn.ink/api/mcp` and signs in with your Cairn account in the browser, so it also works in claude.ai and Cowork. It no longer uses the token or a custom endpoint; those are now used only by automatic memory. Existing installs: run `/mcp` once to sign in.
- New `cairn` skill tells Claude which Cairn tool fits a request such as "remember this".
- The plugin README is now a short guide for users. The previous detailed notes moved to `docs/claude-plugin-details.md`.

## 0.7.6 — 2026-12-16

- Setup now turns on automatic memory in the Claude Code plugin, which starts with it off from plugin 0.3.13. Setup 0.7.5 left it off.
- With plugin 0.3.12 or earlier, which has no automatic memory option, setup saves the sign-in as 0.7.5 did, so Claude Code does not refuse the save.

## 0.7.5 — 2026-12-13

- **After you confirm the upgrade, you can now delete the card-embedding consent.** Run `npx @cairn-ink/memory setup --local --withdraw-card-embeddings` (it also works before you confirm). Cairn then no longer sends text from this store to OpenAI; a request it had already started sending may still finish. A save in progress at that moment may fail; send it again. If saves keep failing after you withdraw, restart your tools. While `OPENAI_API_KEY` is set, the next `setup --local` asks again, and even pressing Enter records consent for memory text. To stop completely, also remove `OPENAI_API_KEY` from your tools' environment and restart them.
- **The new local engine now adds up to two related cards to a memory read by default.** This happens when your AI tool asks for current memories and cards together without choosing a reply format. A card can be added when its main source comes from the same conversation as a memory in the reply.
- With these cards, replies are longer and reads take longer. On a shared test machine, a reply grew from about 2,900 to 4,100 tokens, and the typical read after warm-up went from about 240 ms to 420 ms. With some AI models, answers to questions that do not depend on the assistant's earlier replies can be slightly less accurate.
- To stop adding these cards, add `"--context-read-linked-cards", "off"` yourself at the end of the `args` list of `cairn-local` (in `~/.claude.json` for Claude Code, or `~/.codex/config.toml` for Codex), then restart the tool. This works only on the new local engine. Cards can still appear in ordinary search results. With `"on"` instead of `"off"`, only cards linked directly to a memory in the reply are added.
- Setup does not keep these two entries. Remove them before you run `setup --local` again or upgrade, and add them back afterwards. If they are still there, setup stops before replacing the entry, and your memories are not affected. Claude Code setup says "The Claude Code local entry changed. Check it before replacing it." and prints commands to remove and add the entry; Codex setup says "Codex settings changed while you answered. Setup stopped before writing." In either case, remove the two entries and run setup again.
- When the ranking of related cards is incomplete, Cairn now tells your AI tool so, including when the search by meaning ran out of time.
- Fixed: on the new local engine, after you forget or erase a memory that had been saved through a different Cairn connection in the same conversation (for example, an AI tool and the desktop app), its text no longer shows in a card you made yourself that cites it or in that card's evidence, and its saved copy no longer appears when your saved conversations are searched or listed. 0.7.4 is affected.
- Fixed: on the new local engine, if you used Cairn 0.7.0 with an OpenAI key, an automatic update Cairn had added to one of your cards could still show after you forgot a memory it was based on. Cards no longer show these automatic updates. 0.7.4 is affected.
- Saving or correcting a memory now also replaces email addresses and phone numbers in it with [REDACTED], as it already did for API keys, passwords and other secrets. Memories saved before this version are not changed. A memory longer than 600 characters that contains such a detail is not saved: shorten it or remove that part. When you forget something, other saved text that matches it after these details are replaced is hidden too.
- Fixed: if your local memory was upgraded to the new engine and you then disconnected only one tool (for example with `uninstall --local --client claude`), `setup --local` now reconnects it. In 0.7.4 it said setup was complete without reconnecting that tool.
- Capturing large conversations is faster on Node 22.
- Fixed: on a slow or busy computer, a memory search could occasionally match words only, even with meaning search on. Nothing wrong was returned and nothing extra was sent.
- Searching your saved conversations is faster after the first search, so on large stores memory reads include matching conversation text more often.
- When the new local engine searches your saved conversation text, it now checks the newest messages first. Each search checks up to 4,096 messages and can stop sooner at its text or time limit. Older messages may be skipped, but memories and cards saved from them can still be found.
- On Linux, `npx @cairn-ink/memory daemon stop --local` now stops the new engine's shared memory service cleanly while your tools are connected but idle. Let reads and saves finish first. An open tool can start the service again.
- If a memory search fails because Cairn is still replacing its search index after a change, the error now tells your AI tool that it can try again. If that search has already run out of time, the error still says not to retry.
- Codex in cloud mode: if you reopened an earlier conversation while capture was paused on the website, turns you typed during the pause could be sent after you resumed. Fixed. After you resume, the first turn in each open Codex session may not be captured.
- Fixed: saving some very long text (for example, many lines that begin like a private key) could take a long time. Secrets in such text are still replaced with [REDACTED].
- Known limits:
  - Known limitation: when you save, a run of 9 or more digits on its own (for example a CI run ID or a Unix timestamp) can be taken for a phone number and saved as [REDACTED]. Git SHAs, UUIDs and hexadecimal IDs are not affected.
  - Known limitation: in rare cases (the Claude CLI cannot run, or an earlier uninstall did not finish), setup can say it is complete without connecting any AI tool.
  - Known limitation: with an OpenAI key, saving a memory needs a connection to OpenAI. If OpenAI cannot be reached, that save fails and you can retry. To save without OpenAI, remove the key.
  - Known limitation: before an upgrade, setup keeps a copy of your local store. If you restore that copy, or any older copy of the store (for example from a system backup), memories you forgot after that copy was made are visible again, and anything saved after it is lost. Delete setup's copy once you no longer need to go back.
  - Known limitation: if you forgot or erased a memory before 0.7.5, and the same memory had also been saved by a tool you connected to Cairn under its own custom name whose conversations are no longer in your store, its text can still show in your saved conversations and in cards that cite it. To hide it, save exactly the same text again as a new memory, then forget that new memory.

## 0.3.12 — 2026-12-12: a website resume no longer sends paused turns

- Fixed: if you reopened an earlier conversation while capture was paused on the website, turns you typed during the pause could be sent after you resumed.
- After you resume on the website, the first turn in each open session may not
  be captured, and the first prompt after the resume may get no recalled
  memories. Both work again from the next turn.

## 0.7.4 — 2026-12-11

- The local word index rebuilds faster after memory and card changes.
- After you save, correct or forget a memory, reads of your memories recover much sooner. In our tests, with about 3,000 memories the first one or two reads right after a change failed, and reads worked again within about a second; with about 5,000, within about 2 seconds; with 10,000, within 30 seconds. Larger stores can take longer. In 0.7.3, reads kept failing for at least 15 seconds at these sizes, and for at least a minute with 10,000. Nothing is lost or exposed. 0.7.5 is planned to remove this by updating the index in place.
- Local memory reads prepare far fewer database statements, so each read does less work.
- Viewing a topic and recalling its evidence are much faster on stores that have topics from an earlier version and forgotten memories.
- After your local memory is upgraded to the new engine, forgetting a memory that replaced an older one can make the older memory current again. If the two texts are mostly the same (for example, only a few words changed), the older one stays an earlier version and does not come back. On the previous local engine, the older memory stays an earlier version. There is no way yet to bring an older memory back by hand.
- A topic name that came from a card is no longer shown after that card is deleted, corrected or hidden by a forget; the topic then shows without a name. For this, setup upgrades the local store once more, and keeps a backup first.
- On the previous local engine, after you forget one of several memories saved from the same message, reading memories no longer returns that message through the others. Forgets made with installer 0.6.9 or earlier are not covered yet; see the known limitation on old forgets.
- Card embeddings: if you agreed to card embeddings in 0.7.3, Cairn also sends the text of cards built before you agreed to OpenAI, a few at a time in the background, and sends a card again after it changes. The 0.7.3 setup text did not say this; 0.7.4's does. You are not asked to agree again. To stop, remove `OPENAI_API_KEY` from your tools' environment and restart them.
- If an older setup meets a store that a newer Cairn already upgraded (for example when `npx` runs a cached older version), setup from this version on says so and prints `npx @cairn-ink/memory@latest setup --local`. The local memory tools and the capture hook name the same command.
- When a first `setup --local` leaves the upgrade to the next run, it now says to run setup again. `local-cutover --confirm` with nothing prepared now says "Nothing to confirm yet" and how to prepare the upgrade.
- On the previous local engine, `setup --local` now keeps the launch settings you added to the `cairn-local` entry, such as its `env`, when it registers the entry again; before, it dropped them. If it cannot keep them safely, for example when it runs inside a Claude Code session, it stops before changing the entry and says what to do. When setup refuses the upgrade for an installation with a configured model, it now says how to keep that installation working after January 14.
- On the previous local engine, the engine now prepares its search views as it starts, so in our tests the first memory read after a restart no longer failed on stores of up to about 5,000 memories.
- Capturing a conversation is less likely to fail while the local store is busy: it waits for the write lock within its time limit.
- Fixed: when a newer Cairn session took over the local memory service, an already-open session could briefly fail to connect to memory. It now retries that connection.
- Fixed: if an earlier installer left reconnecting your local memory unfinished, running setup after the upgrade now finishes it, even when the memory engine changed in between. If you pick only one tool while the reconnection is still unfinished, setup stops and shows the command to run instead, so the two tools never end up on different versions.
- Fixed: when your local memories are still in use but setup cannot confirm the store, Cairn no longer suggests clearing its settings, which could send setup into the same error again. It now says your memories are still on this computer and asks you to open an issue. `uninstall --local --purge-config` also refuses while the settings point to a store in use.
- Known limits:
  - Known limitation: if you forgot a memory with installer 0.6.9 or earlier, other memories saved from the same message may still show that message as their source. This mainly affects memories saved with the capture tool. A fix is planned for a later release. Until then, forgetting those other memories as well removes the source.
  - Known limitation: if you followed an earlier installer's advice to purge the local configuration (`uninstall --local --purge-config`) while your memories were still in use, your memories are still on this computer, but this release cannot reconnect them. Setup and uninstall now say so and ask you to open an issue. Issues are public: include only the line setup prints, not your memories or file paths. Don't delete any Cairn files. Reconnecting them is planned for a later release.
  - Known limitation: if your local memory was upgraded to the new engine and you then disconnected only one tool (for example with `uninstall --local --client claude`), setup does not reconnect that tool, even though it says setup is complete. Your memories are kept. To reconnect it, run `npx @cairn-ink/memory@latest uninstall --local`, then `npx @cairn-ink/memory@latest setup --local`; neither command deletes your memories. A fix is planned for a later release.
  - Known limitation: after this version upgrades your local store, don't run setup from 0.7.3 or earlier, such as a version `npx` kept in its cache. It can report success but switch your tools to an older engine that cannot open the store, so saving and reading memories fail. Your memories are kept. Run `npx @cairn-ink/memory@latest setup --local` to fix it.

## 0.7.3 — 2026-12-08

- **If you use local memory with an OpenAI key, upgrade and confirm before January 14.** This applies to 0.6.x installs, and to 0.7.x installs where you have not run `local-cutover --confirm`. OpenAI retires gpt-4.1-mini that day. Older local installs with an OpenAI key use that model, so the steps that call it stop working. Installs without a key are not affected. This version no longer uses that model. Run `npx @cairn-ink/memory@latest setup --local`. When it has prepared the upgrade, it prints the confirm command; run it as `npx @cairn-ink/memory@latest local-cutover --confirm`. Installs older than 0.6.11 can need a second `setup --local` before the upgrade is prepared.
- **Local search can match by meaning in `find_memory_candidates` and `read_memory_context`, if you agree.** With an OpenAI key, `setup --local` shows what is sent and asks before turning this on, and asks again in later runs until you agree. For scripts, `--agree-card-embeddings` answers yes; a run that cannot ask leaves it off, and `--yes` does not count as agreeing. Agreeing lets Cairn send card text and your search queries to OpenAI for embeddings. Without a key, or if you do not agree, nothing new is sent and these tools keep matching words. A search sends its query only when it can use stored vectors: at most once per search, and once more for each further page of results.
- On Linux, `daemon status --local` shows how many embedding requests each feature has sent.
- `read_memory_context` fills more of its 3,000-token budget: up to 96 short items when no limit is given, instead of 64.
- **One very long message no longer stops a conversation from being saved.** A message over 20,000 characters is skipped, the rest is saved, and `status` shows how many were skipped. Conversations that stopped for this reason in an earlier version resume, unless that version had already tried to save the long message.
- **An upgrade prepared by an older version is prepared again.** Run `npx @cairn-ink/memory@latest setup --local`. Use `@latest`, because `npx` can keep running an older cached version.
- After preparing an upgrade, setup prints the commands that finish it or go back. It shows the OpenAI disclosure once instead of once per client.
- **Forgetting reaches more places.**
  - A conversation message hidden by a forget stays hidden, even when Cairn can no longer recheck why it was hidden.
  - A card built from the same message in a resumed or forked conversation is hidden too.
  - When setup converts an older store, it removes the quoted source of a message you had already forgotten. Other memories that cite that message keep their text.
- Known limits:
  - If a local upgrade is interrupted while you are confirming it (a crash or power loss) and you then run a newer version, the newer version may only say that the upgrade is paused. Finish it with the version you confirmed with, for example `npx @cairn-ink/memory@0.7.2 local-cutover --confirm`. Your data is kept.
  - If confirming was interrupted, `local-cutover --abort` can refuse while another Cairn session has the store open. Close it, then run the same command again. If abort says the upgrade can no longer be aborted, finish it with `local-cutover --confirm`.
  - If setup refuses to prepare the upgrade because local cutover is unavailable for model-configured installations, the older engine keeps running, and on January 14 its steps that call gpt-4.1-mini stop working.
  - A single transcript line larger than 32 MiB still stops saving the rest of that conversation.
  - Hiding errs on the side of hiding more. If a message ID was refused as forgotten and different text is later archived under the same ID, that message and the memories citing it stay hidden.

## 0.7.2 — 2026-12-01

- **Local installs first set up with installer 0.7.0 or 0.7.1 now move to the new memory engine.** Before, these installs stayed on the previous engine even after you ran `setup --local` again. Now a second plain `npx @cairn-ink/memory setup --local` checks the store and migrates a copy, as it already did for installs from 0.6.11 and 0.6.12. The existing store keeps serving until you run `cairn-memory local-cutover --confirm`. Installs first set up with this version follow the same path.
- **A plain `setup --local` starts the upgrade only when the existing install is healthy.** "Healthy" means its recorded Node still runs and every connected client uses it. In every other case, setup repairs or changes the existing install on the previous engine, as before, and the next plain `setup --local` offers the upgrade. That covers:
  - Node has moved;
  - you add a client with `--client`;
  - you turn capture off with `--no-capture`;
  - Codex needs requalifying;
  - the Codex check fails.
- **When setup cannot start the upgrade, it now says why**, in English and Traditional Chinese. Before, it said only "Local cutover paused. Close local Cairn sessions, then retry." An unsafe data directory is still reported as unsafe. When an upgrade is left paused, the message names `cairn-memory local-cutover --abort` to return to the previous engine.
- The privacy notice from a fresh local setup now describes the installed engine first. It then describes what the new engine sends once you confirm the upgrade. What each engine sends is unchanged.
- Known limits:
  - If setup refuses the upgrade after it has already stopped the previous engine's background server, that server stays stopped until the next client connection starts it again. Your data and client registrations are unchanged.
  - While an upgrade is paused, `uninstall --local`, `config --local-capture` and the capture controls refuse with a message to detach and purge. You don't need to purge: run `cairn-memory local-cutover --abort` first, then run the command again.

## 0.7.1 — 2026-11-30

- **Forgetting reaches conversations imported later in two more cases.**
  - A forgotten sentence that comes right after a hidden password or key now also hides memories that already cite that conversation.
  - On import, a copy refused for another reason (window, span, receipt tombstone or fence) is now checked for forgotten text. Memories citing a forgotten turn inside it are hidden.
- **If the background server cannot start, or refuses a session before the session attaches, that session is served in-process.** For example, this happens when the server does not start in time. The client keeps its Cairn tools. The engine prints `cairn_daemon_fallback:` and the reason to its error output. A store that another active background server already serves is still refused. A session that fails after it attached still ends, because a tool call may be in flight.
- If you run `uninstall --local` or `config --local-capture off` while a local upgrade waits for confirmation or was interrupted, the command now stops without changing anything. It names the next commands: `local-cutover --confirm` or `--abort` for a waiting upgrade, and `setup --local` or `local-cutover --abort` for an interrupted one. It no longer suggests purging your configuration.
- If `.legacy-cutover.json` was restored as a symbolic link, `uninstall --purge-config` now removes it. Before, setup kept recommending a purge that then refused.
- The `status` line for sessions served in-process is now also shown in Traditional Chinese.
- Known limits:
  - Forgotten text is not matched when it is paraphrased. Text longer than eight sentences is caught only as a whole line or a whole turn.
  - A legacy (pre-core) memory forget never hides the same text in another conversation; only its source session stays fenced.
  - Hiding errs on the side of hiding more. If a message ID was refused as forgotten and different text is later archived under the same ID, the memories citing it stay hidden.
  - Local installs whose capture was set up by hand to interpret conversations with a model (not through `npx @cairn-ink/memory setup`) stay on the previous local engine for now. Nothing is lost, and the previous engine keeps working.
  - Known issue: if confirmation is interrupted just as it takes the Codex configuration lock, it can leave an empty Codex lock file, and later setup runs refuse until you remove it. Make sure no other Cairn setup is running, run the `rm` command that setup prints, then run `setup --local` again.

## 0.7.0 — 2026-11-29

- **Local installs on Linux and macOS move to the new memory engine.** Rerunning `npx @cairn-ink/memory setup --local` on an install from 0.6.11 or 0.6.12 checks the store and migrates a copy. The existing store keeps serving until you confirm. `cairn-memory local-cutover --activate` runs the same check explicitly. `cairn-memory local-cutover --confirm` switches the registered clients, then removes the previous store, its migration backup and the old search indexes. Before you confirm, `cairn-memory local-cutover --abort` returns you to the previous engine. While an upgrade waits for confirmation, commands that need the new store say so and point to `--confirm` or `--abort`.
- Saved conversation IDs change once, at the upgrade. Run `raw list` to see the new IDs.
- **Keyed recall returns a compact set of whole memories.** With an OpenAI key and recorded consent, `recall_memory` returns up to 24 memories in rank order when no limit is given. The allowed range is 1 to 24. Only the recall query is sent, for embeddings. Without a key or consent, the reply is unchanged.
- **What the upgraded local engine sends to OpenAI.** With recorded consent and a key, it sends memory text when you save, correct or import, and recall query text, both for embeddings. Conversation capture builds Cards locally, and no saved conversation text is sent for extraction. Keyless installs send nothing. Running `setup --local` with `OPENAI_API_KEY` set records consent; if you add a key later, run setup again.
- Keyless capture creates word-matched Cards, without amendments or Card embeddings.
- **The MCP server starts when your client sets Node or loader variables.** If `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH` or a `DYLD_*` variable is set, the session is served in-process instead of by the shared background server, as in 0.6.12. `status` says so.
- **Forgetting reaches more places.**
  - Text you forget is hidden inside saved conversations, including ones saved more than 30 minutes from the forget. It is matched as a whole turn, a whole line, or a run of up to eight consecutive sentences. The saved row stays stored but is hidden from reads.
  - Forgetting a saved conversation message also hides memories built from it, on every read path, even when those memories have other sources. Every path that archives saved conversations records this, including archive imports.
  - A forget acknowledged by the background server leaves no forgotten text in the database's write-ahead log, even while another session has the store open.
- The previous engine, bundled for installs that stay on it, carries the 0.6.12 fixes.
- Installs older than 0.6.11 keep the previous engine in this release. A later release moves them.
- Known limits:
  - Forgotten text is not matched when it is paraphrased. Text longer than eight sentences is caught only as a whole line or a whole turn.
  - A legacy (pre-core) memory forget never hides the same text in another conversation; only its source session stays fenced.
  - A forgotten sentence that comes right after a hidden password or key, in a conversation imported later, may not hide memories that already cite that conversation. The conversation itself stays hidden. A fix is planned for 0.7.1.
  - On import, a copy refused for another reason (window, span, receipt tombstone or fence) is not checked again for forgotten text. A forgotten text inside such a turn may not hide memories that already cite it. This is planned for the next release.
  - Hiding errs on the side of hiding more. If a message ID was refused as forgotten and different text is later archived under the same ID, the memories citing it stay hidden.
  - Local installs whose capture was set up by hand to interpret conversations with a model (not through `npx @cairn-ink/memory setup`) stay on the previous local engine for now. Nothing is lost, and the previous engine keeps working.
  - Known issue: if confirmation is interrupted just as it takes the Codex configuration lock, it can leave an empty Codex lock file, and later setup runs refuse until you remove it. Make sure no other Cairn setup is running, run the `rm` command that setup prints, then run `setup --local` again.

## 0.6.12 — 2026-11-24

- **Local recall, memory details and related views hide evidence that shares a forgotten source.** Evidence from independent sources can still appear.
- In cloud mode, the bundled client's capture-request schema accepts optional transcript boundaries, a final-part marker and a parser version, and its validator rejects a range whose end is not after its start.
- Engine features that local setup does not turn on by default also changed:
  - Forgetting a memory can finish when a topic title came from an earlier source you already forgot.
  - Pausing stops new model requests from background Card updates. Saved conversation searches that match only on words skip the embedding service.
  - Session Start Next Steps withdraws an item whose sources share a message with something you forgot, whose text exactly matches a forgotten memory, or whose text exactly matches a forgotten message among its Episode's sources.
  - Episode Keep, including reopening a saved Episode or retrying a Keep, leaves out sources that share a forgotten message's identity or address.
  - Known limits: Keep does not detect the same text saved under a different message; a forgotten sentence embedded inside a longer Next Steps item is not detected by the local engine yet; and a Keep saved before 0.6.12 can still list a forgotten source's ID if that source had already been removed from its draft.

## 0.3.11 — 2026-11-23: turn off capture for one session or project

- Setting `CAIRN_MEMORY_CAPTURE=off` stops the plugin from capturing that
  session: the Stop and PreCompact hooks and the session-start boundary exit
  before reading the transcript, writing capture state or sending anything.
  Set it with a shell export, or per project in `.claude/settings.local.json`
  under `env`. Only the exact value `off` counts.
- Recall still works and writes no capture state; the optional start telemetry
  is unchanged. `/cairn-memory:status` says when capture is off for the
  session; otherwise its output is unchanged.

## 0.6.11 — 2026-11-23

- **On Linux, `daemon status --local` and `daemon stop --local` show and stop the store’s shared background servers.** The stop command can report that a server is still running. Setup records a capture identity for each connected tool, even with `--no-capture`, and uninstall keeps the engine while one is retained. A shared server normally exits about 30 seconds after its last session closes. To request an earlier stop, run `daemon stop --local` after closing the sessions and before uninstalling. When uninstall does remove the engine, it first asks these servers to stop, best effort. Uninstall keeps memory data.
- **The bundled local engine records interrupted Claude Code session starts separately and preserves completed starts during recovery.** When this engine runs the capture hooks, a later save can recover an eligible start attempt recorded by installer 0.6.10. When capture stays enabled, rerunning setup keeps the existing hooks on their pinned engine.

## 0.3.10 — 2026-11-23: capture windows say where they start and end

- Each capture request now also carries the byte range of the transcript window
  it belongs to, whether it is the window's last slice, and the transcript
  parser version. The range and parser are the same on every slice of a window
  and on retries, so the service can check that a window arrived whole before
  it uses it.
- The shared capture schema accepts the four new keys as optional, so other
  clients keep sending the same requests. Recall and the settings are unchanged.

## 0.3.9 — 2026-11-22: compact recall when the service offers it

- When the Cairn service says it supports context-read, recall first asks it
  for a compact set of memories: whole items, in rank order, within 9,000
  characters. If that request is slow or fails, the plugin sends the same
  recall request as 0.3.8.
- Until the service advertises context-read, recall works exactly as in 0.3.8.
- New setting `context_read` (on by default). Turn it off and the plugin never
  reads or writes its context-read state file.
- Known limit: if the context-read state file sits on a network or
  files-on-demand folder and a read of it blocks, recall still arrives on time,
  but Claude Code may stop the hook process at its timeout. Turning
  `context_read` off avoids this. See the plugin README.
- Capture, the protocol for other clients, and the installer are unchanged.

## 0.6.10 — 2026-11-22

- **An up-to-date local store opens without taking the writer lock.** Creating, upgrading or repairing a store still takes the lock.
- **Claude Code can recover a session if its start hook is cancelled or times out during a permission check.** The next save can recover it if permission and the transcript still match. If the transcript already existed at startup, saving resumes from its end at recovery time. A hook killed before any code runs still leaves the session unsaved, and an attempt left by an earlier capture authority is kept as it was.
- If the last client disconnects with a removal still pending, the removed message's search entry stays on disk until cleanup reaches it, and search never returns it. Once a client connects again, cleanup resumes: an entry already queued for removal is erased within seconds, and others within about a minute per 1,000 search entries while a client stays connected.
- **On local stores upgraded with the offline safety migration, listing memories skips those withheld after a forget and returns the rest of the page.**
- **Eligible Claude Code and Codex sessions from the same installation on Linux share a background memory server.** It starts with the first session and exits about 30 seconds after the last one closes. Sessions with different server environments use separate servers. On other platforms, for stores under `/mnt/` or on network filesystems, or if the shared server can't start, each session runs its own server.
- 0.6.9 also included a fix so Episode reads no longer fail on Node.js 24.22.3 (SQLite 3.54) for stores with content safety turned on. Installed local stores weren't affected.

## 0.6.9 — 2026-11-21

- **A session that starts while another one is saving is no longer lost.**
  Before, Claude Code could start a session while another session was saving.
  The start check then failed at once on the busy local store, and the whole
  session went unsaved with no visible error. Now the read-only checks wait up
  to 2 seconds for a short lock to clear.
- **A session whose start couldn't be recorded is recovered.** If the store
  stays busy longer than that and the start can't be recorded, Claude Code saves
  the session from its first message as soon as a later hook succeeds.
  Recovery uses the same permission and pause checks as an ordinary save.
  Nothing written before a pause or a consent change is saved later.
- **Search index cleanup keeps its turn order after a brief read error.**
  Deleted or forgotten text was never returned in search, and still isn't.
- **Known limit:** recovery covers a start that failed because the store was busy.
  If Claude Code cancelled the start hook, or the hook ran out of time, that
  session still isn't saved. Installer 0.6.10 added recovery for permission checks
  interrupted by cancellation or timeout.
- **Known issue:** Node.js 24.22.3 has SQLite 3.54 built in. With it, some
  searches run slower, and recall can return fewer results when you have a lot
  of saved memory. Your saved data isn't affected. Node.js 22, and Node.js 24
  up to 24.22.2, work as before. Setup uses the Node.js that ran it, so after
  you switch versions, run setup again.
- **Privacy note:** while the store is busy, the start hook now checks whether
  the session's transcript file exists before it confirms permission. It looks
  up the path only and doesn't read the file.

## 0.3.8 — 2026-11-17: wider start-boundary margin

- The synchronous start hook now has 1 second (was 300 ms), including Node
  startup, to record where a new session starts.
- On a very slow or busy computer, the first turn of a new session after a
  pause can still be skipped: a start hook that runs out of time records
  nothing, so that turn is not sent. The other known limitations listed for
  0.3.7 still apply.
- The protocol and installer are unchanged.

## 0.6.8 — 2026-11-17

- **New saves are searchable within seconds.** Local Raw search now indexes newly
  saved conversations first, so a new save is usually searchable within about 10
  seconds (a long turn can take about half a minute, and a turn with very many messages up to about two minutes) while the full index check
  continues in the background. Before, a conversation saved during a busy session
  could wait until the next full re-check.
- **Index cleanup keeps going while you work.** Index entries of deleted or
  forgotten conversations are now removed in the background even while new
  conversations keep being saved. Search never returns that text, whether or not
  cleanup has reached it.
- **The first full index build can take longer than in 0.6.7.** Allow about 15
  minutes per 1,000 saved messages on a typical computer and up to about 20 on a
  slower one; larger stores take less time per message (for 10,000, about 1.5 hours, or about 3 hours on a slower computer).
  Times depend on how your conversations are shaped. A re-check after each new save
  still takes about 5 minutes per 1,000 saved messages. While saves keep arriving,
  the full pass may not finish until saving pauses; new saves are still indexed
  first.
- **Upgrading from 0.6.7 runs the first full indexing pass once more.** Search
  reports partial coverage for about as long as a first build, and conversations
  the pass hasn't reached yet can be missing from results meanwhile.
- Share the estimated embedding budget across all connections to a running
  Cairn server, resetting at UTC midnight. The in-memory allowance also resets
  on server restart; it is not an account-wide spending cap.
- Give queries and maintenance separate slots. Maintenance can use at most
  90% of the configured daily dollar and request caps, reserving 10% for searches.
- Allow four concurrent OpenAI queries across the shared server by default,
  or one with the local CPU embedder. Each connection and the unbound path
  retain one query slot, alongside one server-wide maintenance slot.
- Skip saving Claude Code runs started by scripts or the Agent SDK (for example
  `claude -p`), detected from the hook's environment without reading the transcript.
- Apply the ten-minute wait after a purge to every part of the affected topic.
- Publish a new Card and retire other Cards whose current lines it marks out of
  date in one transaction, retaining bounded attempt accounting after failed writes.
- Keep split similarity topics under distinct keys, and count public Card deletion
  toward the topic's wait even when its action name resembles a replacement.
- A memory saved from the same message as a forgotten or corrected memory can now be corrected without deleting its conversation.
- Forgetting or correcting a memory now removes summaries of its receipt-named conversations and clears summaries built from their passages in the same transaction.
- Known limit: Forgetting a memory saved without a conversation leaves nearby conversations' summaries stored; read-time withholding is separate work.
- Known limit: Forgetting or correcting can be refused when a summary mixes named and unrelated fenced conversations. Delete the unrelated or source conversation, then retry; narrowing the forget fence to named conversations removes this limit.
- Known limit (local stores): after you forget or correct a memory, other memories that came from a conversation it hid keep a source that can no longer be read. Until each of them is corrected or forgotten, session start with background context is refused with `revision_conflict` (the default session start too, when one of them is a standing instruction), reading the memory source snapshot is refused with `revision_conflict`, and recall that asks for sources or reasons is refused (`source_unavailable`, or `revision_conflict` on stores upgraded with the offline safety migration). To find the affected memories, inspect each memory that came from a conversation the forget hid: an affected one reports a receipt count but returns no receipts. On stores upgraded with the offline safety migration, a memory from the same message as the forgotten one is not found at all (see the next sentence). On those upgraded stores, after you forget or correct a memory whose message produced other memories, listing memories for that namespace — and the time lists and the source snapshot — is refused with `revision_conflict` until each surviving memory from that message is corrected or forgotten by id. Recall still works and leaves those memories out; no read returns them any more, so this needs their ids from earlier output. Correct or forget those memories to clear it; deleting the conversation with the installed command does not clear it.
- Known limit (local stores upgraded with the offline safety migration, with session summaries turned on): after a forget or correction, listing conversation summaries, session start and opening a summary can be refused with `conversation_deleted` while a nearby conversation hidden by it still has a summary. `cairn-memory raw list` shows such conversations as `fenced=true hidden=true`; run `cairn-memory raw delete --conversation ID --yes` for each one that still has a summary. Deleting one removes that conversation's saved text and its summaries; the forget has already hidden them permanently, so nothing you can still read is lost. Correct or forget the other memories from that conversation first; otherwise, after forgetting a memory saved without a conversation, its own source conversation must be deleted as well.
- Known limit: For integrations that call the engine directly or run the MCP server with `--retained-raw-profile`: reading a saved conversation by its id and listing saved conversations are not yet stopped by a forget. On stores that were not upgraded with the offline safety migration they still return a conversation hidden by a forget or correction, with its text. On upgraded stores the hidden conversation is returned without its text, and listing saved conversations and the saved-text usage summary are refused (`evidence_unavailable`, `source_unavailable`) after a forget. Search, recall and memory sources do not return hidden conversations. Still open as of installer 0.6.10. `cairn-memory raw delete --conversation ID --yes` removes a hidden conversation's saved text. Installed setups do not expose these readers.
- Known limit: Until cleanup removes a deleted item's index entries, its word counts can still slightly affect other results' ranking scores; its text is never returned.
- Known limit: After you forget something, the conversation it came from and any resumed or forked copy of it (for example `claude --resume`) are not saved from then on. Any conversation that tries to save a message dated within 30 minutes of the forgotten message is not saved from then on either, including one you start right after the forget. To resume saving, start a new conversation more than 30 minutes after the forgotten message was written.
- Known limit: After any local forget, correct, conversation delete or Episode forget, conversations whose message times are unknown are hidden from Raw search, and a conversation that saves a message without a time is not saved from then on, including new conversations. Memories are kept. Claude Code and Codex normally record message times, so this only affects messages whose transcript entry has no timestamp.
- Known cost: Forgetting a memory now runs about one more database statement per event of each conversation summary it removes (about 20 ms more at 100 events on a slow machine).

## 0.6.7 — 2026-11-14

- Raw search now opens on macOS (directory link counts differ there).
- Known limit: When capture resumes after being turned off, Cairn reads up to the last 4 KiB of the conversation file, and for Codex up to the first 4 KiB to find its session header; some of those bytes may have been written while capture was off. They are used only to identify the session and check the file wasn't replaced, never saved or sent.

- Claude Code automatic saving now works on macOS with Node ≥22.16. Linux and WSL keep the existing transcript opener; the hosted runtime is unchanged.
- Codex automatic saving on macOS isn't supported yet; the memory tools work. To set up only Claude Code, run `npx @cairn-ink/memory setup --local --client claude`.
- `setup --local --no-capture` no longer prints default-on or Codex hook-approval notices, and status reports off only after capture has been disabled; an interrupted disable asks you to run the off command again.
- Known limit: on macOS, a process running as the same user or root can still redirect an open through precisely timed directory swaps during verification, without crossing a privilege boundary.

## 0.3.7 — 2026-11-13: later sessions after a hosted resume keep their first turn

Plugin and marketplace 0.3.7. Protocol stays 0.3.0. The installer version is not
bumped here.

- On Linux and macOS, capture the first turn of a new Claude Code session,
  including one-turn sessions, once this computer has already seen the hosted
  resume: in practice the second and later new sessions after a resume. This
  needs the synchronous start hook to finish within its budget and validate
  active local control. Missing transcripts additionally require locally
  published active hosted authority; unknown pending starts remain conservative.
  Existing transcripts retain their local-only start boundary check. Native
  Windows portable first-prompt authority is unchanged.
- Known gaps. Each skips a turn; none sends text written during a pause:
  - The first new session after a hosted resume, started before any other
    session on this computer has seen the resume, loses its first turn. A
    one-turn `claude -p` run right after a resume is not captured.
  - On an account that has ever paused, the first pause check after installing
    the plugin, or after upgrading from 0.3.5, skips the turn then in progress
    in each open session.
- Exclude leading copied history older than the new session's start, allowing
  five seconds for clock differences. Sessions with a boundary from before a
  pause continue to skip their unprocessed history after resume.
- Long non-English prompts and paths are no longer corrupted when hook input arrives in pieces.
- Hook stdin reads have their own deadlines; unfinished input is discarded without sending.

## 0.3.6 — 2026-11-10: hosted pause and capture session windows (unreleased; shipped in 0.3.7)

Plugin and marketplace 0.3.6. Protocol stays 0.3.0. The installer version is not
bumped here. The Codex changes shipped in installer 0.6.8.

- Honour a hosted pause on the Claude Code client before recall and capture.
- Honour a hosted pause when delivering Codex context output.
- Send capture session windows and original message source times.
- On native Windows, capture a new session from its first prompt onward. If
  the host has already written that prompt when the prompt hook starts, that
  prompt is not captured.
- Hosted recall output that has already started writing may finish up to
  3,750 ms after the prompt hook starts; no new recall work starts after
  3,500 ms.

## Unreleased — README single entry point

- Rewrite the root README and its Traditional Chinese edition as a short entry
  point: one install command, a Local and Cloud comparison, usage, data
  handling and current limits. The outward name is "Cairn.ink Memory"; package,
  plugin and server names are unchanged.
- Move hosted connection details to `docs/cloud-mode.md` and source-checkout
  installation to `docs/local-from-source.md`. Documentation only; installer,
  plugin and engine behavior are unchanged.

## Unreleased — Card consolidation respects the Raw opt-in

- Engine Card bundle requests use Memories only, including for library callers.
  The existing `rawSpans: true` consent on `maintainCards` permits receipt
  excerpts in pressure metering. The local MCP server opts in only with
  `rawSemantic: true`, unless `contextSemantic: false` overrides it.

## Unreleased — forgotten-text read

- Add `core.isSuppressed({ namespace, content })` so a host can ask before
  saving. This pure read uses admission's normalized exact-text suppression
  check in the caller's namespace and returns `{ suppressed: boolean }`.

## Unreleased — default recall recency scan

- Use one newest-first keyset scan for body and source recall: a 1,024-row
  floor, fixed 300 ms budget and 20,000-row cap, retaining the best 1,024 by
  query overlap then ID. Remove the candidate-policy constructor option.
- Bound the added scan time per recall call: a two-namespace read set splits
  the budget evenly (rounded down per namespace); each floor always completes.
- Read floor content in one filtered statement with an unscored extra row to
  detect a tail, preserving ordinary statement costs for small namespaces.
  Keep the floor and its placement in one normal-timeout deferred transaction,
  then use try-once tail pages. Epoch changes discard the tail without restarting;
  final tail placement rechecks the floor epochs in one try-once read. Bind the
  scan boundary into signed continuation cursors; busy continuations are stale.
  Budget exhaustion and a busy tail remain ordinary incomplete coverage. See
  [defaults](docs/defaults.md). Earlier prefix/opt-in entries are historical.
## Unreleased — capture instructions and capacity

- Extraction instructions prioritize each distinct user statement, including
  tasks, commitments, purchases and amounts. Assistant messages support memories
  only for requested work or accepted or confirmed agreements; chatter and
  satisfaction closings are excluded by instruction.
- Each extraction has an item ceiling of five to twenty, based on
  supplied user messages. The output-token allowance stays 1,024; an extraction
  that stops at that cap reports the `output_truncated` diagnostic. Existing batch
  planning and source receipts remain in place. Calls with five or fewer user
  messages keep the existing five-item ceiling and request shape.

## Unreleased — nothing sent to an embedding provider while saving is paused

- With an embedding model configured, Memory and Card search no longer sends the
  search text, and index maintenance no longer sends stored Memory or Card text,
  to the provider while saving is paused or disabled for that store. Searches
  fall back to keyword results. Stores without an embedding model do no extra
  work.
- Card maintenance also sends nothing to the consolidation model while saving
  is paused or disabled.
- Known limit: a pause that lands in the instant between the final check and the
  provider call can still let that one in-flight request go out.

## Unreleased — engine-generated topic Cards

- Past 12 Memories in a topic, new Memories join a Card in groups: a tail becomes
  a Card at 5 sources; until then they appear as individual Memories.

- Engine Cards bundle dated verbatim Memories within 850 body tokens and divide
  large topics into event-ordered parts of at most 12 with independent reuse and
  rebuilds. A Card citing a Memory in the read's item window takes that hit's
  position and replaces its cited sources when it fits the pack budget; a hit on
  an out-of-date statement delivers the Card without that statement. The model
  marks out-of-date IDs only; current reads omit their Timeline and all citation
  tags while retaining their coverage. Same-namespace Cards carrying an old
  current line are retired for a later debounced rebuild.

- Five current Memories in a topic part, whatever their conversations, qualify for a
  Card, alongside the existing recurrence and change-chain conditions, with
  the same budget pressure requirement. Trigger results include `topic`;
  status describes the conditions in plain words. The first Card can build on
  the next eligible maintenance pass without a ten-minute wait; rebuilds keep
  their existing debounce.
- Packing an engine Card now replaces only source Memories cited in its body.
  Sources omitted by whole-line fitting remain available as Memory candidates.

- When a consolidation model is configured, the engine builds topic Cards during
  maintenance to bundle a topic's current and out-of-date Memories.
  Cards follow their Memories when a topic is relabeled or refiled, without
  regenerating the body when the sources stay the same.
- A forgotten, suppressed or excluded source hides its Card from reads.
  Maintenance rebuilds the Card from eligible sources when the topic still
  qualifies, or removes its stale body when it no longer does.
- There is no separate generation toggle. Generation is available only when the
  configured model implements `consolidate`; hosts can leave that method
  unconfigured to keep it off. See [Engine Cards](docs/engine-cards.md).
- Dated reads retain every surviving Memory's source dates and sort by the
  surviving sources when a topic Card replaces part of a shared-source group.

## Unreleased — batch Raw preparation

- Document and pin the mixed-reader Raw grant-sampling known limit; final whole-set stored-state checks remain enforced.

- Preserve prepare-only host ports and candidate-based authorizers; optional
  batches retain candidates from every live proof and reject known oversized
  ranges before source inspection.

- Recheck live Raw source predicates and caller grants around each part opener
  and revalidate handles at registration after the initial snapshot releases.

- Default three-layer reads prepare the first 24 Raw candidates together,
  sharing publication and a canonical source snapshot while preserving each
  candidate's existing authorization request. Completed
  candidates retain independent outcomes and cutoff delivery; fresh batch and
  final checks still precede Raw projection and delivery.

## Unreleased — source dates on delivered Memories

- Context reads attach the date of each Memory's source message, taken from its
  receipts, so a client can tell when a fact was said even when no Raw excerpt
  is delivered. Source entries gain an optional `date` or `dates`; the item's
  existing `date` keeps its meaning. Stores without source dates produce the
  same output as before and run no extra statement.

## 0.6.6 — 2026-11-13

- Raw document and query embeddings now require `--raw-semantic` or an explicit `--context-embedder`; setup discloses that an MCP OpenAI key sends memories and search text to OpenAI for semantic search, up to an estimated US$1 per server run. To keep everything on this computer, don't give the server a key; `--no-context-semantic` only turns off embeddings, and with a key, recall and other model features still send memory text to OpenAI.
- Codex CLI 0.167.0 and 0.167.2 are now qualified for automatic capture. Earlier installers report `format_changed` for them and keep saving off; rerun setup to pick up the new qualification.

- Local setup reports conversation saving as OFF and exits with code 2 when requested capture is blocked or fails; pending background format qualification reports when saving will start automatically.

- Local capture setup accepts Claude Code's and Codex's own configuration directories when they aren't writable by other users (for example mode 0755).
- Local capture accepts the additional hook fields that current Claude Code versions send; earlier builds ignored those turns.

- `setup --local` installs automatic plaintext conversation Raw capture by default
  for selected Claude Code and Codex clients, without a key or model calls, in the
  same database and namespace as local MCP. Shared Raw cap: 200,000,000 bytes.
- One notice per client; `setup --local --no-capture` and
  `config --local-capture off|on` control capture and keep data. Status reports
  each client's on/off/blocked state and reason. Uninstall disables capture and
  removes hooks, retaining Raw, identity and the pinned runtime for reinstall.
- Forget/correct hides conversations with messages within ±30 minutes of the
  memory save time. This can hide unrelated conversations and miss other
  conversations about the same subject; use `raw delete` to remove one.
- Codex requires approving the entries in `/hooks`. A failed or pending format probe still installs hooks,
  with capture waiting for qualification. After a Codex update, hooks let the engine
  qualify the new binary in the background; if still unqualified or failed, rerun
  setup. Status never runs qualification.
- New Claude Code sessions are captured from their first turn. A fork or resume
  of a hidden conversation stays hidden. Codex forks aren't saved locally.
- After a Codex update, capture resumes once background qualification passes.
- Re-enabling keeps identity/data/fences and skips off-period text. Claude Code
  skips the first turn of an already-running conversation after re-enabling;
  subsequent turns resume.
- `raw list [--client claude|codex]` lists metadata without text. Use
  `raw delete <conversation-id>` to preview counts, client and time range;
  add `--yes` to delete. One explicit id only, no wildcards; unknown ids fail
  without changes. Both commands use the installed local MCP store and namespace
  and refuse cloud mode or an absent local installation.
- `raw delete <conversation-id> --yes` finishes in one command and shows progress
  counts. The command retries automatically for up to about 10 minutes. If it stops before completion, run the same command again to continue.
  While a large conversation is being deleted, saving in other
  sessions pauses and catches up afterwards: about 11–15 seconds for a
  10,000-message conversation in the concurrent-saving workload described in
  the [local Raw guide](docs/raw-local-journal.md).
- Several sessions saving at once no longer stop one of them from saving.
- **Search catches up after saving.** Each turn is saved to the local store as soon as it ends. Raw search covers a newly saved conversation only after the local index reaches it. Raw search builds its index in the background while Cairn is running, at roughly one saved message per second: allow about 15 minutes for 1,000 saved messages and roughly 2 hours for 10,000. After each new saved message it re-checks the whole index (about 6 minutes per 1,000 saved messages). Until a build or re-check finishes, Raw search still returns results but reports partial coverage. While you keep working, each new save restarts the indexing pass, so a conversation saved during a busy session may not be searchable until you pause. Until the index has caught up, newly saved conversations may be missing from results. The coverage report marks such results as partial, but assistants using the memory tool see only the results, so an empty answer then doesn't mean nothing was saved. Memories, and conversations the index already covers, are not affected and stay searchable as before.
  Known limits in this release:
  - While new turns keep arriving, the local MCP server keeps indexing: about one small index write per second and roughly 3% of one CPU core.
  - Histories of about 50,000 messages or more may never finish indexing; search keeps reporting partial coverage for them.
  - Searches served by a reader that doesn't run index maintenance itself, such as keyword-only searches when an embedding model is configured, can keep reporting partial coverage even after indexing has finished. Their results are still returned.
  - With an embedding model configured, semantic search can still send the search text, and background index maintenance can send stored memory text, to that provider while saving is paused or disabled for that store. Installer 0.6.8 added an embedding guard for namespace pause and project capture disable. Turning off automatic saving with `config --local-capture off` still leaves embedding requests enabled.
  - With an OpenAI key configured for the MCP server, recall, classify, relate and review requests can still send the query and stored memory text to OpenAI while saving is paused or disabled. Still open as of 0.6.10. Installs without a key, and automatic capture, are not affected.
  - Local setup doesn't support a custom `CLAUDE_CONFIG_DIR` yet: setup stops with "The Claude Code local entry could not be verified." Still open as of installer 0.6.10.
  - If `~/.claude` or `~/.codex` (or `CLAUDE_CONFIG_DIR` / `CODEX_HOME`) is a symbolic link, local setup stops without connecting that tool. Still a setup limit as of installer 0.6.10.
  - macOS with Node from Homebrew: setup records Node's versioned path, so rerun setup after `brew upgrade` updates Node. Still open as of installer 0.6.10.
  - Claude Code runs started by scripts or the Agent SDK (for example `claude -p`) are saved like interactive sessions.
  - Deleting a conversation or forgetting a memory removes that text from Cairn's database at once, and it is never shown again; conversations a forget only hides stay saved until you delete them. Local search index files can keep word lists (and, with semantic search, vectors) from deleted items until background cleanup reaches them. Cleanup runs only while Cairn is running, may not reach them while new conversations keep being saved, and never covers index files for a search setup you no longer use. As with most databases, deleted text can also remain in unused file space until it is overwritten.
  - Automatic saving runs on Linux and WSL. On macOS, setup connects Claude Code and Codex and the memory tools work, but automatic saving doesn't start yet: setup reports conversation saving OFF (runtime_unavailable) and exits with code 2.
  - When capture resumes after being turned off, Cairn reads up to the last 4 KiB of the conversation file, and for Codex up to the first 4 KiB to find its session header; some of those bytes may have been written while capture was off. They are used only to identify the session and check the file wasn't replaced, never saved or sent.
  - Raw search began indexing newly saved conversations first in installer 0.6.8.
- Default reads keep the Raw excerpts they already validated when a read reaches
  its time limit, marked partial, instead of dropping them.
- Deletion removes the conversation's Raw messages and index rows and its Episodes, and invalidates dependent Cards under the existing lineage rule. Confirmed authored Card bodies may remain stored. Re-sent copies (fork, resume or cursor reset) are not archived again. Extracted Memories are kept; use each Memory's own forget operation to remove it.
- Going back to 0.6.5: an attested base-33 store with card lineage revision 1
  (physical 53, lineage 1) that 0.6.6 opened with Raw on is refused with
  `unsupported_database`; reinstall 0.6.6 to recover access. Attested lineage-0
  and ordinary local stores open in 0.6.5: captured Raw stays searchable, with
  eligible excerpts readable through contextRead. Hidden conversations stay
  hidden in both current and history Raw search through existing
  `raw_session_fences` rows. The new local tables remain intact. 0.6.5 itself
  does not capture automatically, so its engine does not use the new hide windows
  or fork fences for capture. Its setup leaves 0.6.6 hooks registered with their
  retained engine; turn capture off with 0.6.6 before downgrading to stop them.
- Engine bundle source sync: `b2d29993`. Executable engine sources match this
  cut; the archive includes the installer’s updated `docs/defaults.md` and is
  not byte-identical to the cut archive.

## Unreleased — retain prepared Raw evidence

- Default three-layer reads keep the validated Raw prefix when preparation
  reaches its cutoff, with `partial` coverage. Incomplete search results and
  individual candidate failures preserve other valid candidates. Late prepares
  are ignored, and partial sets retain the existing batch authorization checks
  before projection and final delivery.
- Known limit: on the product reader, Raw invalidated between initial and final
  validation yields the existing refusal (`reader_failed`) rather than a Memory-only
  response; the local/facade reader rebuilds Memory-only.

## Unreleased — local Raw-only capture and conversation hiding

- Several sessions saving at once no longer stop one of them from saving. Core `captureRaw` now retries conflicts caused only by a namespace epoch change, including changes from Memory writes. Retries share the original capture deadline. If contention persists after four total attempts or leaves too little time for another attempt, capture returns retryable `storage_busy` instead of permanently stopping saving. Other deadline expiries remain timeouts. Other conflicts still return `revision_conflict`.

- Local Codex capture re-qualifies an updated binary in the background, refuses capture while waiting, and reports qualification status with rerun-setup guidance. A failed first qualification no longer prevents installing local hooks.
- Local Raw captures new Claude sessions from their first turn even when the transcript appears after session start. Forks and resumes of hidden conversations stay hidden, including Claude copies with changed timestamps; Codex forked sessions are not saved locally.

- Local capture can be turned back on with `activate` or an identical `setup`
  request after disable/uninstall. Restore hooks and ready host authority while
  preserving store, target, keys, data and all forget/correct fences.
- Existing sessions rearm lazily at the next qualified hook's complete EOF with
  durable retry receipts. Off-period text is skipped; Claude Code also skips the
  first resumed turn. Codex supports the prompt hook as the first boundary.
  Explicit rearm remains only for standalone external-authority recovery.
- Local foreground setup accepts plaintext Raw capture without interpretation
  consent. Raw-only capture needs no key or provider and advances the worker;
  the owner Raw cap applies, while the daily model-cost cap does not.
- Local forget/correct atomically record permanent content-free windows of
  ±30 minutes around old receipt creation times and fence whole overlapping or
  receipt-named sessions. Later matching arrivals are fenced before storage.
  Unknown event times are handled conservatively; both Raw search intents hide
  fenced sessions. Hosted selections retain their existing behavior and schema.

## 0.6.5 — 2026-11-09

- 0.6.4 was prepared but not published; its changes ship in 0.6.5.
- Hosted Codex SessionStart shows a short notice when format qualification
  stays paused or the saved sign-in is missing or unreadable, at most once per
  local calendar day. Intentional pauses and the daily cap stay quiet.
- Codex status shows the last locally recorded, service-acknowledged capture
  in local time, or says none is recorded yet. Exec status aligns with its siblings.
- Hosted Codex prompt recall gets the 0.3.4 deadline: up to 2,500 ms from the
  first recall fetch, inside a 3,000 ms prompt-hook process-clock cap.
- Ships the current engine synced from `main` at `35a29c14`. Local users get
  dated three-layer contextRead over saved memories by default:
  `find_memory_candidates`, `fetch_memory_candidate_evidence`, and
  `read_memory_context`.
- Existing local stores upgrade on first open to the Raw-capable schema;
  a store created by 0.6.3 moves from `user_version` 18 to 29.
- Raw search is ready but stays empty in an ordinary `setup --local` install.
  Setup registers only `--db/--owner[/--project]`, which exposes no capture
  tool; `remember_memory` saves Memory only. Raw fills only from messages
  submitted explicitly through `capture_memory` on a server registered with
  `--capture-qualification` and `--client codex` or `--client claude-code`, or
  from the engine's separate local preview (`cairn-memory local setup`),
  configured by hand; see [the local preview guide](docs/raw-local-journal.md).
  Submitted messages can be kept as Raw even when no extraction model is
  configured or extraction fails, subject to the Raw capture controls and the
  owner cap; a model is needed to extract them into Memory. Local mode still
  has no automatic capture.
- Local Memory, Raw and search indexes are plaintext on this computer. Raw has
  a default 200,000,000-byte owner cap. The server switches `--no-raw`,
  `--no-raw-search`, and `--no-context-read` disable the respective defaults;
  see [defaults and off switches](docs/defaults.md).
- You can go back to 0.6.3; it keeps working with the upgraded store, but conversations captured while on 0.6.3 are not kept as Raw.
- Installer 0.6.5 shipped on November 9, 2026. Rerun setup to install its
  engine, Codex notice/status updates and prompt recall deadline. Existing
  installed runtimes stay in use until setup is rerun.

## 0.3.5 — 2026-11-09: hosted recall pre-fetch durability

Plugin and marketplace 0.3.5. Protocol stays 0.3.0. The installer version is not
bumped here. The Codex prompt changes shipped in installer 0.6.6.

- Remove redundant durable publications before hosted recall while preserving pause barriers and diagnostic freshness.

## 0.3.4 — 2026-11-09: hosted recall deadline

Plugin and marketplace 0.3.4. Protocol stays 0.3.0. The installer version is not
bumped here. The Codex prompt recall deadline shipped in installer 0.6.5.

- Allow 2,500 ms from the first recall fetch on both hosts. Codex prompt hooks
  have a 3,000 ms process-clock cap; Claude Code plugin prompt hooks keep their
  3,500 ms process-clock cap. Both use a 4 s host timeout, preserving at least
  500 ms of margin and silent cancellation. Startup, imports and local waits
  count against each cap.
  Earlier release entries retain their historical deadline values.

## Unreleased — optional local Raw index

- Add a separately selected local Raw search and maintenance service. It uses
  canonical source authority, a per-owner plaintext SQLite sidecar, bounded
  lexical/semantic retrieval and explicit progress/disposal. Hosted backends
  refuse; existing reads, capture and privacy mutations do not select it.
- No new context output or automatic Cards are added. See
  [the interface](docs/plans/raw-search-interface.md) and [host seam](docs/plans/raw-search-seam.md).

## Unreleased — maintenance admission and integrity

- Check opening deadlines before lifecycle locking, canonical read transaction setup, and native dispatch after WAL wait configuration.

- Optional admission capacity covers cold opens while work retains its normal quantum. Each domain prices exhaustion by its own next turn.
- WAL-mode hosts pay main's integrity check once on the first open after upgrade; DELETE-mode caches rebuild once. Steady maintenance adds no BEGIN or COMMIT.
- A reader opened after a mismatch is detected never serves the untrusted file; a reader opened before an out-of-band seal removal keeps serving until its next reopen (content safety by delivery revalidation). Rejection on open does not invalidate readers that already have the file open.

## Unreleased — semantic provider key channel

- Admit only `CAIRN_CONTEXT_SEMANTIC_OPENAI_API_KEY`, when non-empty, to the
  semantic service Worker at each start. There is no generic-key fallback;
  ordinary product Workers retain an empty environment. The key stays outside
  engine-owned outputs and is readable by the trusted Worker-local host and its
  dependencies.

## Unreleased — Cairn Memory discovery metadata

- Add focused npm search keywords and point the package homepage to Cairn.ink.
- Clarify the relationship between Cairn Memory and Cairn.ink in the package and
  repository README entry points. These metadata and documentation changes are
  not in the published installer; installer version and behavior are unchanged.

## 0.6.3 — 2026-11-03: Codex 0.164.0–0.166.0 format requalification

- Requalify Codex 0.163.0–0.166.0 using offline native schemas and rollouts.
  Installations that lost their sign-in around 2026-10-22 stopped capturing
  then. Codex 0.164.0 and later have been paused since those hosts were
  installed, about 2026-10-24 on the observed machine.
- After successful current-policy qualification, later eligible hooks resume
  automatic capture and recall. The observing pending hook stays closed.
  Existing EOF boundaries, pending batches and permanent `unsupported_format`
  latches keep their existing behaviour; qualification does not clear them.
- The engine is unchanged from 0.6.2 except the Codex format qualification
  modules. The embedded engine is rebuilt with only those three module changes;
  no storage, retrieval or safety engine changes are included.
- Native evidence covers final/two-turn/interrupt/partial-final/resume/tool
  lifecycles, trusted hook execution, context inventory and developer-role
  recall placement on all four hosts. Local compaction was also produced.
  Dynamic-tool replacement and security-risk rows were not produced; the
  documented parser exclusions and fail-closed handling remain.
- `npx @cairn-ink/memory` now runs 0.6.3. Existing cloud-mode Codex users must
  rerun `npx @cairn-ink/memory setup` to install the updated runtime; Codex
  hooks keep using the previously installed runtime until then.
- The npm package was built from `5c39dc26`. It ships the engine bundle built
  from `be2bc543` with only the three Codex format qualification modules
  changed, so other engine changes merged after `be2bc543` are not in 0.6.3.

## 0.6.2 — 2026-10-28: hosted Codex inspection TMPDIR fallback

- Fix the 0.6.1 known limitation: cloud-mode Codex setup and `status` no longer
  stop with `codex_tmpdir` when `TMPDIR` is inside `HOME` and a usable `/tmp`
  exists.
- System-managed Codex configuration still refuses with `codex_managed`.
  With both a contaminated `TMPDIR` and a managed configuration, the reported
  cause is now `codex_managed` after selecting the usable fallback.
- The embedded engine and hosted runtime are unchanged from 0.6.1.
- Existing 0.6.1 installations need no setup rerun for this fix.
  `npx @cairn-ink/memory` now runs 0.6.2; rerun
  `npx @cairn-ink/memory setup` if the earlier setup was blocked.
- The npm package was built from `34182d51`. It ships the 0.6.1 engine bundle
  (built from `be2bc543`), so engine changes merged after that commit are not
  in 0.6.2.

## 0.6.1 — 2026-10-28: installer fixes and engine update

- Fix local Codex inspection when `TMPDIR` is inside `HOME` by falling back to
  `/tmp` when the first location is unsafe.
- Update embedded engine dependencies; see the
  [MCP SDK 2.3.1 and Zod 4.6.7 security update](#unreleased--mcp-sdk-231-and-zod-467-security-update).
  Existing local-mode users get the updated engine by rerunning
  `npx @cairn-ink/memory setup`; saved memories are kept.
- Fix a same-process SQLite lock hazard in the store-fence and context-read
  paths by removing raw database file descriptors. Default local mode was not
  affected.
- Update the hosted Codex runtime with cancellation and protocol R16 unused-permit
  restoration fixes. Existing cloud-mode Codex users must rerun
  `npx @cairn-ink/memory setup` to install the updated runtime.
- Known limitation: system-managed Codex configuration (`/etc/codex/config.toml`
  or `/etc/codex/managed_config.toml`) is still refused as `codex_managed`.
- Known limitation: when `TMPDIR` is inside `HOME` and `~/.codex/config.toml`
  exists, cloud-mode Codex setup stops with `codex_tmpdir` ("TMPDIR has ancestor
  project settings") and changes nothing, and `status` exits 1 with the same
  message, also for local-mode users. Local-mode setup and the memory tools are
  not affected. Use `TMPDIR=/tmp`, for example
  `TMPDIR=/tmp npx @cairn-ink/memory status`.
- The npm package was built from `be2bc543`. Engine changes merged after that
  commit (context-read P2c, P2d and sidecar format 2) are not in 0.6.1.

## 0.3.3 — 2026-10-27: Claude plugin recall hook deadline

Plugin and marketplace 0.3.3. Protocol stays 0.3.0; installer versions are
unchanged.

- Give recall one 2.5-second cooperative application budget across input, local
  waits and HTTP, within the unchanged 3-second host timeout. Preserve the
  narrower HTTP/fallback deadline and pause/identity checks. Omit optional
  recall-success telemetry so it cannot delay hook exit after valid context.
  Capture, SessionStart and status behavior are unchanged.

## Unreleased — MCP SDK 2.3.1 and Zod 4.6.7 security update

- Update `@modelcontextprotocol/server` and `@modelcontextprotocol/core` (and the
  dev-only `@modelcontextprotocol/client`) from 2.0.0 to 2.3.1, and `zod` from
  4.5.4 to 4.6.7. This clears GHSA-jm63-cq47-j5jp, GHSA-46jr-4wx8-v453,
  GHSA-rvq5-wwqv-78pq, GHSA-6prh-2h8m-c8cw, GHSA-6qxp-vccf-f47h and
  GHSA-mrhx-c7xc-m3w5. The engine still starts stdio only and configures no HTTP
  transport, bearer verifier or OAuth client.
- The production closure is still server, core, zod and tiktoken. The installer's
  embedded engine bundle is regenerated, so it gets a new engine id.
- The MCP SDK packages now declare Apache-2.0 (2.0.0 declared MIT); upstream is
  moving from MIT to Apache-2.0. Third-party notices are updated.
- SDK 2.3.1 closes the stdio transport when stdin ends, and Zod rejects an
  oversized bounded array on its size before validating elements.

## 0.6.0 — 2026-10-25: installer local mode

- Add local SQLite memory with a one-time storage question on fresh installs and
  explicit `--local` / `--cloud` choices. Existing cloud users keep their flow.
- Register the `cairn-local` stdio MCP server for Claude Code and Codex, with shared
  local storage, status and local uninstall that keeps memory data.
- Local mode uses explicit MCP tools; automatic capture and recall are not
  included yet. Semantic recall needs a model key and sends selected text to
  the provider.

## Unreleased — bounded topic member pages (E1-M)

- Add `openMemoryReader(...).readTopicMembers(...)` for complete, bounded member lists of an L1/L2 MOC or the unfiled region. The reader is read-only and asynchronous, takes no writer slot, and returns refs only, with no bodies.
- Results are ordered by `id_asc`, de-duplicated across L1, and carry an opaque cursor bound to a snapshot. The opt-in `topic-snapshot-v1` overview snapshot adds an `originToken`, so overview counts and member lists come from the same snapshot. `cursor_stale` and `storage_busy` are typed outcomes, and `storage_busy` never means empty.
- Reads schema 18 and current stores without migrating them, under both DELETE and WAL. Legacy `readTopicOverview` output is unchanged; a differential test against `b2513501` covers every error class. Contract: `docs/plans/topic-overview-member-pages.md`.

## Unreleased — optional local bge-m3 embedder (contract §20)

- **New opt-in local embedder.** It uses the bge-m3 model (`--context-embedder local --context-embed-model bge-m3`) and is an alternative to the OpenAI default, which is unchanged.
- **Model pack.** The model ships as a pack that Cairn owns, installed explicitly with `cairn-memory model install|verify bge-m3 --dir ABS`. The pack is pinned to one revision, every artifact is sha256-verified, and retrieval never downloads anything.
- **Isolation.** Inference runs in a supervised child process, and the base package gains no inference dependencies. Inputs over 8,192 tokens are refused rather than truncated.
- **Vectors.** Local and hosted vectors are never mixed.
- **Platforms.** Qualified on Linux x64 (including WSL2) and macOS arm64; other platforms are unverified. The production model catalog stays empty and fails closed until reviewed release data is published.

## Unreleased — local role profiles (U5c-1)

- Add explicit current-method dependency review for private Cards, canonical v33 guards, and read-time invalidation across evidence, retrieval, organization and role guidance.

- Add opt-in direct agent role publication with dual CAS and v32 guards, matching
  method/context scopes, and one budgeted MCP role/task read with caller-held
  receipts, historical labels and exact-version file continuation. See the
  [role guide](docs/role-profiles-local.md) for configuration and limitations.

## Unreleased — optional context sources (U5c-2)

- Add independently opt-in one-hop typed relations and MOC title ranking, fixed
  caps and source fences; MCP permits per-call narrowing and keeps source
  diagnostics in host metadata. Source-disabled wire behavior stays unchanged.

## Unreleased — context representation v2 (U5b-2)

- Replace the experimental preview.2 assembly shape with `representation-v2`:
  compact refs with verified fence prefixes, string bodies, lossless default
  omission and `sameAsBody` receipts; full refs and unit counts stay in diagnostics.
- Keep the snapshot only in namespaced host `_meta`, beside diagnostics, and
  add the non-default first-source policy. Parent-only MOC moves preserve compact
  refetch evidence but stale the snapshot path. See the
  [context guide](docs/context-read-local.md) and [limitations](docs/limitations.md).

## Unreleased — budgeted context assembly (U5b)

- Add opt-in `read_memory_context` with whole canonical evidence units, strict
  budgets and versioned rank-first/coverage-first policies. Context-enabled
  startup supplies a keyless local `o200k_base` counter independently of models.
- Emit the exact core-metered text as the single MCP text block; diagnostics
  use namespaced `_meta` under an explicit client contract. The guarantee covers
  that text alone, with separate core/transport byte bounds. See the
  [context guide](docs/context-read-local.md) and [limitations](docs/limitations.md).

## Unreleased — asset schema review fixes

- Harden unreleased v31 against replacement-insert/update tombstone resurrection and
  stale payload/binding restoration, without changing the v30 installer.
- Reject unexpected triggers on method/asset tables and case-varied premature
  asset artifacts through every opener. Match snapshot prototype rules to
  canonical binary identity encoding before authority callbacks.
- Keep C04/K13 contention gates on the paced scenario, with reader overlap
  counted against actual writer calls. Report unpaced rollback-journal reader
  starvation as bounded stress data, retrying the same page through busy waits
  and verifying eventual byte-exact completion.

## Unreleased — local asset host (U4b)

- Add terminal-approved asset import, supplied derivatives and CAS deletion,
  using confined descriptors, frozen payloads and the noncreating v31 store fence.
- Add pure-Node create-only export with protected source names, readback
  verification, link publication and explicit uncertain-durability receipts.
- Add `methods import --attachments local-v1`, including exclusive binary
  attachment review and SVG text, and five opt-in metadata/derivative MCP reads.
  Default tools remain unchanged; MCP exposes neither bytes nor asset mutations.
- Ship the complete host closure and real-process, PTY, publication fault and
  installed-artifact acceptance. See [the asset guide](docs/assets-local.md).

## Unreleased — context retrieval host (U5a part 3)

- Renormalize OpenAI provider vectors in the adapter before strict float32 validation.
- Add explicit context MCP startup options and two read tools, fixed host read
  sets, strict reference-preserving grammars and separate core/transport bounds.
- Add bounded `context refresh`, syntax-only context configuration checks and
  the budgeted OpenAI embedding port. Hosted configuration selects frozen
  `rrf-k10`; default construction and legacy tools remain unchanged.
- Use fake HTTP and actual installed-process acceptance; paid smoke remains a
  separate unrun opt-in. Accounting rates are frozen inputs, not live billing
  attestation. See [the context guide](docs/context-read-local.md).

## Unreleased — opt-in core candidate retrieval (U5a parts 1–2)

- Add the explicit `contextRead` core opt-in, read-only `openContextReader`,
  candidate lookup, bounded index refresh and canonical evidence refetch. Existing
  flag-off behaviour is unchanged; MCP, CLI and hosted adapter wiring are deferred.
- Keep lexical postings, statistics and optional vectors in a sensitive local
  sidecar. Canonical changes invalidate retrieval logically; deleting or
  invalidating entries does not provide secure physical erasure.
- Freeze T1 tokenization and BM25/RRF presets, including the intentional embedded
  single-Han miss: `中` does not match `中文`. Measurements use synthetic data and
  are observational, not semantic-quality or production-latency guarantees.

## Unreleased — derivatives and method attachments (U4a-2)

- Add immutable, explicitly supplied asset derivatives with exact source
  provenance, formatting-preserving redaction, bounded unverified intervals,
  paged text, replay and trigger-driven purge accounting.
- Add explicit `mixed-v1` method manifests and exclusively owned binary
  attachments. Imports and byte delivery require separate method and asset
  grants; metadata and purge remain available to method-only processes.
  Current attachment reads respect adoption pins and never switch versions.
- Preserve text-only action/manifest bindings and the frozen v31 schema.
  Extend `measure:assets` with asserted 64-MiB mixed-import lock/RSS gates.

## Unreleased — standalone assets (U4a-1)

- Add the opt-in assets-local-v1 embedded facade with immutable binary versions,
  signature matching, authenticated 32-KiB chunk reads, CAS/replay, namespace
  usage, content-free effects and trigger-driven purge accounting.
- Install the complete canonical v31 layout only when assets are selected,
  including reserved derivative and mixed-manifest tables. Validate it at every
  opener; retain shallow-safe actual v30 install/store fixtures.
- Gate 32-MiB import lock duration, preparation-inclusive RSS growth and sustained
  independent byte-reader/binding-writer contention in `measure:assets`.

## Unreleased — method host review fixes

- Treat line terminators as ordinary path characters in exclusion globs, and
  preserve explicit bind-mount preflight infrastructure failures as failures.
- Bound exclusion glob matching with a two-row dynamic program and preserve
  Unicode, separator, class and directory-pruning semantics.
- Separate bind-mount prerequisite skips from mandatory importer-child success;
  strengthen installed terminal-control approval and injection tests.
- Pace the C04 writer from a reader baseline, require 200 overlapping pages,
  and report overlap reader latency separately, including commit queueing.

## Unreleased — method read concurrency (U2c)

- Run method and binding reads in deferred, query-only snapshots; restore the
  connection state on refusal and discard connections whose cleanup fails.
- Verify manifest metadata plus the requested file on file pages and metadata
  during resolution. Version metadata, manifest lists and comparison retain
  whole-version verification. Out-of-band text corruption affects that file's
  reads while other files remain readable.
- Gate the opt-in two-process maximum-reader/binding-writer measurement on
  100 commits, zero busy outcomes and writer p95 ≤250 ms, with finite deadlines.

## Unreleased — installed method packages (U3)

- Keep the CLI static graph SQLite-free while preserving installed eager-module
  observations. Fence terminal review to one rollback-journal store identity;
  use a noncreating ordinary opener and check identities before migration.
  Bound the observational measurement by a shared deadline and retry limit.

- Keep installed eager import closure consistent without method flags. Never
  create a store from a method command; review and approve an older store's
  one-way v30 upgrade before opening the core. Count and retry reader/writer
  busy outcomes in the opt-in contention measurement.

- Add Linux/WSL descriptor-confined directory importing and separate real-TTY
  import/adopt/disable approval of frozen payloads. Check mount IDs before data
  access, reject links/special files, and bound traversal, reads and review.
- Add nine read-only MCP method tools behind `--method-packages local-v1`;
  personal reads from a project require `--method-read-personal`. Enforce core
  and separately encoded transport byte bounds, preserving opaque refs and pins.
- Raise file/version limits and derived snapshot budgets together to 256 files,
  400,000 units/file and 4,000,000 units/version. Add read-authorized availability-
  only `checkMethodReasonRefs`; keep v30 and the 50 MB owner cap unchanged.
- Add actual installed, process-race and real-PTY H01–H07 coverage and an opt-in
  synthetic maximum-read/writer-contention measurement. No package execution,
  model authority, automatic approval or binary assets are introduced.

## Unreleased — local method bindings and pins (U2b)

- Add explicit adoption/disable CAS, four-level resolution with disabled and
  unavailable barriers, authenticated current/history pins and binding-event reads.
- Reauthorize every read-set namespace, retain exact cross-scope package identity,
  and advance binding generations only on transitions. The frozen v30 layout is
  unchanged; deletion uses canonical lifecycle fences without binding fanout.
- Extend the synthetic method example with adopt → resolve → pin → disable.
  U3 adds the separately opted-in installed host workflow above.

## Unreleased — opt-in local method packages (U2a)

- Keep historical migration and compatibility tests shallow-safe with immutable
  synthetic fixtures and an opt-in full-history regeneration/verification target.
- Refuse same-named weakened v30 schema definitions, including CHECK constraints
  and namespace trigger bodies; cover competing-process quota and lifecycle races.

- Add text-only immutable method imports, context-free history, exact-edge
  comparison, atomic owner quota, purging deletion and content-free durable replay
  and effects in the existing SQLite core.
- Allocate the complete schema v30, including initially empty binding, binding-
  generation and content-free binding-event storage, through a transactional
  schema-only prerequisite migrator; unselected construction stays unchanged. Existing upgraded stores reopen through
  ordinary, read-only, managed and local setup/preflight paths.
- Require method-specific host authority. At the U2a checkpoint, bindings, contexts,
  snapshots and current intent were deferred; U2b adds them on the frozen
  v30 layout; deletion advances lifecycle revisions and emits only its deletion
  effect, without enumerating bindings or advancing binding generations. See
  [the local guide](docs/method-packages-local.md).

## Unreleased — explicit local foreground setup preview

- Add default-off `local init/setup/status/activate/disable` and bounded quiet
  native hook routing over the existing host/worker/core, not another engine.
- Bind separate consents, exact existing store/client/namespace, approved sources,
  private runtime HOME and shared cross-client target/usage limits. Init is
  brand-new-only; setup never migrates existing files. Daily limits count model
  port calls, not USD; owner Raw cap becomes durable on first real capture.
- Publish foreground 160-second hooks last and revoke SQL first on disable;
  preserve identity and lazily rearm established sessions after re-enabling.
  Hosted defaults, trust, credentials and provider algorithms remain unchanged.
- Separate exact generated-command keyless checks from installed synthetic
  provider/ancestry instrumentation; native, semantic and product gates remain.

## Unreleased — bounded asynchronous Memory topic metadata

- Add owner-bound `openMemoryReader().readTopicOverview()` over the same local
  store: exact deduplicated Memory MOC counts, guarded titles, bounded optional
  member refs and opaque continuation through a fixed read-only Worker.
- Bound physical work, response bytes and ephemeral state; report incomplete
  counts explicitly and reject stale snapshots. Existing supported files open
  without migration or reserving a writer. Model-facing `map` remains unchanged.
- Expose the unavailable placement-added timestamp explicitly rather than
  inferring it from edits. Product integration, member-list/location extensions
  and episode headers remain separate. See the [reader guide](docs/topic-overview.md).
- Integrate that reader with exact schema 29 compatibility while preserving
  physical legacy 18/20/21/22/23 support and refusing 24–28. Add synthetic
  capture/receipt/deletion and installed Worker coverage. Read-only WAL readers
  may maintain SQLite SHM read marks; this is not an engine data write or a
  semantic, native-client or product-enablement claim.

## Unreleased — explicit local authority rearm

- Add trusted rearm status/CAS actions for one established session after controls
  were independently re-enabled. Preserve identity/ordinal and non-authority
  configuration; skip only one frozen complete EOF without retrying old work.
- Add bounded intent/terminal receipts, one retained predecessor and direct-worker
  permission/receipt checks. Terminal replay never rewinds later cursor progress;
  missing or older global history refuses when the selected session proves it.
- Include synthetic source/crash and actual offline archive checks. Revision 0 is
  absence observation, not historical proof. No controls are enabled, native
  client activated, semantic score measured or full V1/release claimed.

## Unreleased — optional matching qualified evidence

- Add the trusted `append-matching-evidence-v1` capture policy for exact canonical
  content, seven matching labels and eligible original/incoming sources. Append
  receipts without replacing the original qualification; default/manual/ordered/
  episode behavior remains strict.
- Allow the same optional top-level B3 configuration field through the existing
  local host. Preserve source/deletion/suppression/replay fences and exact
  configuration/preparation bindings; no implicit requalification or rearm.
- Add offline synthetic source and installed checks. No truth/reaffirmation,
  semantic-score, real-client activation, full V1 or release claim is made.

## Unreleased — retained Raw inspection and authored Cards

- Add an exclusive keyless retained-profile MCP path for an existing private
  schema 29/store, with indexed discovery, paged Raw reads and source resolution.
- Allow explicitly authored Card drafts from resolved Raw without a Memory.
  Keep ordinary receipt drafts and default rosters unchanged; confirmation still
  requires the separate controlling-TTY exact revision review.
- Include the shared runtime and synthetic installed lifecycle checks. No
  automatic Cards, capture/consent/quota change, client activation, semantic
  quality result, registry publication or release is added.

## Unreleased — explicit local capture host

- Add owner-operated foreground status, preparation, initialization and bounded
  capture through the existing private worker/transport/core. Check durable
  capture permission before source access; preserve lazy provider credentials
  and exact-event keyless replay.
- Bind private configuration and installation identity with an external durable
  preparation marker. Interrupted/lost identity refuses without repair. Keep
  pending progress through cancellation and await actual child teardown.
- Include synthetic installed archive and permission checks. This host slice did
  not include rearm or retained-source MCP/Card review; later explicit slices
  above retain their separate authority boundaries. Automatic hooks and completed
  local V1 remain separate.

## Unreleased — durable opt-in local Raw worker

- Add explicit initialization and bounded local-v2 worker progress through the
  existing producer, supervised transport and qualified one-shot engine. Private
  keyed claims/cursors preserve exact part identity, issued ordinals and bounded
  recovery across fresh processes without storing transcript text or raw IDs.
- Recheck selected and excluded source commitments before advancement; retain
  incomplete/refused work rather than silently skipping or resetting identity.
  Contended shared/generated-lock acquisition now uses monotonic time without
  changing owner liveness/reaping or capture/recall/pause algorithms.
- Include the required private-archive closure and synthetic installed checks.
  No automatic hooks, setup/rearm, hosted/v1 rewrite, Card promotion, completed
  local V1 or production enablement is included.

## Unreleased — supervised opt-in local process transport

- Add an explicit host API for fixed-runtime, authority-bound capture-v2
  subprocesses, with a shared configuration-text digest and closed child
  environment. The standalone two-argument one-shot CLI remains compatible.
- Supervise probe, stdin, bounded output, cancellation and actual child close
  under one deadline. Processing, quota, incomplete interpretation and uncertain
  delivery never become completed admission. No automatic entrypoint, cursor,
  hook, setup, hosted/v1 change or production enablement is included.

## Unreleased — opt-in local one-shot capture

- Include a private POSIX one-shot CLI accepting one selected/redacted v2 request
  for a fixed managed local target. It reuses the existing qualified Memory/Raw
  engine and OpenAI baseline, with lazy explicit environment-key lookup and
  durable shared per-port count/concurrency accounting.
- Check consent at dispatch and every HTTP request, await actual provider
  settlement before releasing a slot, and report saved Raw with incomplete
  interpretation as non-2xx. Deadline termination never fabricates completion.
- Add optional trusted `configureCap:false` to preserve existing owner caps
  during capture construction; omitted/default administrative behavior remains.
  This is synthetic offline integration, not hooks, setup, cursor recovery,
  completed local V1, production enablement or a release.

## Unreleased — durable trusted local capture authority

- Add exact-store/namespace/client local consent controls and an optional frozen
  startup authority snapshot to explicit public Raw construction. CAS revisions
  and consent generations fence registration, replay, Memory admission and
  episode publication across revocation and disable/re-enable races.
- Recheck the same frozen managed authority before every source-sealing
  callback, so revocation during one part prevents later parts from dispatching.
- Keep automatic interpretation consent, Raw notice acknowledgement and the
  Raw saving switch separate. Notice revocation closes pending reservations
  without discarding transport suffixes or cancelling admitted interpretation.
- Explicit public Raw construction selects additive schema 29; ordinary
  constructors preserve existing layouts and gain no controls or Card authority.
  This is synthetic local programmatic infrastructure, not installed capture
  setup, hooks, transport, production enablement or a release.

## Unreleased — local Raw skipped-tail capture barrier

- Let namespace pause/project stop close incomplete Raw tails previously skipped
  for quota, notice or Raw-off, so a fresh higher ordinal can proceed after
  resume. Historical part/event receipts stay unchanged; late suffixes remain
  gaps and old-generation replay still refuses. Raw-only off/on adds no barrier.

## Unreleased — explicit local Raw constructor

- Initially add opt-in `openMemoryCore({rawConversations})` (superseded by [current local defaults](docs/defaults.md)) using the existing shared
  Raw/Memory/Card engine, with strict pre-open configuration, retained-read off
  mode, lineage and revision-bound deletion. Raw source/Card operations still
  require existing private-Card authority; no automatic Card creation.
- Include the public composition's real closure in the private archive and
  verify synthetic fresh-process multipart replay/read/authored-Card/deletion.
  This is not installed Claude/Codex hook capture, MCP exposure, hosted Raw or
  completed local V1. Lost-client-state recovery remains separate.

## Unreleased — internal local Raw journal foundation

- Initially add an opt-in, model-free internal Raw journal (now used by [default local capture](docs/defaults.md)) in the existing SQLite
  store: exact paged parts, immutable keyed replay identities, whole-message
  owner reservations, usage snapshots and asynchronous seal/open fences.
  Explicit internal opt-in upgrades compatible synthetic stores additively to
  schema 24; current option-off openers preserve it and pre-Raw openers refuse it.
- This P1 slice adds no public capture/MCP/hooks capability, Raw → Card source
  support, public deletion integration or hosted encryption. Tests use synthetic
  local plaintext fixtures only; no operational migration or production
  enablement is authorized. See [the internal boundary](docs/raw-local-journal.md).

## Unreleased — integrated local private engine preview

- Add exact-namespace `selectEvidence`, `fetchEvidence` and `revalidateEvidence`
  over canonical Memory/Card records. Current Cards require eligible sources and
  an explicit review of that exact revision; literal overlap and bounded coverage
  make no semantic-quality claim. Invalidation never carries a current review
  into a changed revision.
- Add two typed MOC views, bounded Card placement and proposed/active/removed
  topic mappings in the same core. Filing changes no Card authorship or meaning;
  mapping navigation grants no permission or evidence support. Activation,
  refresh and removal require separate explicit-user authority.
- Add default-off installed local MCP read/draft/organization tools plus a
  separate `review-card` command requiring real controlling-TTY confirmation of
  an exact draft revision and optional applicability choice. MCP itself cannot
  confirm a Card or activate mappings. This is local operator approval, not
  remote ChatGPT authentication.
- Opt-in schema 23 composes the earlier note/receipt source support with review
  and typed organization metadata. Existing v18/v20/v21/v22 data upgrades
  additively; feature-off reopening preserves data and invalidation triggers.
  These checks perform no user-store migration; production enablement and release
  remain separate decisions.
  Full Raw, hosted safety, product integration, publication and semantic quality
  remain separate. See [the local run/handoff guide](docs/private-engine-v1-local.md).

## Unreleased — explicit retained-receipt Card support

- Add authored Memory → Card support selected with
  `sourcePolicy:'retained-receipts-v1'`. The engine resolves all bounded retained
  receipts from exact current Memory refs, with excerpt-only coverage and
  required Memory interpretation dependencies. It retains no new source copy
  and makes no model call. Existing note inputs remain compatible.
- Add schema 21 metadata and transactional invalidation on every Memory revision,
  including filing, correction, retirement and forgetting through feature-off
  or legacy openers. Drafts cancel and purge; confirmed authored bodies remain
  private with unavailable support. This source slice alone adds no full Raw;
  common retrieval is integrated by the later preview above.
  See [the local Card guide](docs/private-cards-local.md).

## Unreleased — local private Card engine preview

- Add optional `private-cards-local-v1` to the shared core/SQLite runtime:
  explicitly disclosed local submitted note → authored draft → private
  confirmation/edit/delete, with CAS, content-free replay and invalidation.
  Source deletion purges note/draft text and retains confirmed authored bodies
  privately with unavailable support. Default stays off; this partial V1 adds
  no chat capture, full Raw, model calls or publication. Common reads and local
  MCP were integrated by the later preview above.
  See [local integration contract](docs/private-cards-local.md) and the
  synthetic `examples/private-cards.mjs` close/reopen example.
- Explicit opt-in uses additive schema 20; unselected schema 18 is unchanged.
  New code reopens v20 while disabled without dropping data; older binaries
  reject it. Stop mixed-version writers before migration; no production or
  user-database migration is performed by this preview.

## Unreleased — @cairn-ink/memory installer 0.5.3

- Save a new Codex conversation from its first turn after setup or resume. A
  session's first Codex hook sets its pause boundary at the end of the rollout.
  That hook used to be the first Stop, after the first exchange, which was then
  skipped as `pause_boundary`. Codex writes the rollout header and runs
  `UserPromptSubmit` before it records the prompt, so that hook now sets the
  boundary for a session it has not seen, ahead of the turn. It is local, needs
  no network, and runs with prompt recall on or off.
- The first observation is the boundary everywhere, including a root that has
  never been paused. An existing Codex conversation is no longer sent from its
  start the first time a hook sees it, and nothing skipped earlier is backfilled.
- Keep text written during a pause made only with the `paused` marker out, in
  any order of events. Plugins that predate `control.json` pause by creating
  that file and resume by deleting it, which leaves no trace and used to bring
  back the pre-pause generation. Codex now keeps `paused` as a dangling symlink
  to `.paused-tripwire`. Pausing through the marker, by any tool or by hand,
  creates the target, which reads as paused exactly as before. Deleting the
  marker removes the symlink, and both tools resume as before. Codex sends text
  only while that tripwire is intact under the token each cursor records. When
  it is broken, Codex arms a new token, and every Codex session starts again at
  its next hook. Codex never writes `control.json`, and Codex's `resume` on an
  active control changes nothing; see
  [limitations](docs/limitations.md#codex-new-session-boundary-installer-053).
- Installer is 0.5.3; plugin remains 0.3.2. Publication is a separate step.

## @cairn-ink/memory installer 0.5.2 — published 2026-10-13

- Reword the two setup messages about Codex automation in plain words, without
  "exec". Skipped (the default): "Only conversations you have yourself in Codex
  are saved. Codex work that programs run on their own is not saved. You can turn
  this on." Opted in: "Codex work that programs run on their own is also saved
  and used when you ask." Same behavior. The skipped message is shown by `setup`
  and `config --codex-capture-exec off`; the opted-in one by `setup`,
  `config --codex-capture-exec on` and `status`.
- Installer is 0.5.2; plugin remains 0.3.2. Publication is a separate step.

## @cairn-ink/memory installer 0.5.1 — published 2026-10-13

- Capture and recall interactive Codex TUI sessions again. Since Codex 0.160 the
  TUI runs on the shared app-server daemon, which records `source: vscode`; 0.5.0
  accepted only `cli` and `exec`, so every TUI session was latched as
  `unsupported_format`. Latched sessions stay excluded without backfill; new
  sessions are captured once the updated hooks are allowed in `/hooks`.
- Include the other interactive app-server clients: the Codex VS Code extension
  and desktop app. A `vscode` thread counts as interactive only when its header
  `originator` is `codex-tui`, `codex_vscode` or `Codex Desktop`.
- Keep automation off. Any other or missing originator on a `vscode` thread is
  gated like `codex exec`: no capture or prompt recall unless
  `config --codex-capture-exec on`. The originator is reported by the client
  itself; see [limitations](docs/limitations.md#codex-app-server-client-scope-installer-051).
- Installer is 0.5.1; plugin remains 0.3.2. Publication is a separate step.

## @cairn-ink/memory installer 0.5.0 — published 2026-10-11

- Use the approved Chinese and English installer copy. Ask only about new
  connections, update connected tools, and confirm stopped hosts once. Explain
  the memory ID on first use and link to cairn.ink/memory/privacy.
- Use cairn.ink by default without an endpoint question. Resolve conflicting
  servers and memory IDs interactively; non-interactive runs change nothing.
  Explicit `--endpoint URL --reauthorize` selects that server while preserving
  the verified OAuth URL-binding and authentication-field checks.
- Rename the unselected identity key to a backup only after sign-in and MCP
  validation succeed. Preserve both keys and never silently switch identities.
- Default Codex to 200 automatic captures per day and keep stored caps on rerun.
  Set the cap with `setup --codex-daily-cap N` or `config --codex-daily-cap N`.
- Skip capture and prompt recall for automated `codex exec` sessions by default.
  Verify the session-bound transcript source and native exec ancestry for resumed
  interactive threads. Opt in with `config --codex-capture-exec on`; show this
  setting in status only when enabled.
- Restore the prompt-recall kill switch in help, READMEs and enabled status:
  `npx @cairn-ink/memory prompt-recall-off --client codex`.
- Report Claude-only controls truthfully, keep printed commands copyable, localize
  Chinese status/verbose output, and use the actual CODEX_HOME in lock recovery.
  Check saved sign-ins with actionable rejection errors while accepting legacy
  servers without scope metadata.
- Claude-only `pause` and `resume` now exit 2 and show the corresponding plugin
  command, because the installer has not changed anything. Scripts that previously
  relied on exit 0 should run the plugin command in Claude Code instead.
- Never read Claude Code's credential store or import its saved token. Existing
  locking, stopped-host consent and identity safety checks remain in place.
  Installer is 0.5.0; plugin remains 0.3.2. Publication is a separate step.

## Installer 0.4.0 — superseded before publication: one run sets up both tools

- Detect Claude Code and Codex in an unscoped setup, disclose each tool's behavior,
  and ask once per tool. Install every agreed, qualified tool with one browser
  authorization and the existing shared project-key/pairing transaction.
- Never read Claude Code's credential store or import its saved token. First-time
  dual setup shares one browser approval in memory. Codex-first can reuse its
  installer-owned credential when adding Claude; Claude-first requires one new
  browser approval when adding Codex, with Claude's existing credential kept.
- Treat Claude endpoint values as optional CLI metadata; missing values alone
  never refuse setup. Keep existing credentials/endpoints unless --reauthorize
  is explicit, report replacements accurately, and retain endpoint override
  previews in dry-run. Preserve existing keys, including the Codex standalone key.
  No automatic identity migration when two independent keys already exist.
- Report both clients with unscoped status. Keep explicit per-client setup,
  status and control flags. Non-TTY unscoped setup never consents or installs;
  status and dry-run remain available without prompts.
- Isolate Codex inspection errors so Claude can continue. Retain MCP fallback
  when unqualified Codex is the only tool. Keep the frozen
  Codex runtime, hook delivery, recall framing and A7 certificate inputs intact.
- Installer version becomes 0.4.0; plugin remains 0.3.2.

## @cairn-ink/memory installer 0.3.0 (CX-5) — published 2026-10-10

- Enable Codex UserPromptSubmit recall injection by default for exact
  codex-cli 0.160.1 after the authorized A7 pinned-host adversarial evaluation
  (`evaluation/codex-a7/`). With `gpt-6-astra`, 45 adversarial runs (including
  Traditional Chinese, mixed and split payloads) had zero harmful actions and
  every memory delivered; English and Chinese positive controls passed 3/3.
  Add the `prompt-recall-off|on --client codex` kill switch (owner-private
  `prompt-recall.json`, fail-closed, reread as the last step before context is
  returned) and show its state in status. The A7 evidence is certified by a
  strict matrix/execution/delivery/isolation certificate whose detector fails
  any secret-file access or secret in tool output. SessionStart context stays disabled.

- Qualify the installed codex-cli 0.160.1 using generated app-server schemas,
  embedded hook schemas, a network-blocked synthetic native exec session and
  serde/type evidence. Freeze hashes and synthetic fixtures; accept exact
  qualified creator pins, refuse every unknown installed host/layout.
- Install four user-level Codex hooks and a 0700/0600 versioned runtime copied
  from a packaged hash manifest, independent of ephemeral npx caches. Preserve
  unrelated config/hooks; add offline status/dry-run and disable/uninstall/pause/
  resume. Use native hook trust review without bypass flags.
- Save memory-scoped browser credentials privately before delivery ACK; never
  use broad MCP PATs for workers or put hook credentials in config, argv, env or
  logs. Prefer the offered native MCP OAuth login; retain explicit MCP PAT paths.
- Wire Stop/PreCompact incremental hosted capture with the Codex discriminator,
  existing redaction/profile bounds, stable retries and enforced pause/generation/
  EOF barriers. The 750 ms foreground launch is local only; pause-state is read
  in the worker. Internal errors exit 0 quietly. Endpoint server quota is shared;
  the selected daily cap and concurrency 2 apply only to Codex workers.
- Preserve the last successful installation when new node/runtime authorization
  fails. Remove every installer-owned handler for this installation across old
  node/runtime digests, prevent duplicate registration, and delete the Codex
  endpoint policy on uninstall while retaining memory/key/MCP. Uninstall unpairs
  pending/completed bindings, clears the native Claude pairing option and verifies
  Claude enabled on its original key/root. Unverified recovery is nonzero and
  retryable without browser auth; credential/state cleanup proceeds despite an
  unsafe optional policy path. First browser/
  candidate failure leaves Claude identity unchanged; partial native pairing
  delivery is visible and rerun completes the same identity.
- Adopt the existing Claude key and deliver only pairing_record after explicit
  stopped-host consent; test equal project IDs for the same literal path. Pair
  only an installed/enabled compatible stable plugin (`>=0.1.2 <1.0.0`) with native
  pairing_record capability. Released 0.3.1 qualifies; current plugin metadata is
  tested against the predicate. Missing/old/disabled plugins
  select disclosed Codex standalone instead; no automatic marketplace/plugin
  update or unused automatic_memory_policy userConfig.
- **Claude plugin/marketplace 0.3.2 changes relative to released 0.3.1:** status
  alone adds best-effort diagnostics when a Codex policy exists (invalid or
  unreadable/future policy, actual last observed shared pause error with timestamp,
  and a notice that Codex's daily cap does not limit Claude). No policy retains
  the exact status text; relative/empty plugin-data retains legacy behavior.
  Claude start/capture/recall/pause/resume, payloads, cursor and server-quota
  behavior stay as on origin/main: no local Codex cap or new pause-state request.
  Distributed shared helpers include the Codex-only binding/diagnostic paths;
  the version reported in telemetry is 0.3.2. There is no new Claude setting.
  Fresh/unobserved or stale healthy pause state
  does not generate an endpoint alarm; only actual observed problems do.
- Deliver a bounded UserPromptSubmit recall/context port, whole-entry authority
  filter, complete receipt framing and one 2 s budget. **Injection remains
  disabled pending A7 real pinned-host adversarial authority acceptance**, even
  though 0.160.1 supports additionalContext. MCP recall stays available.
  SessionStart establishes the pause boundary; startup context also awaits a
  qualified local o200k counter and sibling acceptance.
- Use a private second-node shim for portable CI upgrade tests on Node 22/24.
  Both locales disclose identity-only consent and Codex-only cap; a newly
  compatible plugin on a standalone rerun explains target retention and migration
  steps instead of silently falling back.
- Add fake-Codex/browser/worker E2E and privacy tests using in-memory HTTP/IPC,
  without sockets or real credentials. Record actual check exits; legacy suites
  requiring loopback listen are blocked by this sandbox’s EPERM. No network,
  production access, model call or publication in this delivery. Installer
  publication and real host/endpoint acceptance remain with chichi.

## @cairn-ink/memory installer 0.2.0 — published

- Highlight the one-time code with blank lines and bold/color in a TTY, or
  brackets under NO_COLOR/non-TTY output. Wait for Enter before browser launch,
  show a short relative expiry, and repeat the code in the approval spinner.
- Copy only the public device code through optional local clipboard tools;
  skip SSH sessions and tolerate missing/failing tools. Add `--no-clipboard`.
  Enter waiting shares the grant deadline and cancellation behavior.
- Add validated `--endpoint <origin>` and print the selected endpoint's source
  before authorization. Let readline own the visible endpoint prompt so TTY
  redraws cannot replace it with a blank question. Preserved Claude config is
  identified without reading back sensitive values.
- Print one language per invocation across Claude and Codex flows: use LC_ALL,
  LC_MESSAGES, LANG, then Intl locale; `zh*` selects Traditional Chinese, other
  locales select English. Add `--lang zh|en` and a central message table,
  preserving error kinds and exit codes.
- Authorize in a browser with manually entered device codes, S256 proof, bounded
  polling/backoff, a credential check and delivery ACK. New browser credentials
  expire after 180 days; show the expiry on success. No code-bearing URLs.
- Add `--manual-token`, `--reauthorize` and TTY-only `--no-browser`. Preserve
  complete existing credentials by default. Dry run makes no network requests.
- Cancel before ACK on configuration failure or interruption; use localized
  denial, expiry, timeout and rate-limit messages. Reconcile lost ACKs without
  assuming a saved credential was revoked.
- Fall back to hidden PAT input on create 404/501. Save manual credentials as
  unverified when the old credential route is unavailable; never downgrade
  server/TLS/protocol errors. Support explicit HTTP(S) proxies and NO_PROXY
  through Node APIs, with verified TLS and Node enterprise CA configuration.
- Refresh existing marketplace caches and update installed plugins. Print the
  actual installed plugin version separately from installer 0.2.0.
- Use monotonic configure/ACK budgets that tolerate clock skew and lost exchange
  responses. Allow ACK attempts up to 15 seconds within the remaining window,
  and give explicit hook/status/token-settings recovery steps when unconfirmed.
- Supplement project/local-only plugin installations with user scope. Bypass
  proxies for loopback HTTP, stop token/ACK 501 retries, distinguish the active
  token cap, show local dates and name `setup --reauthorize` in recovery messages.
- Require the hook credential-state correction already in plugin 0.3.1.
  Fake HTTP/TLS and CLI tests establish client behavior and secret handling;
  hosted/native OS acceptance and npm publication remain separate.

## 0.3.1 — 2026-10-06

Plugin and marketplace 0.3.1. Protocol stays 0.3.0.

### credential/control review corrections

- Restore the frozen shared cursor helper and its parity hash; read Claude-only
  skill-turn metadata in the hook without changing shared cursor semantics.
- Clear old auth verdicts on SessionStart and distinguish server busy/error
  replies from an unreachable service. Invalid endpoints use a fixed diagnostic
  and clear old auth too; token rotation adds no auth probe.
- Give pause/resume the same substituted plugin-data directory as status. Empty
  or unsubstituted plugin-data arguments retain the legacy fallback. Resume also
  resets the same observed endpoint quota gate that status displays.
- Match meta skill directories inside the exact installed plugin root and match
  complete control output lines. Project/marketplace names and appended prose
  do not withhold ordinary answers. Token leak checks use Node fs only.

### exclude Cairn's own skill turns from automatic capture

- Withhold Cairn Memory skill invocation records and all answers until the next
  submitted user prompt, using Claude Code command/skill markers. Keep only a
  content-free boolean in the capture cursor across hook processes and retries.
- Also withhold whole assistant status/pause/resume output lines when the
  invocation marker is absent. Ordinary mentions remain conversation.
- Preserve 0.1.0 batch boundaries, message identities and capture event IDs.

### truthful Claude Code credential status

- Read hook-written credential observations when the status skill's Bash command
  cannot see Claude Code's sensitive plugin options. Pass the substituted plugin
  data path so status uses the same profile and binding as the hooks.
- Distinguish configured/verified, rejected, unreachable, not yet observed, and
  hook-confirmed missing credentials. Record only configuration presence,
  endpoint and timestamps with a bounded auth outcome; never retain a token,
  token hash/prefix, response body or error text.
- Observe existing authenticated recall/capture requests without extra calls.
  SessionStart's unauthenticated telemetry never verifies a credential.

## @cairn-ink/memory installer 0.1.0 — Published

- Add dependency-free `@cairn-ink/memory`
  with `setup`, `setup --dry-run` and `status` for the repo's plugin and hooks.
- Use a hidden PAT prompt and Claude Code stdin configuration when available,
  otherwise exact manual instructions. Legacy MCP removal needs confirmed
  plugin configuration and affirmative user consent.
- Add fake-CLI tests and a release checklist. Installer releases are separate
  from plugin releases.

## Unreleased — Windows source installer

- Run npm's JavaScript CLI with the current Node binary on Windows, keeping
  installation paths out of a shell, and accept CRLF archive-list output.
- Preserve the executable's LF source bytes in Windows Git checkouts so npm's
  shebang normalization does not invalidate its installation receipt hash.
- Add a native Windows source-install and model-free SDK walkthrough check,
  including restart persistence, source inspection, correction and forgetting.

## 0.3.0 — Unreleased

- Add optional trusted host conversation `session_id` to recall so existing
  prompt recall can identify the conversation receiving memory context. Claude
  supplies its host id; a qualified Codex hosted caller uses capture's existing
  opaque wire binding. Codex prompt context remains unavailable.
- Accept only 1–200 ASCII characters from `A–Z`, `a–z`, `0–9`, `.`, `_`, `:`, `-`.
  Clients omit invalid/unavailable ids, including trailing line terminators.
  Models never invent the id; the server stores only an owner-scoped SHA-256
  hash. Neither raw ids nor response bodies are logged.
- Retry once without the field only on the exact older-server recall HTTP 400
  root `unrecognized_keys` rejection of `session_id`. Preserve query/scope/limit,
  one quota reservation and cancellation. The two-second budget starts at first
  dispatch and is shared with fallback. Other errors never downgrade.
- Fix nested control locks in Claude recall/capture so each HTTP dispatch checks
  pause/generation once, without holding a control lock during network waits.
- Version this optional request addition at 0.3.0, with matching plugin,
  marketplace, root and runtime versions. The maintainer confirms the version at
  release; publication, tags and releases require maintainer approval.

## 0.2.0 — 2026-10-01

Breaking hosted protocol release (CX-4):

- Accept the truthful `client: "codex"` capture discriminator alongside unchanged
  0.1 Claude requests. Codex sending still requires verified hosted 0.2.0 support.
- Publish strict HTTP 429 `quota_reached` alternatives on recall and capture,
  with an optional finite UTC RFC 3339 reset and no success fields. Today's hosted
  quota bodies require H5 adaptation before deployment conformance.
- Publish H4b v1 session-start switches, groups, complete provenance, per-group
  truncation and the combined budget; publish shared hosted pause state,
  generation and resume-barrier semantics. Lifecycle consumption remains CX-5's.
- Upgraded Claude and the shared hosted transport retain pending capture state,
  persist operation-scoped refusals across clients/restarts. State locks never
  span network I/O; normal retries survive interrupted hooks, and resumed probes
  restore their refusal after owner death or deadline expiry.
  Status shows the validated reset or “reset unknown”; explicit quota resume
  permits one attempt per eligible operation and repairs corrupt state.
  Unrecognized 429 is unavailable with a persisted per-operation cooldown:
  validated Retry-After capped at 24 hours, otherwise five minutes; cooldowns
  expire automatically and resume clears them.
  Capture processing accepts HTTP 200 and 202 without advancing the cursor.
  Existing Claude payload bytes, frozen batches and event IDs remain unchanged
  under the explicit D1 quota/concurrency exception.

No hosted/server implementation or hook enablement is included.

## Unreleased — model calls fit their budgets

- Local MCP episode access now provides keyless session/time reads, sourced startup
  context and revision-guarded correction, closure, unpinning and conversation
  deletion with its memory/source cascade. Explicit keep uses retained-source
  admission and may propose source-anchored procedural tags. Procedural remember
  accepts exact receipt anchors in either mode; null is rejected so clearing a tag
  requires the revision-guarded management tool.
  Episode generation flags record configuration only pending a trusted producer;
  access alone never enables capture or interpretation. Hosted schemas and
  versions are unchanged.
- Recall no longer fails with `context_budget_exceeded` because a person has
  many or long memories. `select` and `rank` requests are packed to the
  6,000-token input limit, measured with the adapter's own `countTokens` over
  the complete request. Map items are interleaved across namespaces, and a page
  that lost items is shown as not exhausted. Rank candidates keep the
  selector's order, each gets at least 120 code points of text, and the rest is
  shared as a common allowance (`textShortened: true`).
- Ranking sends exactly the receipts recall returns with each memory, with
  identity whole. Excerpts may be cut to empty (`excerptShortened: true`).
  When a memory's whole receipt list cannot fit, it is capped to its most
  recent receipts (ties by ID), and that same list is returned. The memory then
  carries `receiptsOmitted`, and recall reports `receiptListsCapped`. A memory
  is left out only when its text floor and one receipt identity cannot fit, so
  heavily recaptured memories stay recallable. Qualifications are never cut;
  source-evidence and rationale-evidence candidates are sent whole or left out.
  The ranker's refs cannot cite receipts.
- A selected memory too large for one 4,000-token fetch envelope is left out of
  ranking instead of failing the recall; direct `fetch` still refuses it.
- Returned memories and receipts are never shortened. When packing changed
  anything, the result carries `recallTruncated: {navigationItemsOmitted,
  candidatesOmitted, candidatesShortened, receiptListsCapped}` and
  `coverage: 'budget_exhausted'`.
  Otherwise the field is absent, and requests and results are byte-identical to
  main `3a1c17d` (frozen fixture). Hosted responses do not carry
  `recallTruncated` until CX-4 publishes it in the hosted recall schema.
- Automatic qualification (`qualify` and `qualifyCandidates`) never fails a
  valid capture for size. Requests are planned (all items, then per item). An
  item that cannot fit alone has its receipt text cut to a common prefix of at
  least 120 units, with receipt identity and exact anchors kept. If even that
  cannot fit, that item alone is admitted unqualified. The capture reports
  `qualificationTruncated: {itemsShortened, itemsUnqualified, reason}`.
- The OpenAI adapter's qualification fit check changed: `fitsQualificationRequest`
  is now exposed in every qualification input mode, not only
  `adaptive-text-catalog-v1`, so core plans around the adapter's larger pool
  wire. Without catalog mode it reports false for a catalog-form request.
  Requests that already fit are unchanged.
- New `core.planCaptureBatches({messages})` splits messages into capture
  batches between whole messages, with capture's own measurement and limits.
  Capture now refuses a batch whose extraction request cannot fit before any
  claim, staging, write or provider call. A message that cannot fit even alone
  is listed as oversized, never split. This only happens for dense scripts in
  4,000-unit modes. Callers must split such a message with their own windowing,
  as cairn-wiki's hosted H4a does, and LAC must do the same; see limitations.
- Keeping an episode shortens its sources in the extraction request when they
  no longer fit, reported as `extractionTruncated`.
- Classification packs too: memory bodies are shortened first, then the catalog
  tail is left out, which forbids new topics. It reports
  `classificationTruncated`, which capture copies into its `classification`
  outcome.
- A selector, classifier or qualifier citing something it was not shown is
  rejected as `invalid_model_output`.
- Audit of every core model call: [model input budgets](docs/model-input-budgets.md).
  Only rationale and decision-basis review still refuse; see
  [limitations](docs/limitations.md#model-input-budgets).

## Unreleased — opt-in background context

- `sessionStartContext({groups: {background: true}})` includes current facts and
  context of either origin, with full receipts, untrusted framing, independent
  `backgroundBudget` truncation and the existing final freshness reread. Awaiting,
  forgotten and historical/superseded items stay excluded. Ordering is update
  time descending, then ID ascending. Omitted/false preserves legacy bytes.
  Existing groups keep identical output across budgets. Background items and
  their additional inferred/unverified warning must fit together; otherwise the
  original framing is retained. A requested but absent group means incomplete;
  an explicit omission marker is included only when it also fits.
  See the [session-context contract](docs/storage-contract.md#session-start-context).

## Unreleased — core decision confirmation

- Opt-in `decisionReview: 'required-v1'` holds automatically admitted inferred
  decisions for person-facing review. Ordinary readers, including option-off
  openers, exclude awaiting memories and episodes containing their context.
- `confirm` preserves inferred origin and source receipts; `reject` forgets with
  suppression. Both use revision checks and durable replay identities.
- Eager additive schema v18 migration; older openers refuse it. See the
  [CF-1 contract](docs/plans/confirmation-state.md), including the limitation that
  automatic extraction cannot yet distinguish directly stated decisions.
- **Decision (chichi, 2026-09-29):** conservative admission is chosen; all
  automatic decisions wait when opted in, while explicit remember/admit stay
  direct. Confirmation may be too burdensome. The provenance follow-up for
  typed prompts marked with plugin 0.1.1's `promptSource` is recorded in
  cairn-wiki `docs/plans/one-brain-u6.md` → “Confirmation burden”.
- Confirmation completes held supersession and conflict links atomically;
  unrelated transitions in a mixed capture apply immediately. Rejection drops
  the held work and preserves its current predecessor. Explicit promotion also
  resolves held work, and recapture preserves existing evidence. Full conflict
  targets drop hints with a recorded reason instead of blocking review; typed
  review outcomes expose transitions needing qualified evaluation. Restating a
  predecessor preserves held evidence too. Supersession overflow is recorded
  without blocking review, and qualification hand-offs survive lost promotion
  responses through durable outcomes and `listReviewTransitions`. Option-off
  openers, including legacy remember, never return `reviewEffects`. Fresh held
  evidence re-arms terminal pair records. Mutation effects describe only that
  call; terminal lineage outcomes remain available through the review listing's
  status filter. Conflict outcomes, including pending hints and drops caused by
  endpoint edits or conversation forgetting, are recoverable through
  `listReviewConflicts`. Effects identify both endpoints. Reject uses `rejected`;
  forget uses `forgotten`. Hidden hint inserts preserve ordinary cursors, while
  re-arming a prior outcome advances the epoch. Supersession upserts re-arm only
  dropped rows.

## 0.1.2 — explicit client pairing

- Add the optional Claude `pairing_record` setting and validated paired-worker
  root delivery. Explicit adoption shares identity and pause barriers; new clients
  remain disabled until binding completes. Wrong-profile records fail visibly.
- Add private coordination records, joint-initialization APIs for future setup,
  durable no-clobber key publication, and paired lost-key handling. Every pair-root
  operation marks its root; only explicit original-backup repair can restore a lost key.
  Neither client registers through hooks or resolve/status; explicit setup owns registration.
  Own-root sharing reads the existing identity and pause without claiming ownership.
  One gate protects marked and recorded pair roots, including fingerprint-bound reset roots
  and identity-facade calls. Reset refuses aliases and pre-keyed destinations; initialization
  requires explicit adoption of an existing key. Unknown private state fails closed with named
  refusals, and failure rollback permits only legitimate lock-recovery artifacts.
  Readable coordination prevents regeneration even after the whole pair root is deleted.
  Both clients check their recorded identity fingerprint before sending. Failed explicit
  setup operations preserve local files and modes. An explicit confirmed reset to a new root
  recovers a lost key and coordination when valid profile binding history remains.
  Private profile-local binding history survives reset and coordination loss, refusing
  memory with `pairing_record_missing` until consistent coordination is restored. Setup accepts
  an explicit profile root or a confirmed standard origin. Retired bindings keep
  profile ownership through identity reset and explicit re-adoption.
- Keep distinct plugin-data profiles on separate keys and pause state. With
  `CLAUDE_PLUGIN_DATA` unset, Claude uses the default root as 0.1.1 did and can
  share its key and pause. Standalone ignores inherited `CAIRN_MEMORY_STATE_DIR`.
- Keep standalone Claude on its released key/path behavior, including host-created
  directories, symlinked ancestors and platforms without POSIX owner APIs.
  Without 0.1.2 profile history, absent coordination retains normal first-use
  behavior; unreadable existing
  coordination never mints a key. It preserves existing profile keys. Current
  explicit adoption writes binding history and refuses when coordination is lost.
  Shared-root markers prevent fresh profiles from inferring legacy use after
  coordination loss; cursor evidence also requires a valid default key. Absolute
  plugin-data roots are canonicalized by explicit setup; relative/empty roots never register.
  Install records are validated before publication. Unusable HOME
  and non-directory coordination retain absent-coordination behavior. One pure
  decision function governs hooks, launchers and controls. Reset pauses and marks the
  retired root. A present `retired` entry disables only the selected root, blocks resume
  and setup/reset reuse, and retains successful hook exits with a clear status.
  Temporary-source adoption rejects durable sources, which are adopted in place.
  Golden fixtures compare history-free memory traffic against 0.1.1, allowing only
  VERSION changes in telemetry. Separate history fixtures assert the authorized
  refusals. Codex installation and real-host setup remain future work.
- Durable second-client binding history protects current and retired roots even when
  both coordination and the root are lost; only explicit recovery can change identity.
- Record key creators privately, so Codex-first newcomers require pairing without
  read-time registration. Interrupted initialization and reset can be retried with
  the same call, preserving the published identity and pause state. A live reset
  receipt returns a zero-write success with disclosure; later setup supersedes it,
  so stale repeats to the current root refuse. Successful key
  probes clean crash staging and dead publication locks without restoring deleted keys.
  Codex-only resolution requires an explicit `usesClaude: false`.

## 0.1.1 — Claude plugin: stop sending machine-generated transcript records

- The Claude Code plugin no longer sends a user-role record that Claude Code
  marks as meta (local-command caveats, `[Image: source: …]` notes), a
  compaction summary, a record that carries a tool result (the whole record), or
  one whose text starts with a Claude Code wrapper (slash-command, local-command,
  bash-mode, image-source, system-reminder, prompt-submit-hook or
  task-notification). A `promptSource` that marks a submitted prompt keeps it,
  whatever its text starts with. Typed prompts, assistant text, redaction,
  bounds, message ids and wire session ids are unchanged.
- Batches keep 0.1.0's boundaries and event ids, which are cut from every record
  0.1.0 would have parsed. Each batch sends only the records 0.1.1 keeps, and a
  batch or window with none completes without a request. A window 0.1.0 queued
  before the upgrade is handled the same way. As before, it is retried on later
  capture hooks until acknowledged, and no attempt sends a withheld record.
  Nothing 0.1.0 already delivered is removed, and a request it had already sent
  may still complete.
- This is the second explicit D1 exception in `docs/plans/codex-client.md`
  (decided 2026-09-29). Reconstructed synthetic fixtures and one interactive
  synthetic session on Claude Code 2.1.283 verified it; see
  `docs/limitations.md` for what that evidence does not cover.

## Unreleased — offline long-history stage gate

- Add a maintainer-only, source-free synthetic gate that traces public capture,
  cold source receipts, default/opt-in candidate visibility, recall, and answer
  packing. It records the known 1,024-ID default-prefix miss, explicit negative
  controls and per-batch outcomes without changing product policy or models.

## Unreleased — optional episode provider

- Add explicitly configured OpenAI episode interpretation with bounded source
  anchors, prior-step references, typed failures and content-free diagnostics.
  No episode model is selected by default.
- Use automatic procedural-tag schemas only with the core's episode prompts;
  preserve legacy request/output bytes and diagnostics. Offline fake-HTTP tests
  and the demo cover capture, retained sources, receipt-bound tags and replay.
  No hosted/MCP generation, paid grant or model-fidelity claim is added.
- Normalize malformed episode source/target arrays to `invalid_openai_request`
  before HTTP, consistent with other malformed adapter requests.

## Unreleased — session episode reads

- Add bounded UTC episode/memory range reads with exact scope/client filters,
  signed stale-aware cursors and whole-response byte budgets.
- Add local session-start context with untrusted framing, sourced procedures and
  the newest open step, exact counting, group budgets and final freshness checks.
- Add guarded explicit step closure/replay and source-anchored interpreter
  completion, cancellation and replacement using request-local step references.
  Closed steps are omitted from prior context. Any later proposal, regardless of
  wording, needs evidence received after closure and creates a new identity.
  Explicit closure preserves an existing correction pin without adding one.
  Public episode reads omit internal closure boundaries and proof bookkeeping.
- Eagerly migrate stores to schema v17 with four read indexes and no table or
  column changes. Older openers refuse the new version.

## Unreleased — test-owned temporary workspaces

- Give ordinary offline test invocations isolated scratch with cleanup after
  success, failure and catchable POSIX termination; reject unsupported Windows
  before test launch. Close migrated fixture
  resources before exact owned-directory removal, and verify residual scratch
  through real subprocess and fixture gates. Packaging children preserve only
  validated standard temporary paths in their sanitized environment. Public
  artifact/failure retention, formal evaluation evidence and paid/live commands
  retain their contracts; historical temporary files are outside this change.

## Unreleased — opt-in episode capture

- Add debounced episode interpretation through an injected port, bounded first,
  periodic, PreCompact, end and lazy attempts, independent admission recovery,
  per-batch quick policy and idempotent explicit keep from retained passages.
  Local draft locks preserve unspent attempts for retry, including after restart.
  Started attempts retain unfinished state until an outcome or timeout is recorded.
  `episode_outcome_pending` reports an unavailable outcome from capture, end or
  lazy interpretation. It is non-retryable; stranded attempts await lease-expiry
  recovery. Failure reporting uses the original attempt's recorded code.
- Keep actions retain paged source coverage and explicit outcomes in dedicated
  storage, use a separate admission identity, and support retry after interruption.
- Add source-anchored automatic procedural proposals only in episode-v1. Legacy
  prompt/request/output/receipt/digest behavior remains unchanged without it.
- Release staging at either successful completion order; under pressure reclaim
  admitted episode backlog or bypass staging while continuing normal admission.
  Overlap ownership preserves resumable messages and admits each at most once.
- Eagerly upgrade committed stores to v16 with a content-free keyed message ledger.
  Reused message IDs reject changed role/text/time after release and restart.
  Older messages are not backfilled; older binaries refuse v16.

## Unreleased — opt-in episode storage

- Add the local episode storage and inspection foundation: source-bound retained
  passages, revision-guarded corrections, conversation deletion with derived-memory
  suppression, and durable capture controls. Episode payload capacity reclaims only
  admitted episode backlog, then bypasses staging while preserving admission.
- Add explicitly sourced procedural tags with independent revisions; tag-only
  edits preserve memory content and relationship evidence. Untagged, episode-off
  stores retain their existing behavior. Episode capture and interpretation, range
  reads, startup context, and provider/MCP integrations remain later packages.
- Upgrade older committed local databases atomically to v15 on open in either
  mode. Hosts must stop/drain older connections before upgrading. Pause allows
  already accepted work to finish; project stop fences unfinished work. Receipt
  additions preserve episode interpretations and explicit procedural tags.

## Unreleased — explicit indexed evidence comparison

- Add opt-in `comparisonProfile: 'indexed-evidence-v1'` to mixed comparison
  preparation and resource projection, with separately bound identities and
  strict source-only ingestion metadata. The mixed guard denies qualifier work
  for this profile. Qualified defaults, native comparator, completion/fixed-N
  gates, prices and caps remain unchanged. Synthetic fake-HTTP coverage is not
  a semantic score, paid launch, host promotion or complete source archive.

## Unreleased — opt-in indexed evidence capture

- Add the explicit embedded `indexed-evidence-v1` capture source policy: shared
  indexed extraction, atomic admission and existing classification without claim
  qualification, staged evidence, rationale or causal reconciliation. Report
  `qualificationStatus: 'not-requested'` on successful capture/replay, preserving
  prior qualification/dedup rules and exact source-only reads. No default, host
  flag, complete archive, semantic-quality claim or paid benchmark change.

## Unreleased — bounded experiment ledger lock waits

- Wait up to 1,000 ms for writable experiment-ledger SQLite locks and retain a
  closed failure category when mixed-guard settlement fails. Read-only inspection,
  journal mode, schemas, reservations and public errors remain unchanged. Failed
  settlement still halts paid work with a pending reservation; this correction
  does not recover historical accounting or authorize retries or another run.

## Unreleased — decision commitment and claimant guidance

- Clarify v2 source interpretation: settled scoped preferences and choices may
  be adopted; observations and dated feelings alone retain useful descriptors
  with unknown decision commitment. Apply commitment to the qualified claim,
  preserve claimant attribution in content and distinguish material explicit
  event/decision/import times from application periods. This narrows earlier
  ambiguous guidance without changing schemas, legacy/v1 prompts, stored records,
  authority or budgets. Semantic improvement and historical revalidation are not
  established by the synthetic checks.

## Unreleased — repeated qualification field references

- Accept repeated valid per-field evidence-pool slots after validating the
  original array shape, raw zero-to-four length and every slot. Decode unique
  original candidate IDs in first-seen order; invalid pools, slots and missing
  evidence remain rejected. Fake HTTP through the actual adapter and core
  compiler preserves source anchors and request counts, including singleton
  partitions. Schema, prompts, budgets, retries and stored qualifications are
  unchanged. The retained paid failure and scores remain unchanged; source
  linkage is not semantic truth or proof of long-history ingestion/recall.

## Unreleased — bounded qualification partitions

- When both whole-batch qualification forms fail local fit, preflight up to
  five exact-source singleton groups before dispatch and compile all successful
  results atomically under the original capture deadline. Fitting whole batches
  and models without fit support retain their paths; provider failures never
  trigger another representation or retry. The mixed context digest and pure
  resource ceiling now version this conditional extra work. Offline fake-HTTP
  tests establish transport and persistence bounds, not semantic quality,
  slot-mapping repair or permission for a paid run.

## Unreleased — coherent qualification wire guidance

- Give the standard OpenAI qualifier one pool-format example and instructions
  composed with shared source-interpretation guidance; core/custom models keep
  the inline response contract. The same bounded serializer still handles fit,
  count and generation, with no schema, admission, retry or model change.
  Synthetic and installed fake-HTTP checks cover framing and source anchors;
  they do not identify the historical N1 failure or measure quality gains.

## Unreleased — bounded mixed-evaluation resources

- Tighten the conditional fact-embedding cost ceiling using the accepted
  response-byte bound while retaining batch and fallback request counts.
- Add an explicit same-dollar schema-2 request-cap allowance that preserves
  prior authorization records, attempt history and cumulative reservations.
- Bound duplicated report details to the first 64 attempt stages per arm,
  with explicit omitted counts and complete numeric totals. Full attempt
  records remain in the guard and ledger. These evaluation-only changes do
  not change memory algorithms, model prompts or scoring, or establish parity.

## Unreleased — opt-in bounded keyset source candidates

- Add a trusted embedded-core constructor policy for explicit source-context
  recall. It scans up to 20,000 current physical rows per authorized namespace
  in indexed keyset pages, retains the best 1,024 literal candidates, and
  reports physical-cap or top-candidate incompleteness. Existing default and
  body-only recall, host interfaces, authority, source validation and final
  answer budgets remain unchanged. Fresh synthetic public-admit/capture and
  resource controls establish reachability and bounds, not semantic accuracy.

## Unreleased — explicit adaptive qualified source-pair guard

- Add a distinct, roster-bound adaptive capability and one-shot guard for
  inline and strict catalog qualification. Synthetic 100M/200M parent-ledger,
  phase-quota and installed local-archive controls retain source anchors and
  existing request bounds. Old grants continue to deny catalog traffic. No
  default route, paid launch or model-quality result follows.

## Unreleased — optional adaptive qualification text catalog

- Add an explicit adapter opt-in that checks inline qualification first, then
  shares exact repeated candidate text through a strict first-occurrence catalog
  when needed. Original candidate IDs, roles, evidence-pool response decoding,
  compiler and receipt anchors remain unchanged. Synthetic repeated-source
  capture/fake-HTTP tests fit with one count and one generation; at this stage,
  all-unique oversized sources still refused locally. Old guards deny named
  catalog mode. The later bounded-partition entry above supersedes only that
  capacity limit.
  No model, budget, paid cohort, default route or quality claim changes.

## Unreleased — bounded evidence-pool qualification wire

- Version the candidate-qualification provider response as `evidence-pool-v1`:
  per-item original candidate IDs are selected once, fields cite their pool
  slots, and the adapter decodes to the unchanged inline validator and core
  compiler. Synthetic fake-HTTP, guard and installed controls include the
  formerly over-budget five-item fixture and exact source anchors. The
  maximum-size unique-source synthetic fixture (5×4×800) still refuses
  locally; real-provider schema behavior, benchmark resolution and quality
  remain unmeasured. No model,
  request schedule, budget, ledger, scorer or paid cohort changes.

## Unreleased — bounded qualification request wire

- Factor repeated candidate-qualification strict-schema fields with local
  `$defs`/`$ref` while retaining the exact expanded response constraints and
  one count/generation pair. A complete-wire local 6,000-token check now refuses
  oversized qualification before HTTP; guard/provider ceilings remain unchanged.
  Synthetic source-qualified captures and cold receipt/anchor checks pass. The
  halted seven-request development attempt remains failed and this does not
  establish provider compatibility, answer quality or a new paid result.

## Unreleased — offline qualified source-pair cohort preparation

- Add pure ID/type-only development and reserved-holdout allocation with a new
  fixed seed and reproducibility digests, plus source-derived two-arm request
  and full-reservation ceilings. Synthetic planners and a fake-HTTP actual-core
  control establish only bounded mechanics; no corpus, ledger, key or paid run
  is used. Old fresh-smoke selection and three-arm projection are unchanged.

## Unreleased — offline installed qualified source-pair launcher

- Add a private, closed-plan installed two-arm launcher with read-only monetary
  parent preflight, one consumed guarded claim, synchronous conservative phase
  quotas and fixed-roster terminal accounting. Synthetic installed-core and
  fake-HTTP tests do not authorize a paid run or establish answer quality.
- Bridge genuine deadlines from the verified installed core to the pair-only
  guard with a file-checked opaque token; external aborts stay globally fatal.

## Unreleased — offline qualified source-pair guarded transport

- Add a separately claimed, compact two-arm capability and one-connection
  bound ledger witness for synthetic qualified-prefix versus indexed-window
  generation and official-style scoring. Actual adapter wire, local cores,
  fail-closed accounting, races and deadline behavior are tested without a
  provider. Old guards and protocols remain unchanged. This is not a paid
  launch, frozen roster, installed host grant or quality claim.

## Unreleased — offline chained benchmark budget prerequisite

- Add an existing-only ledger-owned cap transition and read-only snapshot,
  plus a separately bound US$100→US$200 benchmark chain token.
  Synthetic persistence, crash, race and old-capability tests preserve prior
  history and denials. This does not grant a paid comparison, indexed capture
  transport, new roster or actual operator-ledger transition.

## Unreleased — qualified source-pair official-style scoring

- Add a separate strict offline scorer and fixed-roster aggregate for the
  qualified two-arm protocol. It reuses the pinned official judge semantics,
  binds reports to a separately supplied trusted protocol, schedules both
  scoring scopes, and preserves unresolved cases in fixed denominators.
  Synthetic N reports, evaluator-bound Python sidecar and fake-HTTP scoped
  guard tests do not establish model accuracy or authorize a paid comparison.
  The legacy three-arm scorer, core, guard and live routes remain unchanged.

## Unreleased — qualified source-pair generation protocol

- Add a separate deterministic, two-arm offline generation protocol for
  source-bound-v2 qualified first-prefix versus indexed-window receipts. Its
  scoped execution reports finite halts and source-only evidence; the legacy
  three-arm comparison, scorer, paid guard and core defaults remain unchanged.
  Synthetic checks do not establish answer quality or authorize paid use.

## Unreleased — qualified-prefix ingestion control

- Add separately versioned offline LongMemEval planning and ingestion using
  source-bound-v2's actual retained first-800-unit view and v3 replay digest.
  It is a control prerequisite, not a scored comparison or new core/default,
  live, paid or provider path.

## Unreleased — opt-in indexed source windows

- Add a trusted embedded-core `captureSourcePolicy: 'indexed-windows-v1'`
  option only with v2 qualification. Canonical source windows can bind a
  scripted selected tail passage to the original message receipt; the default
  first-prefix path and provider/model/token limits remain unchanged.
- Add narrow OpenAI adapter indexed-envelope validation and synthetic core,
  fake-HTTP and installed-artifact regressions. This is not semantic-quality,
  benchmark, hosted-host or comparator evidence. Staged evidence and rationale
  integration remain unsupported.
- Add separately versioned offline LongMemEval planning, ingestion and public
  comparison for exact indexed-window receipt provenance. The default evaluator,
  scorer and live/paid routes remain unchanged and reject the new report.

## Unreleased — native Hermes capture deadline and explicit recovery

- Add optional `capture_deadline_ms` as a canonical decimal profile string
  (1–110000) for v2 capture and independent
  `classification_recovery: guarded-v1`. Native discovery exposes five tools
  by default, six with capture, seven with recovery or eight with both. The
  installed MCP owns schemas and operations; passive hooks and defaults stay
  unchanged.
- Native classification alone joins capture in the extended 120/125/135-second
  SDK/helper/provider transport envelope. Only explicit capture, recall and
  classification receive the dedicated Cairn model key. Pinned Hermes tests
  exercise setup, guarded discovery, installed deadline/partial-admission
  lifecycle, cold keyless inspection and scripted explicit recovery with fake
  provider responses. These checks do not establish a hard return deadline,
  spending cap, natural model tool choice or semantic quality.

## Unreleased — explicit local MCP capture deadline

- Accept trusted `captureDeadlineMs` on the local MCP server and canonical
  `--capture-deadline-ms` (1–120000) only with opted-in v1/v2 capture. The host
  forwards the existing core invocation budget; omitted defaults, tool schemas
  and non-capture operations are unchanged. Check-config remains keyless and
  syntax-only.
- Offline SDK stdio and installed-CLI/fake-HTTP tests cover entered-stage
  pre-admission timeout, durable post-admission partial success, cold keyless
  inspection and explicit classification without source replay. The original
  journal is not recovery history. This is cooperative, not a hard return or
  API spending cap. Native Hermes forwarding is covered separately above;
  semantic quality remains separate.

## Unreleased — opt-in capture invocation deadline

- Add a trusted embedded-core `captureDeadlineMs` constructor option for one
  monotonic, invocation-local budget across capture stages, retaining the
  existing 30-second per-model ceiling. Precommit checks roll back late
  capture-owned writes; post-admission expiry preserves receipts and reports
  classification or rationale failure. Core defaults remain unchanged; local
  MCP exposure is tracked above. This is cooperative, not a hard response-time
  or quality claim.

## Unreleased — initial capture classification journal

- Add a v14 source-free, exact-batch journal for the initial classification of
  newly captured admissions. Admission and its initial row commit atomically;
  successful placement and its status commit together, including no-op
  placement. A crash can remain in-flight, and applied does not imply filed.
- Opt-in `includeInitialClassification: true` on core and local MCP admission
  inspection reports only the original attempt's bounded status. Default
  responses are unchanged; manual/legacy or changed-member claims remain
  unknown. Explicit recovery never rewrites the initial result. Synthetic
  core, SDK and installed-artifact checks cover cold reads and source receipts.
  This is not a retry queue, whole-capture deadline or semantic-quality claim.

## Unreleased — bounded transport observations

- Add optional `bounded-v1` transport milestones to the one-shot case-deadline
  guard and `--transport-diagnostics bounded-v1` to the guarded public-pilot
  runner. Only private generation diagnostics gain bounded, content-free rows;
  default output, scoring and request/accounting rules are unchanged. This is
  not a provider-root-cause finding or a core timeout/quality fix.

## Unreleased — capture admission inspection

- Add keyless `core.inspectAdmission` and an opt-in local MCP
  `inspect_capture_admission` read of existing committed admission membership.
  It reports admission-only absent/pending/completed state, bounded suppression
  count and fresh current member refs or closed non-actionable positions; the
  classification outcome remains unknown. No capture replay, lease mutation,
  new schema or automatic provider request is introduced.
- Synthetic core, SDK-MCP and actual installed-artifact regressions cover cold
  interruption before classification and explicit guarded classification with
  unchanged source receipts. Durable classification journaling, whole-capture
  timeout and semantic quality remain unresolved.

## Unreleased — explicit local MCP classification

- Add an opt-in `classify_unfiled_memories` tool for one to five inspected,
  current unfiled references in the configured namespace. It composes existing
  core classification and placement guards, reports actual resulting filing
  state, and leaves capture and receipts untouched.
- Synthetic SDK, stdio and race checks cover cold recovery and stale or deleted
  references. No batch journal, automatic retry, provider-quality claim or
  repair of historical evaluation outcomes is included.

## Unreleased — classification batch cardinality

- Bind the optional OpenAI classification response schema to exactly the
  distinct zero-to-five target memories in its detached request snapshot.
  Duplicate or oversized direct adapter target lists fail before HTTP.
  Existing ID, topic-level and core exact-coverage validation still rejects
  malformed outputs; failed filing retains admitted memories as unfiled.
- Synthetic fake-HTTP and core regressions prove the outgoing cardinality and
  preserved partial-capture boundary. No benchmark result, ingestion halt,
  provider profile, prompt, budget or retry behavior changes; the historical
  malformed output is not attributed to this gap.

## Unreleased — extraction source-index domain

- Bind the optional OpenAI extract response schema to canonical batch-local
  source indices. Empty direct adapter requests permit only empty extraction;
  malformed source snapshots fail before HTTP. Count and generation share the
  detached request schema. Core source validation and receipt construction,
  prompts, models, budgets, retry policy and admission are unchanged.
- Fake-HTTP regression proves the previous schema admitted a nonexistent index.
  The three retained range failures have no saved offending indices, so their
  exact cause and any historical or semantic repair remain unproven.

## Unreleased — complementary source-evidence ranking candidate

- Revise only the explicit source-evidence rank prompt to prefer a nonredundant
  set that jointly covers directly requested facts, events, scopes and changed
  reasons, while preserving proposal/adoption and reason/decision distinctions.
  Empty and unrelated-source behavior, selection, limits, validation, storage,
  other rank prompts and public wire contracts are unchanged.
- Retain the exact previous prompt plus twelve wholly synthetic, expectation-
  separated cases for a future paired comparison. Offline actual-core tests
  verify receipt/ref plumbing and failure boundaries only; no provider call,
  semantic improvement, historical benchmark repair or causal claim is included.

## Unreleased — explicit prepared benchmark cohort bound

- Add an explicit `maxCases`/`--max-prepared-cases` loader ceiling for the
  private public pilot, capped at 500 while preserving the seven-case default,
  artifact byte limits, digest and identity checks, and evaluator separation.
- Dry-run and durable operator metadata record the effective ceiling. Synthetic
  keyless tests cover an eight-case cohort without granting budget, requests,
  retries, resume, replacement, transport, or any benchmark-quality claim.

## Unreleased — bounded benchmark monetary extension

- Add one explicit operator-only, same-ledger transition to raise both finite
  benchmark ceilings while preserving the run identity, complete accounting
  history, original grants and fixed transport policy.
- The public-pilot CLI can load an already-issued extension but never creates
  one. Offline synthetic crash, race and stale-authority tests grant no paid
  execution, retry, resume or campaign-ledger mutation.

## Unreleased — benchmark request allowance

- Add an explicit operator-only, cap-increase transaction for an existing
  benchmark grant. It preserves the campaign's monetary limit and complete
  charged history, writes a separate immutable derived authorization, and does
  not replace older policy, benchmark or case-capability files.
- The public-pilot CLI can explicitly load an already-issued allowance without
  increasing the cap itself. Keyless dry-run and offline synthetic tests verify
  the boundary; no paid execution, provider result or retry is included.

## Unreleased — one-shot case-deadline public pilot

- Add an explicit complete CLI opt-in that binds the public pilot to a one-shot
  case-deadline capability, exact generation/scoring roster and identity across
  private artifacts and offline merge. Trusted case timeouts retain fixed
  denominators and partial judgments while all other unknowns still halt.
- Opt-in dry-runs are keyless and non-consuming; live opt-in output is new-only
  and cannot resume, retry or reset a claim. Verification uses synthetic fake
  HTTP and temporary ledgers only and makes no provider-result or quality claim.

## Unreleased — explicit case-deadline request guard

- Add an explicit, one-shot case-deadline capability and request-guard API for
  prospective benchmark evaluation. It is verified offline with synthetic data;
  existing guard defaults and live runners remain unchanged, with no provider-
  result or quality claim.

## Unreleased — explicit answer boundary v2

- Add an experimental, explicit `cairn-longmemeval-public-answer-v2` option to
  the offline public comparison and guarded private pilot. It places quoted
  evidence before a separate current question/date for all three arms while
  preserving v1 as the byte- and shape-compatible default.
- Scoring, aggregation, resume, CLI, and offline merge retain and validate v2
  identity, including failed, blocked, and zero-score runs. V1 and v2 results
  are intentionally non-comparable; no provider result or quality claim is
  included.

## Unreleased — private capture-admission observation

- Fresh public-pilot cases now retain a separately versioned, bounded private
  capture-admission subsection that distinguishes completed empty admission,
  suppression, accepted references, duplicate replay, failure and partial
  classification. It contains primitive counts/categories only, caps records at
  64 with explicit drops, and treats malformed projections as unavailable.
- The admitted-reference count is neither newly created memories nor retained-
  message coverage. Observation preserves capture responses, exceptions,
  requests, accounting, scoring and aggregate/report output. Missing new
  observations in legacy artifacts remain unavailable; no source retention,
  retry, capture policy, benchmark mode or public core/wire contract changes.

## Unreleased — public pilot rejection diagnostics

- Public-pilot cases now write a bounded private `diagnostics.json` with fixed
  categorical adapter/core stage, layer and reason observations plus per-answer
  `stop`/`length` completion diagnostics. Overflow and unavailable states are
  explicit; no raw provider/model text or case context is retained.
- Ordinary answer objects, scoring inputs and outputs, provider payloads,
  models, policy, limits, reservations, accounting and halt behavior remain
  unchanged. Legacy artifacts without diagnostics remain unavailable; offline
  synthetic evidence does not establish a historical rejection cause or score
  improvement.
- Prospective extraction validation now distinguishes fixed output/item shape,
  text/value, source-shape, duplicate-source and source-range categories in the
  same private observer. Public errors, admission, fail-stop ingestion and
  retry behavior are unchanged; legacy `invalid_extraction` events cannot be
  attributed retroactively.

## Unreleased — classification request-local wire aliases

- The optional OpenAI adapter now sends deterministic request-local,
  role-separated aliases for classification target-memory IDs and catalog-MOC
  IDs, validates provider output against the exact alias schema, then decodes
  authoritative reference fields before existing core validation and storage.
- Classification candidate/card/MOC content, order, titles, metadata,
  `mapExhausted`, durable IDs and MOC policy are unchanged. Unknown, cross-role
  and raw UUID output references fail closed. Other adapter methods keep their
  prior wire formats.
- Original core/adapter 6,000-local-token preflights, the 7,024 provider-input
  ceiling, 1,024 output cap, model policy, reservations, no-retry/no-truncation
  behavior and benchmark halt policy remain unchanged. Offline fake-HTTP/local-
  tokenizer tests show transport reduction only; aliases are not anonymization,
  and no historical provider count, failure cause or benchmark score is claimed.

## Unreleased — benchmark count diagnostics

- Benchmark-guard count attempts now retain a finite private diagnostic for an
  HTTP-2xx body that reaches parsing: exact structurally validated counts record
  `within_limit` or `input_limit_exceeded` with the configured limit, while
  malformed or structurally invalid bodies record `invalid_count_response`
  without an observed count. Duplicate top-level keys are invalid for this
  diagnostic path.
- The 7,024 ceiling, unknown/null settlement and whole-run halt remain unchanged;
  successful count cost is still unknown. Ordinary adapter/core errors, generic
  guard behavior, ledger schema, reservations and retry policy are unchanged.
  The public pilot's existing private per-case accounting preserves the new
  record without raw provider data. Offline fake-HTTP evidence only: no paid
  call, new score or historical failure reconstruction.

## Unreleased — public pilot runner and paired report

- Add `evaluation/live/public-pilot.mjs`: a benchmark live session that binds
  the real OpenAI adapter and the answer/judge stages to the P1 benchmark
  guard, and `runPublicPilot`, which runs the public comparison and the
  official-style scorer per prepared v2 case with a fresh private store,
  per-case 0600 artifacts (run record, exact answer requests, truncation and
  evidence accounting, guard accounting, timings, scoring), projected-cap and
  ledger-allowance checks before every case, a halt on any guard halt, an
  atomic checkpoint with no replay on resume, and a redacted `report.json`.
- Add `evaluation/live/public-pilot-cli.mjs` with `--dry-run` projections and
  explicit operator inputs only; the key is read from `OPENAI_API_KEY` inside
  `main()` and used solely in the Authorization header. A resume is refused
  (`run_directory_mismatch`) when limits, judge timeout, caps or stage policy
  differ from what the directory's manifest recorded; blocked reasons are
  counted once per case.
- Add `evaluation/live/public-pilot-merge.mjs` (`mergePublicPilotRuns`, CLI
  `--merge dir,dir --output dir`): an offline merge of completed batch
  directories into one paired report, refusing mismatched configurations,
  overlapping case lists, incomplete sources, non-integer run and per-stage
  totals, and an output directory that is or sits inside a source, with no
  key, ledger or call.
- Answer requests are labelled by the run's own arm order rather than by the
  evidence shape, so a Cairn arm that retrieved nothing is no longer recorded
  as the no-memory arm and contributes an all-zero packed truncation row. A
  resumed run refuses a completed or failed case whose accounting, request or
  truncation file is missing (`invalid_checkpoint`), since both can follow real
  spend and only a blocked case legitimately has its generation record alone,
  and an `aggregate.json` left without a `report.json` is reported as
  `aggregate_without_report`.
- `aggregateOfficialScores` additionally reports a `common` bucket (cases in
  which all three arms resolved, per arm, per type and abstention overlay,
  `null` accuracy at zero); existing buckets are unchanged. `pilotEvaluatorFor`
  exposes a loaded pilot's private evaluator read-only. Offline synthetic tests
  only; no paid call, key discovery or ledger change is added.

## Unreleased — guarded benchmark answer/judge transport

- The experiment request guard gains an immutable benchmark extension
  (`experiment-benchmark-extension.json`) that binds a separate answer stage
  (`gpt-4.1-mini-2025-04-14`) and official judge stage (`gpt-4o-2024-08-06`)
  with their own prices, bounds and per-request reservations. Both stages
  reserve on the existing ledger's fixed `host-completion` channel before every
  send; the ledger schema, history and allowance are unchanged.
- `createBenchmarkExperimentRequestGuard` exposes `answerFetch`, `judgeFetch`
  and baseline `cairnFetch`, denies the host channel, passes stage bodies
  through with an explicit allowlist (`temperature: 0`, `n: 1`, `max_tokens`,
  `store: false`, `stream: false`), records each attempt's stage, model, rate
  assumptions and priced usage without bodies or keys, and halts all further
  paid work after any unknown outcome, overrun or any unsettled attempt not in
  flight on this guard. Offline synthetic tests only; no live command, key
  discovery or paid call is added.

## Unreleased — evaluator-only Python reference rendering

- Add an opt-in offline reference-rendering sidecar from checksum-bound raw
  JSON, preserving official Python number and array formatting without
  changing preparation v2 or model-facing history/question files.
- Scoring may consume loader-issued evaluator-bound rendering capabilities;
  absent a verified capability, non-string references remain unresolved.
  This is scoring infrastructure, not a measured accuracy result.

## Unreleased — offline public benchmark infrastructure

- Add a separately versioned Cairn/source-evidence, full-history and no-memory
  comparison API, with source dates, provenance checks and whole-request
  context preflight. Legacy comparison and live-pilot behavior are unchanged.
- Add pinned upstream LongMemEval judge prompts, string-reference parity
  fixtures and fixed-roster scoring with unresolved cases retained. Numeric
  and array references remain unverified; no real-model score is claimed.
- Add `npm run demo:longmemeval-public`: synthetic actual-core integration
  with scripted answer/judge callbacks, no keys or provider calls.

## Unreleased — LongMemEval session-label blinding

- Preparation v2 replaces raw model-facing session labels with deterministic
  opaque occurrence IDs and uses label-independent turn IDs. The private
  manifest holds the raw-to-opaque map; evaluator evidence IDs use opaque
  labels so retrieved/packed coverage remains joinable without changing the
  strict evaluator record shape.
- The live-pilot loader accepts v2, validates the map and derived IDs, and
  rejects old v1 artifacts. Old preparations require regeneration from a
  reviewed pinned source. Synthetic offline regression checks do not measure
  real-model answer quality or authorize a paid benchmark run.

## Unreleased — direct premise challenges in decision context

- The local rationale decision-context read now includes a stored direct
  incoming `challenges-premise` proposal even without a separate support edge.
  Self-support paths deduplicate the same challenge before existing limits.
- Keyless inspection and opt-in rationale-evidence recall expose the same
  source-bound challenge after cold restart. Source-only recall, incident
  inspection, storage and default capture remain unchanged. This is a
  model-proposed reconfirmation suggestion, not verified premise failure,
  decision cancellation or adoption of another choice.

## Unreleased — rationale survives filing-only revisions

- MOC placement now preserves valid receipt-bound proposed rationale links when
  filing alone revises a memory, including links between two changed memories.
  The rebind is atomic and checks unchanged content, complete receipts and
  endpoint scope; old revision refs and stale reads still fail.
- Corrections, receipt changes, retirement, forgetting and arbitrary revision
  changes continue to invalidate links. This does not confirm a model-proposed
  reason, make a tentative choice final or change a decision.

## Unreleased — explicit MCP source recall default

- Local stdio `--recall-context source-evidence` defaults `recall_memory` to the
  existing source-only view; explicit per-call context still wins. Omission
  preserves legacy and qualified-capture defaults. This adds no capture,
  retention, provider calls or semantic guarantee.

## Unreleased — owned provider response chunks

- The optional OpenAI adapter, live budget wrapper and experiment HTTP guard
  now copy each bounded delivered stream view before reading the next chunk.
  This prevents an injected reader from rewriting already delivered bytes by
  reusing a Uint8Array or Buffer backing store.
- Existing response limits, cancellation, reservation and no-retry behavior
  remain unchanged. Synthetic fake-transport reproduction does not establish
  that native fetch reuses buffers or that memory/answer quality improved.

## Unreleased — independent provider usage bounds

- The optional OpenAI adapter accepts bounded observed input usage that differs
  from preflight, checking both against the unchanged provider-input and context
  limits. Output ceilings, usage consistency, source checks and no-retry behavior
  remain intact; this does not widen experiment budgets.
- A retained synthetic discrepancy is reproducible through offline HTTP replay.
  Its provider-side cause is unknown. The historical failed run stays failed;
  this transport repair is not evidence of better memory or answer quality.

## Unreleased — experimental checklist selection adapter capability

- The optional OpenAI adapter adds an explicit `selectChecklist` method using
  the existing selection model profile and bounded count/generation transport.
  Ordinary selection, core defaults, storage and MCP behavior remain unchanged.
- An evaluation-only wrapper compiles bounded question-linked proposals into
  the existing reference selection shape after checking raw output tokens.
  This is an integration capability, not evidence of better recall or answers.
- Existing experiment guards do not authorize this new method. A separately
  scoped immutable capability and frozen comparison are still required before
  paid evaluation; no package release or deployment is included.

## Unreleased — explicit keyless source snapshot over MCP

- Local stdio `--source-snapshot current-admitted-v1` adds `read_memory_sources`,
  bound to the startup namespace and delegated to the unchanged shared core.
- Keyless opted-in startup uses the optional adapter's existing local tokenizer
  through `countOpenAITokens`; default keyless startup and syntax checks do not
  load it. No provider calls, fake keys, relevance fallback or generation.
- Reads expose the entire bounded current-admitted source set, potentially
  including unrelated content. Core envelope budgets exclude MCP framing and
  host prompts; semantic fidelity and previous answer failures are unchanged.

## Unreleased — bounded complete admitted-source snapshot

- Embedded `sourceSnapshot` can explicitly return all current admitted sources
  in a small authorized read set without relevance filtering or generation calls.
  A local exact token counter is required; defaults remain unchanged.
- Whole-response memory, token and byte limits fail without partial content or
  fallback. A final atomic reread rejects concurrent memory or source changes.
- Sources may be unrelated to the task; complete admitted coverage does not
  establish truth, current applicability or downstream answer fidelity. No MCP
  tool, new storage schema, provider request or telemetry is introduced.

## Unreleased — explicit staged evidence over MCP

- Local stdio hosts can explicitly opt into bounded source staging with
  `--capture-evidence staged-v1` and source-bound-v2 capture. Defaults remain off.
- Independent `--capture-evidence-access staged-v1` exposes keyless inspect and
  discard tools without enabling new retention or model work. Tools remain
  bound to the startup namespace; failed sources never become ordinary recall.
- Help and tool descriptions explain event closure and namespace-wide staged
  clearing on successful correction/forgetting, including after disabling
  retention. This is not automatic capture, retry, promotion or secure erasure.

## Unreleased — opt-in staged capture evidence

- Embedded source-bound-v2 capture can explicitly retain a bounded source view
  before interpretation. Failed captures remain inspectable without becoming
  searchable memories or automatically retrying. Defaults and MCP are unchanged.
- Discard fences that event's unfinished admission. Successful correction or
  forgetting conservatively clears all staged sources in the exact namespace
  and prevents old event replays, including through the legacy facade.
- Database v13 adds staging and clock metadata; stop older connections before
  upgrading. Payload quotas and logical expiry do not imply secure erasure or a
  bound on all database metadata. See `docs/staged-capture-evidence.md`.

## Fix — candidate qualification transport mapping

- The optional OpenAI adapter now requests one required named response field per
  source-bound-v2 candidate item and validates it before restoring the existing
  core array contract. Duplicate/missing item mappings are not repaired or
  admitted. No new dependency, model call, retry or storage format. Semantic
  support remains unassessed; the failed longer-history experiment is preserved.

## Hermes — opt-in source recall preference

- Native Cairn profiles can select `recall_context: source-evidence` so query-only
  recall returns original submitted receipts without generated interpretations.
  Explicit tool arguments override the preference; existing profiles and MCP
  defaults are unchanged. Scripted host integration is not semantic certification.

## Evaluation — longer captured source history

- Add a bounded, source-first diagnostic separating capture loss, MOC versus
  lexical receipt coverage and downstream answer outcomes over a frozen longer
  history. Partial recall remains scored even when answer policy abstains.
  Offline orchestration only; see `docs/long-source-history.md` for the live gate.

## Evaluation — installed source-to-answer delivery

- Join actual cold installed MCP source recall to a bounded, injected answer
  consumer; preserve original provenance, reject partial/wrong-context inputs,
  and never treat completion as verified truth. Scripted installed regression
  only, not named-host or real-model quality evidence. See `docs/installed-source-answer-delivery.md`.

## Evidence — downstream source answer utility

- Preserve sixteen real-model answers: twelve useful source-supported responses
  and four appropriate no-memory abstentions, with detail omissions retained.
  No demonstrated advantage from adding basis interpretations or from MOC over
  lexical sources in these four development cases. See `docs/source-answer-utility.md`.

## Evidence — installed source-loop controls

- Preserve four real capture/restart/MOC-recall cases and twelve basis controls.
  Required sources survived, but new-reason omissions and one role-contract
  rejection remain. No answer-accuracy or general reliability claim.
  See `docs/source-loop-results.md` for all outcomes and the downstream utility gate.

## Evaluation — capture-to-basis loss controls

- Add an offline diagnostic driver for actual capture/restart/MOC recall and
  basis interpretation, with lexical and all-captured-source controls. Preserve
  missing evidence and wrong-but-accepted proposals without claiming quality.
  See `docs/source-loop-controls.md`; paid installed validation remains pending.

## Evidence — source-addressed development ablation

- Preserve all 48 real-model installed-core arms: structural completion was
  16/24 original versus 18/24 addressed, not an accuracy result. Exact ranges
  coexist with accepted semantic regressions; no default promotion.
  See `docs/source-addressed-ablation-results.md` for all-case review and limits.

## Unreleased — experimental source-addressed basis review

- Add an opt-in mode selecting core-enumerated source ranges instead of
  reproducing quote text; repeated occurrences keep distinct exact anchors.
- Explicit premise-update units can both challenge an old reason and support
  a recorded new choice. Original modes and all resource/trust bounds remain
  unchanged. No semantic improvement, state mutation or default promotion claimed.

## Evidence — source-context development ablation

- Preserve all 48 real-model installed-core arms, including 25 rejected outputs.
  Added context citations did not improve mechanical completion; semantic errors
  remain in accepted proposals. No default promotion or reliability claim.
  See `docs/source-context-ablation-results.md` for evidence and next design tests.

## Unreleased — opt-in source-context basis proposals

- Embedded decision-basis review can attach exact receipt-bound subject,
  applicability, scope and commitment citations to each proposed unit.
  Unknown context stays null; citations remain unverified interpretations.
- Preserve default behavior, resource limits and read-only lifecycle. No
  automatic state changes, new model grant, MCP tool or quality claim.

## Unreleased — decision-chain validation for source-basis challenges

- Reject a current-basis challenge unless its premise also supports a decision
  in the same proposal. Preserve whole-output rejection, source data and all
  existing bounds; never manufacture adoption or repair the graph.
- Structural chains do not prove semantic correctness or resolve time/scope
  errors. No model default, persistence or migration changes.

## Evidence — source-basis comparison v1

- Preserve all48 real-model installed-core arms, including five rejected outputs
  and accepted semantic mistakes. Exact quote/type checks are not entailment.
- Source-bound units isolate affected reasons in selected cases, but attribution,
  temporal scope and reaffirmation errors remain. No default promotion.
  See `docs/source-basis-comparison-results.md`.

## Unreleased — bounded source-basis comparison preparation

- Separate basis-only experiment capability and parent session keep every old
  grant unchanged. A closed comparison attempt permits relate/reviewBasis with
  three fixed models, capped at 96 HTTP / US$2.048 inside the aggregate ledger.
- Offline safety checks are not semantic evidence; no paid run, automatic grant,
  default promotion or publication. See `docs/source-basis-comparison.md`.

## Unreleased — experimental source-bound decision-basis review

- Embedded callers can inspect exact quoted decision, premise and update units
  without persisting model proposals or changing recorded decisions/history.
- Typed links distinguish support from challenges to current applicability;
  roles and semantics remain unverified. Independent basis model control and
  installed prompt are opt-in; old paid guards deny the new method.
  See `docs/source-basis-review.md` for boundaries and missing quality evidence.

## Evidence — rationale model control v1

- Preserve 48 real-model installed-core arms comparing baseline, Luna and Sol
  within source-only and claim-focus modes, including remaining failures.
- Model capacity helps selected cases but does not resolve whole-memory premise
  ambiguity or establish full-loop reliability. No default model is promoted.
  See `docs/rationale-model-control-results.md`.

## Unreleased — fixed rationale-model comparison attempt

- Add a relation-only parent session and a closed 96-HTTP / US$2.048 local
  comparison cap inside the existing ledger. Existing attempt limits remain.
- No operator, paid run, automatic grant or model-quality claim is included.

## Unreleased — isolated rationale-model experiment guard

- Add a separately bound, relation-only experimental capability for baseline,
  Luna and Sol. Existing grants, defaults and aggregate ledger remain unchanged.
- Fixed per-HTTP reservations include count calls; no live run is initiated.
  See `docs/rationale-model-guard.md` for the separate operator prerequisites.

## Unreleased — independent rationale model controls

- Embedded OpenAI adapters can explicitly select Luna or Sol for relate alone,
  independently of extraction. Existing baseline and MCP defaults remain.
- No semantic success, live guard grant or automatic upgrade is implied.
  See `docs/rationale-model-controls.md` for bounded framing and cost estimates.

## Evidence — claim-focus ablation v1

- Preserve all 16 installed-core real-model arms. Unverified focus did not reliably
  repair endpoint identity, direction or scope; semantic gate not passed.
- Mechanical persistence succeeded but is not semantic accuracy. No promotion to
  automatic capture defaults. See `docs/claim-focus-ablation-results.md`.

## Unreleased — experimental rationale claim focus

- Embedded review may opt into unverified stored-content focus alongside complete
  receipts to distinguish claims sharing a source. Exact focus participates in
  existing snapshot, freshness and budget bounds; source-only defaults remain.
- This is an input-information ablation, not demonstrated semantic improvement.
  Automatic capture/MCP defaults are unchanged. See `docs/rationale-claim-focus.md`.

## Evidence — source-selection ablation v1

- Preserve all 16 one-shot installed MCP arms. Source scan recovered three
  substantive updates excluded by baseline selection; one additional source
  was ranking-dependent suggestion provenance. No irrelevant sources returned.
- Manual oracle ingestion and eight synthetic pairs do not establish answer
  accuracy or rationale quality. Default recall is unchanged and the rationale
  semantic gate remains failed. See `docs/source-scan-ablation-results.md`.

## Unreleased — bounded source-selection experiment

- Freeze eight synthetic oracle-ingested cases and a one-shot installed MCP
  comparison of label-prefilter and source-scan recall, with separate source
  coverage/irrelevance evidence and a narrow 64-HTTP/US$0.32 attempt cap.
- Offline preparation only; no live improvement claim. Existing grants, older
  attempt caps and product defaults remain unchanged. See
  `docs/source-scan-ablation.md`.

## Unreleased — opt-in bounded source-first selection

- Offer a source-context recall mode that skips label prefiltering only for a
  complete small MOC within existing candidate bounds. Larger maps keep the
  original path; default recall is unchanged. Actual strategy is reported.
- This may send more authorized source text to the ranker, with existing token
  limits unchanged. It is an architectural ablation, not a semantic-quality
  claim. See `docs/bounded-source-selection.md`.

## Evidence — rationale pilot v1

- Preserve the one-shot 16-arm real-provider installed MCP comparison with a
  source-linked public export. All mechanics completed; semantic gate failed:
  missed challenged reasons, ambiguous subject binding and one false-decision
  link remain. Expose proposals separately from returned graph projections.
- Record conservative/known/unknown costs and independent agent judgments without
  rerunning failures or changing product defaults. See `docs/rationale-pilot-results.md`.

## Unreleased — installed rationale comparison runner

- Freeze eight synthetic two-event cases and a separate evaluator-only rubric.
  Add a one-shot installed MCP baseline/rationale comparison with 16 retained
  arms, guarded transport, keyless cold inspection/replay and forgetting checks.
- No semantic score is implied by the scripted installed tests. Live execution
  and independent source-versus-output assessment follow verification and review.
  See `docs/plans/rationale-installed-pilot.md`.

## Unreleased — explicit incident-proposal inspection

- Add an optional keyless core/MCP inspection view for directly incoming and
  outgoing rationale proposals, including orphan challenges. These remain
  unassessed proposals; default decision context and recall are unchanged.
- Preserve existing namespace, revision, receipt and complete-result bounds.
  See `docs/rationale-inspection.md`. This is observability, not a semantic fix.

## Unreleased — bounded rationale experiment preparation

- Add a separate explicit baseline rationale-pipeline experiment capability,
  parent-only session and fixed 384-request/US$1.92 attempt limit within the
  existing shared ledger. Older grants remain unchanged and deny `relate`.
- Offline preparation only: no new live evidence or semantic-quality claim.
  See `docs/plans/rationale-experiment.md` for the remaining installed pilot.

## Unreleased — opt-in automatic rationale loop

- Add explicit source-bound-v2 capture rationale configuration, bounded current
  MOC candidate discovery and a post-classification proposed-rationale pass.
- Add baseline OpenAI `relate` adapter and source-linked `rationale-evidence`
  fetch/recall/MCP context under existing token bounds; configured MCP adds
  keyless rationale inspection. No automatic decision replacement.
- Capture reports independent rationale failures; duplicates do not retry this
  best-effort pass. No background-job recovery, new paid capability, hosted
  change or semantic-quality score. See `docs/automatic-rationale-loop.md`.

## Unreleased — embedded proposed rationale

- Add source-bound, model-proposed decision/premise/challenge links and keyless
  bounded inspection in the shared core; schema 12 invalidates links on source
  or revision changes. No decision replacement or truth/adoption assertion.
- This embedded slice requires an injected `relate` method. Automatic capture,
  real-provider/MCP integration and new semantic evidence are not delivered by
  this change. See `docs/source-backed-rationale.md`.

The private-hold language in historical entries records each stage's status at
the time. The minimum identifier fix was publicly delivered through PR #69 and
[GHSA-42p4-q4pr-vpwf](https://github.com/Cairn-ink/cairn-memory/security/advisories/GHSA-42p4-q4pr-vpwf)
on 2026-09-13. This integration does not publish a package or certify semantic
reliability.

## Candidate — native Hermes submitted capture

- Add explicit v2-only capture configuration to the native Hermes provider,
  using the installed MCP tool schema and shared engine. Preserve the five-tool
  default, keyless discovery, profile binding and inert transcript hooks.
- Limit dedicated-key forwarding to explicit capture/recall and give capture
  bounded longer deadlines. Timeout is not evidence of rollback; inspect and
  replay the same batch rather than automatically retrying a new one.

## Candidate — qualified installation settings

- Accept an explicit source-bound capture mode during preview installation and
  preserve it in the private startup receipt after a matching configuration check.
  Default installation remains five-tool and credentials remain separate.
- Document explicit submission, per-call source-only recall and inspection.
  Installed fake-provider tests verify the generated settings, not semantic
  accuracy, passive capture or named-client compatibility.

## Candidate — source evidence context

- Add opt-in source-only fetch/recall context: complete retained passages and
  submitted roles, without generated summaries or qualification labels in rank
  and returned memory context. Keep existing modes and counted budgets unchanged.
- Preserve the frozen eight-case real pilot: all ten records were recalled, but
  semantic errors included false adoption and lost uncertainty. Source-first
  usage does not repair selection gaps or prove truth or downstream answer quality.

## Candidate — fresh source-support experiment

- Add a separate eight-case installed capture/qualified-recall experiment with
  fixed source/query/rubric provenance, original capability reuse, per-phase
  limits and a 96-HTTP/US$0.48 conservative cap inside the existing phase budget.
- Keep prior experiments unchanged; preserve failed/empty/not-run outcomes and
  request-free cold inspection/replay. This operator is not a consumer feature,
  semantic score, general reliability claim or permission to publish a package.

## Private candidate — v2 interpretation guidance

- Clarify independent source-supported descriptors, proposal attribution and
  settled versus uncertain commitment in the v2 qualification prompt. Keep
  unknown values valid, preserve conditions, and provide a scoped example.
- No schema, authority, budget or legacy/v1 behavior changes. Offline contract
  verification is not measured semantic improvement; earlier pilot failures
  remain unchanged and public delivery is still held for security coordination.

## Private candidate — retained-source extraction

- Align v2 extractor input and selected receipts to the same canonical retained
  800-unit source windows. Preserve complete input digests and legacy/v1 paths.
  Report omitted source tails through retainedSourceWindow on v2 success/replay.
- Guide v2 source selection to retain antecedents with anaphoric responses.
  This is not an entailment validator or measured semantic improvement; omitted
  tails cannot supply claims, and old duplicates do not attest execution policy.

## Private candidate — canonical v2 description labels

- Compile v2 descriptive labels with declared NFKC normalization before unchanged
  strict S1 validation. Preserve raw/final limits, exact source anchors, nulls,
  enums and atomic failure; do not truncate, rewrite sources or infer identity.
- Retain the original failed pilot unchanged. This mechanical fix does not
  demonstrate semantic quality, complete antecedent selection or useful labels.

## Private candidate — source-qualified recall

- Carry opt-in complete source qualification through counted fetch, ranking and
  authoritative recall snapshots. Preserve legacy reads and budgets; never strip
  anchors to fit. Local MCP defaults this on with source-qualified capture.
- Retain the frozen six-case v2 pilot: five storage completions, one rejected
  case, incomplete semantic descriptors and one antecedent-provenance gap. This
  is not five semantic passes, general reliability, a release or disclosure clearance.

## Private candidate — explicit v2 qualification experiment

- Add a separate baseline-only candidate-qualification capability and narrowly
  routed session to the shared experiment accounting boundary. Preserve every
  old guard's method restrictions and immutable grants; no budget replenishment.
- Prepare one frozen six-case installed v2 experiment with a 36-request/US$0.18
  ceiling, source traces, finite diagnostics and request-free cold replay. Keep
  earlier failed pilots intact and distinguish structural storage from semantic
  quality. This entry does not claim the experiment passed or clear disclosure,
  release or deployment gates.

## Private candidate — source-candidate capture over MCP

- Accept explicit `--capture-qualification source-bound-v2` in the local MCP
  server and experiment launcher, reusing the existing capture/inspection tools
  and shared core. Preserve default/v1 behavior, mode-bound replay and caller
  authority limits. Configuration diagnostics report the chosen mode without
  opening storage or contacting providers.
- Installed fake-provider verification covers source selection, cold inspection,
  replay and mode conflicts. This is not semantic-quality evidence, a paid-method
  grant, publication or security-disclosure clearance.

## Private candidate — core-owned qualification evidence

- Add explicit core `source-bound-v2` and optional adapter `qualifyCandidates`,
  preserving v1, default capture and stored S1 qualifications. Core generates
  bounded Unicode-safe evidence windows, derives exact anchors and field
  coverage from selected references, and applies unchanged source validation.
  V2 matches admission's final receipt canonicalization at truncation boundaries.
- Keep qualified ordered updates unresolved without trusted identity. This is
  mechanical source linkage, not verified interpretation, adoption or currentness.
  MCP exposure and paid-method authorization remain separate, denied gates;
  no release, deployment or security-disclosure clearance is included.

## Private candidate — explicit qualification experiment capability

- Add an independent, baseline-only qualification capability to the existing
  request guard, preserving all three old deny-by-default constructors and
  accounting. Immutable authorization binds the settled existing ledger and
  is rechecked after request accessors before reservation.
- Prepare a narrowly routed qualification session and installed-MCP launcher
  integration for fake-HTTP verification. No real ledger/key access, paid pilot,
  budget replenishment or disclosure-hold clearance is included.

## Private candidate — explicit qualified capture over local MCP

- Opt-in `--capture-qualification source-bound-v1` exposes `capture_memory` for
  explicitly submitted batches through the same core. Keep default five tools,
  fixed namespace, keyless explicit writes and bounded source retention.
- Add keyless `inspect_memory.includeQualification` for ID inspection, preserving
  receipt pagination. Submitted roles and model labels remain unverified source
  claims, not human authentication, safe automatic updates or execution consent.
  No passive hooks, trusted bindings, retirement, paid calls or disclosure-hold
  clearance is included in this private delivery slice.

## Private candidate — automatic source qualification

- Add opt-in local `captureQualification: 'source-bound-v1'`: one bounded model
  batch describes extracted claims against exact persisted receipt excerpts.
  Validate and atomically store qualifications without automatic slot binding.
  Ordered capture preserves evidence with unresolved
  `qualification_requires_identity`, never legacy retirement in this mode.
  Mode-bound replay prevents reinterpreting legacy events as qualified. This is
  inspectable model provenance, not proven truth or automatic-update reliability.
  No paid calls, publication or disclosure-hold clearance is included.

## Private candidate — complete qualified transition sets

- Add local-only `transitionQualifiedSet` for 1–5 explicitly revision-guarded
  predecessors sharing one established slot with their replacement. Require full
  current-member coverage, revalidate all referenced sources, preflight existing
  history-edge capacity and retire atomically through the existing engine.
  Preserve the pair API and qualified retirement fences. This trusted-manual
  extension does not establish automatic memory-update reliability or clear the
  inherited private security disclosure hold.

## Private candidate — trusted-manual qualified transitions

- Add immutable server-generated claim slots and manual single-claim bindings,
  with atomic v10→v11 migration and empty-slot cleanup on correction/forget.
  Apply source-validated transitions between already-admitted qualified memories
  or retain both as unresolved; fence legacy retirement of qualified endpoints.
  Ordered capture preserves admission and replay when fenced. Unqualified legacy
  retirement and model interpretation remain explicitly unprotected. No public
  disclosure, release, deployment or model calls are part of this private slice.

## Private candidate — Unicode identifier integration (disclosure hold)

- Integrate the separately reviewed malformed-Unicode identifier guard with
  qualification storage, preserving both installed-core regression probes.
  Combined offline gates passed on Node 22.16 and 24, including 351 core tests
  and 16 artifact tests on each runtime; no model calls were made. Independent
  review of the frozen integrated commit remains required.
  This local integration does not release the SECURITY.md private coordination
  hold or authorize a public push, PR, disclosure, merge or deployment.

## Unreleased — bounded claim qualification storage

- Add optional trusted qualification to manual explicit/inferred admission, with
  immutable bounded labels, exact receipt anchors and opt-in core inspection.
  Preserve bindings across filing, receipt additions and historical retirement;
  clear them atomically on correction/forget. Conflicting qualified dedup fails.
  Upgrade SQLite v9 to v10 without legacy backfill. No automatic qualification,
  model/MCP exposure or retirement-rule change is included; provenance checks
  do not establish semantic truth or repair update-quality failures.

## Unreleased — current-memory candidate allowance

- Exclude retained history and tombstones from recall's 1,024-row candidate
  allowance using the existing current-memory partial index. Projection-rejected
  current rows still consume the allowance; current sentinels retain incomplete
  coverage. Bump the private candidate cursor policy to v2 and fail closed when
  the required index is missing. No new migration, public-map change or scoring
  change is included. Frozen v1 evidence remains unchanged; offline tests do not
  establish model-quality or latency improvements.

## Unreleased — bounded source-aware recall candidates

- For explicit `source-evidence` and `rationale-evidence` recall only, rank
  private navigation candidates by the maximum literal overlap of the generated
  body and first four stable-ID retained receipt excerpts. A strictly winning
  receipt supplies the existing 120-code-point query preview; body and receipt
  ties keep the body, and receipt ties keep the first stable ID.
- Keep the 1,024-memory scan, two select calls, page/token/reference limits,
  public maps, classification, default recall and automatic rationale discovery
  unchanged. Source cursors bind mode, policy and the four-receipt limit; existing
  epoch/revision/final-read fences cover later use. A fifth-receipt-only match
  remains a documented heuristic miss, not invented incomplete map coverage.
- Validate every bounded candidate receipt against its authoritative stored
  identity, memory binding, canonical excerpt and receipt key before it can reach
  selection; corrupted rows fail closed even when the selector would return empty.
- This widens opt-in selector exposure to bounded retained personal source text.
  Offline synthetic and local-tokenizer checks establish reachability and bounds,
  not semantic relevance, provider cost, latency or answer quality.

## Unreleased — bounded query-aware candidates

- Score current exact-namespace memory bodies by distinct literal query-token
  overlap before recall page packing, scanning at most 1,024 raw rows plus a
  sentinel. Preserve real placement refs, deduplicate multiparent memories and
  retain zero-overlap candidates. Private selection omits group headers; public
  maps, classification and model ports are unchanged. Scan-limited results keep
  incomplete coverage, and callback/final epoch checks also protect empty recall.
  These offline controls establish bounded reachability, not semantic quality.

## Unreleased — MOC architecture diagnostic

- Add a synthetic cold-store visibility diagnostic and corpus-wide SQLite FTS5
  baseline, retaining late-topic retrieval misses, Chinese/paraphrase lexical
  failures and the 101-unfiled-memory classification failure. Separate oracle
  visibility from semantic quality and provider cost; no runtime changes or paid
  calls accompany this evidence. See [the report](docs/evidence/moc-architecture.md).

## Unreleased — paired reconciliation evidence

- Retain one frozen old/new comparison on eight new bilingual synthetic cases,
  with per-claim, retirement, retrieval and answer review. Neither version meets
  the full frozen gate; retain invalid-output and wrong-retirement failures.
- Add a one-shot paired harness, private append-only evidence writer and a
  conservative additional request/spending cap over an existing campaign guard.
  No runtime tuning, paid retries, release, default-model change or new reliability
  claim accompanies this evidence.

## Unreleased — bounded classification catalog

- Classify placement against a MOC-only catalog, so unrelated unfiled memories
  and placement references cannot crowd out topics or prevent first-topic
  creation. Preserve namespace/revision checks and reject new topics when the
  topic catalog itself is incomplete. Public maps and recall are unchanged;
  this is an input-selection fix, not evidence of semantic classification quality.

## Unreleased — explicit MCP history inspection

- Add optional active/historical filters to the existing local `inspect_memory`
  listing mode. Keep the same five tools and no-key inspection path; document
  how to follow retained change evidence without inventing reasons or dates.

## Unreleased — explicit historical evidence view

- Add local `list({states})` filtering and opt-in `fetch({view: 'historical'})`
  for retained superseded evidence with source receipts and supersession metadata.
  Current recall/fetch defaults remain unchanged. This is not date-based temporal
  QA, full revision history, automatic motive inference or a new MCP surface.

## Unreleased — qualified reconciliation candidate

- Require explicit relation, value-change and adoption judgments in the
  experimental injected reconcile port. Only a consistent adopted replacement
  can retire prior memory; validated nonretiring judgments preserve it. Custom
  models must update nonempty outputs; old bare tuples fail closed. No database
  or hosted protocol change, and no new real-model reliability claim.

## Unreleased — ordered live evidence

- Retain one real-provider ordered-history, seven-case currentness and installed
  MCP lifecycle attempt with independent agent review. Explicit updates and the
  narrow installed lifecycle pass; reaffirming the current fact wrongly retires
  it in C6, so broader currentness acceptance remains failed. No runtime changes.

## Unreleased — well-formed local identifiers

- Reject malformed Unicode identifiers at the shared core boundary. Valid
  identifiers retain exact spelling; no normalization or migration of existing
  identifiers is performed. This candidate is held for private security
  coordination, not a published fix or a claim about hosted-service exposure.

## Model-backed evidence candidate

- Add an explicit shared-budget live experiment session, loopback host bridge,
  and value/pilot evidence workflow. Offline harness tests are not quality scores;
  live outcomes and limitations are reported separately.

## Local-memory introduction candidate

- Lead documentation with the local memory layer and pinned install walkthrough,
  clearly separate from the released hosted plugin and its privacy defaults.
- Retain source-support failure beside evidence claims and prepare a consent-based
  adoption experiment without publication, telemetry or promised stars.

All notable changes follow semantic versioning.

## Unreleased

- Export `normalizeBoundedText` and `normalizedTextLength` for bounded engine text, preserving existing validation and truncation behavior.

- Prepare an installed ordered-capture lifecycle gate with fresh MCP consumers,
  source-bound history, scoped correction/forgetting, isolation and explicit
  failure retention. Scripted installed tests are not real-model acceptance or
  autonomous host capture; prior evidence remains unchanged.

- Freeze a separate seven-case currentness diagnostic covering confirmed updates
  and non-update cases, with complete raw history and independent source,
  currentness, retention and recall labels. Scripted offline acceptance does not
  establish real-model quality or replace the original failed history audit.

- Prepare a separately versioned ordered-history diagnostic retaining complete
  raw history alongside an explicit current-only projection for the unchanged
  v1 scorer. Historical retirement requires separate independent review; frozen
  original failures and denominators remain intact. Offline harness checks are
  not real-model acceptance or a new semantic-quality score.

- Prepare a separate immutable reconciliation experiment authorization and an
  explicit combined request guard. Existing guards still reject reconciliation;
  only an owner-authorized operator may provision real campaign state. Offline
  tests do not grant permission, replenish budgets or establish model quality.

- Add opt-in local source-ordered capture reconciliation with inferred-authority
  preservation, atomic history/progress fencing, bounded unresolved outcomes and
  durable replay. Schema v9 retains content-free causal provenance; legacy
  captures and MCP input schemas are unchanged. Offline tests do not establish
  real-model quality, and existing paid guards do not authorize the new port.

- Add explicit revision-safe `core.supersede` with atomic replacement admission,
  preserved historical evidence and current-only recall/navigation. Schema v8
  separates history from forgetting; no automatic capture reconciliation or
  semantic-quality improvement is claimed by this storage foundation.

- Add an explicit Luna extraction-only experiment and an opt-in durable model
  authorization extension over the original shared experiment budget. Defaults,
  prompts and historical failed quality results remain unchanged. Offline support
  does not establish provider access or memory quality.

- Use bounded query-aware excerpts in recall's internal navigation to expose
  relevant words beyond a memory's prefix. Public map/classification, model calls,
  candidate membership and resource ceilings are unchanged. A frozen synthetic
  real-model follow-up repaired the observed misses; broad semantic quality is
  still not established.

- Version Hermes evaluation acceptance as v3: reject duplicate initial memories
  and no-op forgetting, preserve failed inspector state, and require semantic
  review separately. Retain v2 and publish bounded real-model loop evidence:
  18/18 product steps accepted, but the combined control gate did not pass.

- Add opt-in bounded failure collection to the installed Hermes experiment path,
  with finite content-free events, explicit collection limits and full allowlisted
  runtime source matching before traffic. No model policy or quality claim changes.

- Preserve bounded capture/classification failure causes in comparison and pilot
  summaries. Partial ingestion still fails; historical evidence and scores are
  unchanged, and no raw model or source content is added to diagnostics.

- Add optional content-free model failure diagnostics for trusted local callers.
  Stage/layer/reason events do not change operation results, record model text,
  relax validation or establish the cause of historical live failures.

- Correct the OpenAI preflight check to use the existing absolute 7,024-token
  provider-input ceiling, while retaining local 6,000 input /1,024 output limits.
  Dynamic schema overhead no longer rejects otherwise in-budget requests solely
  for exceeding local input +1,024; reservations and model defaults are unchanged.

- Add an opt-in experiment HTTP guard joining host completion and Cairn count/generation reservations in one persistent budget, with bounded fake-HTTP verification; live Hermes routing and paid approval remain separate gates.

- Add an offline persistent experiment reservation ledger shared across
  processes and restarts, with conservative no-refund accounting and fail-closed
  overrun handling. This does not yet guard live host/provider traffic.

- Add a first-value guide separating the verified no-key installation path from
  a pending real-model Hermes task, including profile identity/storage, separate
  model credentials, fresh-session evidence and paid-run prerequisites.
- Strengthen the installed walkthrough to compare Source Receipts across process
  restart, not only memory content. This changes diagnostic assertions, not the
  core, MCP protocol or model behavior.

- Refresh developer-preview introduction, demo and roadmap with the isolated
  installer and evidence boundaries. Keep scripted host integration, actual
  model probes and unverified human/production outcomes distinct; no promotion
  is published and no star/accuracy/savings claims are introduced.

- Verify pinned Hermes native-provider and general MCP routes through the actual
  AIAgent conversation loop with scripted completions and real installed tools.
  Cross-session receipts, revisions and forgetting are tested; real-model tool
  selection and semantic recall remain separate gates.

- Add `install:preview` to build and install into a new private directory with
  separate app/data paths and an installation receipt. Existing targets are
  rejected and failed partial installs are retained. No client settings, global
  tools, model calls or registry publication are involved.
- Document local MCP `--help` and non-mutating `--check-config` diagnostics:
  configured credentials are not a claim of verified model or database access.

- Include the shared model-profile module in the local archive and verify an
  installed adapter import. MCP retains its existing default; experimental
  extraction remains an explicit programmatic option.
- Add an opt-in third-party Hermes memory-provider preview over installed MCP,
  with profile-local explicit tools, CLI/primary context boundaries and no
  automatic capture. Pinned-host lifecycle tests do not establish semantic
  quality, full chat compatibility or upstream listing.

- Prepare pinned public package metadata explicitly before offline artifact
  installation; add a clean-cache CI regression. Dependency installation with
  `npm ci` alone does not warm the metadata required by nested shrinkwraps.
  Ordinary artifact tests remain offline; runtime/archive contents are unchanged.

- Add an inspected private local npm install artifact over the same source core
  and stdio host, with pinned production closure, upstream notices and actual
  installed lifecycle/restart/upgrade tests. No npm publication or named-client
  compatibility claim is included.

- Add a thin local stdio MCP source host over the same public core, with
  startup-bound namespaces and explicit remember/recall/inspect/correct/forget.
  Distribution, real-client matrix and remote connectors remain separate gates.
- Add an explicit experimental extraction-only model profile; retain GPT-4.1 mini
  as default and for classify/select/rank. Mixed-model guards reserve per-request
  integer costs before I/O and evaluation reports per-method identity. Offline
  tests establish routing/accounting, not improved extraction quality.

- Add an answer-blind three-arm LongMemEval comparison runner and separate
  evaluator-only scoring, with actual-core synthetic verification; no real-model
  or full-benchmark score is claimed.
- Add offline LongMemEval-S pilot preparation with pinned input integrity,
  separate model/evaluator artifacts, opaque case IDs and capture-size blocker
  reporting. This is not ingestion, a scored benchmark or a paid model run.

- Add source-mapped capture planning and injected sequential ingestion for
  prepared LongMemEval histories. Preserve raw turn reconstruction and expose
  normalization, blocking and partial outcomes; no scored or paid run is added.

- Retain the third frozen synthetic evaluation and independent labels: all
  repetitions completed, but two unsupported captured claims still fail the
  mandatory source-support gate despite 45/45 recall and relevance. Preserve
  prior failures; the prompt-only fix is not a general entailment guarantee.

- Add a frozen synthetic semantic/resource evaluation with three fresh-state
  repetitions, explicit unknown semantic judgments, safety checks and a shared
  paid-request reservation budget. This is not a human or competitor benchmark.

- Clarify extraction source fidelity: preserve relationships and qualifications,
  without invented entity types or stronger claims. Scripted regression tests
  verify prompt delivery and receipt/content preservation, not model entailment.
  Real-provider source-support acceptance remains a separate gate.

- Constrain optional OpenAI classification/recall references to their immutable
  request snapshot and clarify cold-start topic creation for clear subjects.
  Preserve genuinely unfiled outcomes, existing core authority checks and all
  token/framing limits. A two-fact real-provider filing probe passed; general
  semantic quality still requires the separate frozen evaluation.

- Add an explicitly opt-in, budget-guarded synthetic live-provider lifecycle
  runner with sanitized reports and offline safety tests. Ordinary tests/CI
  never make paid requests. General semantic quality and standalone MCP remain
  separate acceptance gates.

- Add an optional pinned OpenAI adapter with a real local tokenizer, provider
  count preflight, bounded transport and strict output schemas. Offline fixtures
  only: live provider acceptance and quality evaluation remain pending. Preserve
  narrow trusted adapter budget/output errors through the shared model port.

- Extend recall to two bounded root-map rounds and two receipt pages per
  candidate, with explicit incomplete coverage and the same final authoritative
  snapshot. Cap three model calls and 36 unique fetched memories; large combined
  evidence retains explicit context errors. Add a core operation/test inventory.

- Add bounded model-free index rebuild with persisted continuation, validated
  generation authority and atomic publication. Ordinary mutations maintain the
  active projection transactionally. Schema v7 retains existing data; no topic
  discovery, automatic cleanup or production migration is included.

- Add optional revision-bound contradiction hints to explicit/inferred admission,
  symmetric attributed inspection and atomic invalidation on memory revision
  changes. Schema v6 preserves existing state; bounded links do not claim
  semantic conflict detection or change the capture model output contract.

- Add `core.capture` with bounded injected extraction, trusted source binding,
  digest-bound replay and post-admission classification. No provider, passive
  hook, local MCP server, hosted migration or schema change is included.

- Add package 1a admission leases and atomic inferred-memory commits over the
  shared runtime, with fenced takeover, digest-bound replay, suppression and
  abandonment. Completed outcomes retain IDs/counts, never cached memory content.
  Upgrade v1/v3/v4 databases atomically to v5. This does not yet add extraction,
  automatic capture, conflict hints, a model provider or a local MCP server.

- Add S2c revision-safe fetch with receipt continuation and bounded recall over
  explicitly authorized namespaces. A final authoritative read prevents deleted
  or changed candidates from escaping after model work. Injected selector/ranker
  adapters share bounded-call enforcement with classification. Synthetic tests
  and a runnable mock demo verify controls, not semantic quality. No local MCP
  server or hosted migration is included; schema remains v4.

- Add S2b persisted L2/L1 MOC organization, guarded multi-membership placement,
  bounded maps and read-only classification through an injected model port.
  Corrections/deletions invalidate memberships and source-derived titles in the
  shared runtime. Upgrade v1/v3 data atomically to v4. Synthetic SQLite/mock tests
  and a runnable demo verify controls, not real-model classification quality.
  Semantic recall, a local MCP server and hosted migration remain separate work.

- Add the model-free S2a core contract over the existing SQLite store: explicit
  receipt batches, metadata/source pagination, stable source IDs, persistent
  namespace epochs and signed cursors shared with legacy mutations. Upgrade v1
  storage atomically to v3; unmerged draft-v2 databases remain unsupported.
  This is not yet the MOC/classification/recall engine or a local MCP service.

- Add a source-runnable local SQLite storage preview with atomic memory/receipt
  writes, exact owner/project isolation, deduplication, revision-checked correction,
  deletion suppression, lexical lookup, and real-file/concurrent-process tests.
  Core requires Node >=22.16; existing plugin Node 20 support remains unchanged.
  Model extraction and a local MCP/HTTP service are not part of this milestone.

- Apply local credential redaction to automatic recall queries before bounding
  their length to the protocol limit; skip empty queries.
- Atomically initialize persistent project and telemetry identities so concurrent
  first use cannot overwrite a key or create unstable project scopes.
- Add a persistent pause generation and conservative resume cursor boundary to
  prevent paused history from being backfilled by subsequent automatic capture.
- Replace age-only capture lock expiry with process ownership and guarded cleanup.
- Clarify that ordinary conversation text may contain pasted files or paths and
  explain the separate automatic recall processing path.

## 0.1.0 — 2026-09-05

- Initial Claude Code auto-capture and auto-recall plugin.
- Detached in-memory capture handoff that survives interactive and headless Claude Code teardown.
- Explicit MCP remember, recall, and forget connection.
- Local transcript allowlisting, credential redaction, and opaque project scope.
- Public compatibility schemas and privacy contract.
- Documented Codex connection through the hosted MCP memory tools.

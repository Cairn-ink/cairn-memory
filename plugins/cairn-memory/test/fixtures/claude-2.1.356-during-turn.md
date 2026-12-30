# What a person says during a turn, as Claude Code 2.1.356 writes it

`claude-2.1.356-during-turn.jsonl` holds recorded conversations of a real Claude
Code 2.1.356 in an empty home. A stand-in model asked the questions, and every
word is synthetic. `sessionId` names the case. Only the keys that tell the records
apart are kept; ids and paths are replaced.

| Case | What happened |
|---|---|
| `menu-one`, `menu-other`, `menu-several` | one option chosen; an answer typed instead; two questions at once, one with several choices |
| `menu-esc`, `plan-esc` | Escape: nothing chosen, nothing said |
| `plan-yes`, `plan-edit`, `plan-feedback`, `plan-change` | approved; edited and approved; approved with a remark; sent back with a reason |
| `hook-menu`, `hook-plan` | a hook from the settings answered, not the person. The text of the result is the same as if the person had |
| `between` | text typed while a tool was running |
| `vscode-menu`, `vscode-plan`, `vscode-between` | the same in the way an editor talks to Claude Code: `promptSource` is `sdk`, and text typed in between names no `origin` |
| `program-menu` | the same started by a program (`entrypoint` `sdk-ts`) |

Transcripts are an internal format of Claude Code. Another version can write them
differently; what is not known here is left out.

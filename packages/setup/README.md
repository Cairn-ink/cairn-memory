# @cairn-ink/memory

**Cairn.ink Memory** is Cairn.ink's AI memory toolkit for Claude Code and Codex, with
local MCP tools or cloud automatic memory.

[Cairn.ink](https://cairn.ink) ·
[npm package](https://www.npmjs.com/package/@cairn-ink/memory) ·
[GitHub repository](https://github.com/Cairn-ink/cairn-memory)

Requires Node ≥22.16 and the selected CLI on PATH. The installer itself has no
runtime dependencies.
Known issue: on Node.js 24.22.3, whose built-in SQLite is 3.54, some searches run slower, so recall can return fewer results when you have a lot of saved memory. Your saved data isn't affected. Node.js 22, or Node.js 24 up to 24.22.2, works as before. Setup uses the Node.js that ran it, so run setup again after you switch versions.

This README describes **installer 0.8.1**, which is not published yet (npm has 0.7.8); what changed in each release is in the [changelog](../../CHANGELOG.md). Claude Code can
recover a session if its start hook is cancelled or times out during a
permission check. The bundled local engine records interrupted starts
separately and preserves completed start records during recovery. When this
engine runs the capture hooks, a later save can recover an eligible start
attempt recorded by installer 0.6.10. When capture stays enabled, rerunning
setup keeps the existing hooks on their pinned engine.
New saves are usually searchable
within about 10 seconds, and Claude Code runs started by scripts or the Agent SDK
are no longer saved. Automatic saving works on macOS for Claude Code and Codex,
the Codex command-line tool from npm or Homebrew and the one inside the VS Code
extension. Setup itself looks for the command-line tool, so the extension alone is
not enough. The Codex inside the ChatGPT desktop app isn't supported yet. If you
use Codex on a Mac, rerun setup once to turn its automatic saving on. In local
mode, this works only if Codex was already connected. If only Claude Code was, run
`npx @cairn-ink/memory@latest setup --local --client codex` first, and then
`npx @cairn-ink/memory@latest setup --local`. If `status` already says
`Local cutover active`, a tool that you add now cannot save its conversations yet;
its memory tools work.
macOS shows a program's arguments as one line of text. When Cairn can't tell
from that line whether you or a program started Codex, it doesn't save the
conversation, and `status` says how many there were in the last 30 days. Automatic saving works
with Codex 0.167.0 and later, as long as Codex keeps what Cairn reads. If you
already use Codex with Cairn, in local or cloud mode, run setup again once: from
then on, a new Codex version no longer stops saving just because it is new.

`setup --local` now installs automatic Raw capture by default for each selected
tool. It saves conversation text from that tool's sessions on this computer as
plaintext in the same local store used by `cairn-local`, without a key or model
calls. The new engine has no file size limit. The previous engine saves up to
200,000,000 bytes of conversation text per person across both tools.

Outside a pending upgrade, turn saving off with `setup --local --no-capture`
or `config --local-capture off`. Both work after upgrading. Add `--client claude`
or `--client codex` to select one tool. Off keeps data and removes owned hooks.
Setup remembers your choice even after a configuration purge.
Without `--client`, this covers both tools, including tools you add later.
After you turn saving off for either tool, setup leaves the other tool as it is.
A tool already saving keeps saving. A new or returning tool waits for you to
turn saving on. If an upgrade is waiting for confirmation, Cairn tells you
when saving is not off yet and remembers your choice. Saving will be off
when the upgrade finishes. Text you type while saving is off is not saved
later. A message that is being saved when you turn saving off is finished. Any
other message not saved by then is not saved later.
With the previous engine, a conversation you branch is read from its beginning,
including text typed while saving was off.
If you chose off on first install, request saving with `setup --local --capture`
without `--client`, or answer `y` at the prompt. Otherwise, before upgrading,
you can use `config --local-capture on`. Once you turn saving off on the current
engine, you cannot turn it back on. Each tool shows the notice once per installation.

When setup turns saving on, it edits the tool's settings file (`settings.json` for Claude Code, `hooks.json` for Codex) and keeps a private copy in `~/.cairn-memory`, readable only by you. The copy includes any keys stored in that file. It stays after `uninstall --local`. `uninstall --local --purge-config` removes it.

Codex users must approve new hooks in `/hooks`. After a Codex update, saving goes
on while Cairn checks the new version. It stops only if Codex changed something
that Cairn reads; `status` says so, and running setup again updates Cairn.
If you first opted out and Codex is still awaiting verification when you opt in,
setup prepares capture without publishing hooks. Run `setup --local` again
and follow the upgrade instructions. Saving still requires a supported format.

Forgetting or correcting a memory hides the messages recorded within 30 minutes
before or after its save time, and in some cases the whole conversation. This can
include unrelated text and miss other conversations about the same subject. To remove a
conversation, use the commands below. A fork or resume of a hidden conversation stays hidden.
Codex forks aren't saved locally. On the new engine, if you copy a Claude Code
conversation with `claude --fork-session`, Cairn starts saving with your second
message in the copy, skipping the first message and its reply. New Claude Code sessions are captured from their first turn, including when
the transcript appears after session start.
Turning capture back on preserves those hiding fences.
After you turn saving back on, reopen any conversation you left open in
Claude Code. Codex resumes saving at your next prompt without reopening.

`uninstall --local` disables capture and removes its hooks and MCP registration,
keeping Raw. If uninstall keeps a capture identity, it also keeps the engine
version it uses. After a first-install opt-out, setup never restarts saving
without `--capture` or a `y` answer.
If uninstall disabled a prepared installation, setup cannot restart automatic
saving. Use `remember_memory` to save individual memories.
To inspect and remove one conversation:

```sh
npx @cairn-ink/memory raw list
npx @cairn-ink/memory raw list --client claude
npx @cairn-ink/memory raw delete <conversation-id>
npx @cairn-ink/memory raw delete <conversation-id> --yes
```

`raw list` shows ids, clients, time ranges, counts and hidden/fenced status,
never text; `--client claude|codex` filters the list. Delete accepts one explicit
id without wildcards. It previews counts, client and time range unless `--yes`
is given. An unknown id fails without changes. Both commands require an installed
local client and refuse cloud mode. They use the same store and namespace as MCP.

Deletion removes the conversation's Raw messages and index rows and its Episodes, and invalidates dependent Cards under the existing lineage rule. Confirmed authored Card bodies may remain stored. Re-sent copies (fork, resume or cursor reset) are not archived again. Extracted Memories are kept; use each Memory's own forget operation to remove it.

`raw delete <conversation-id> --yes` finishes in one command and shows progress
counts. The command retries automatically for up to about 10 minutes. If it stops before completion, run the same command again to continue.
While a large conversation is being deleted, saving in other sessions
pauses and catches up afterwards: about 11–15 seconds for a 10,000-message
conversation in the concurrent-saving workload described in the
[local Raw guide](../../docs/raw-local-journal.md).

Several sessions saving at once no longer stop one of them from saving. Default
reads keep the Raw excerpts they already validated when a read reaches its time
limit, marked partial, instead of dropping them.

**Search catches up after saving.** Each turn is saved to the local store as soon as it ends. From installer 0.6.8, Raw search indexes newly saved conversations first, so a new save is usually searchable within about 10 seconds (a long turn can take about half a minute, and a turn with very many messages up to about two minutes). Raw search builds its full index in the background while Cairn is running: allow about 15 minutes per 1,000 saved messages on a typical computer and up to about 20 minutes on a slower one; larger stores take less time per message (for 10,000, about 1.5 hours, or about 3 hours on a slower computer). After upgrading from 0.6.7, this first full indexing pass runs once more, so Raw search reports partial coverage for about as long as a first build. After each new saved message it re-checks the whole index (about 5 minutes per 1,000 saved messages), so while saves keep arriving the full pass may not finish until saving pauses; new saves are still indexed first. Times depend on how your conversations are shaped; many long turns take longer. Until a build or re-check finishes, Raw search still returns results but reports partial coverage. Until the first full pass has finished, conversations it hasn't reached yet may be missing from results. The coverage report marks such results as partial, but assistants using the memory tool see only the results, so an empty answer then doesn't mean nothing was saved. Memories, and conversations the index already covers, are not affected and stay searchable as before.

Check the setup output for each tool’s capture state. On the previous engine,
`status` reports capture. When it shows a Codex format qualification result,
that lookup uses cached evidence. Other checks may launch Codex. During and
after an upgrade, `status` may show only the upgrade summary.
With `--no-capture`, setup prints only the off capture status, without the
default-on notice or Codex hook-approval prompt. Before upgrading, `status`
reports capture as off after `--no-capture` or `config --local-capture off`
completes and asks you to retry an interrupted disable. After upgrading, check
the off command’s output for each tool. If the command says it recorded your choice but could not
finish, follow the retry instructions.

User-owned hardlinked transcript files are accepted, as on Linux.

Known limits in this release:
- When capture resumes after being turned off, Cairn reads up to the last 4 KiB of the conversation file, and for Codex up to the first 4 KiB to find its session header; some of those bytes may have been written while capture was off. They are used only to identify the session and check the file wasn't replaced, never saved or sent.
- On macOS, a process running as the same user or root can still redirect an open through precisely timed directory swaps during verification, without crossing a privilege boundary.
- While new turns keep arriving, each local MCP server that is indexing makes about one small index write per second and uses roughly 3% of one CPU core. Sessions on a shared server share that work. A shared server pauses indexing while no session is connected.
- Histories of about 50,000 messages or more may never finish indexing; search keeps reporting partial coverage for them.
- Searches served by a reader that doesn't run index maintenance itself, such as keyword-only searches when an embedding model is configured, can keep reporting partial coverage even after indexing has finished. Their results are still returned.
- With an OpenAI key, a recall request from you or your AI can still use the key while saving is paused. Turning off conversation saving stops saving only: the server keeps indexing your stored memories with the key. Registering the server with `--no-context-semantic` turns off search embeddings. Installs without a key send nothing.
- If Claude Code writes its MCP entry under a custom `CLAUDE_CONFIG_DIR`, local setup checks `~/.claude.json` and can stop because it can't verify the entry.
- When setting up automatic saving, local setup stops before connecting a tool if its configuration directory is a symbolic link. This applies to `~/.claude`, `~/.codex` and paths set through `CLAUDE_CONFIG_DIR` or `CODEX_HOME`.
- macOS with Node from Homebrew: setup records Node's versioned path, so rerun setup after `brew upgrade` updates Node.
- From 0.6.8, Claude Code runs started by scripts or the Agent SDK (for example `claude -p`) are not saved. Interactive sessions keep being saved as before. In 0.6.6 and 0.6.7, these runs are still saved; to keep them out of the store on those versions, run `npx @cairn-ink/memory config --local-capture off --client claude`. This also stops saving interactive Claude Code sessions until you run `npx @cairn-ink/memory config --local-capture on --client claude`.
- Deleting a conversation or forgetting a memory removes that text from Cairn's database at once, and it is never shown again; conversations a forget only hides stay saved until you delete them. Search never returns deleted text, but local search index files can keep word lists (and, with semantic search, vectors) from deleted items until background cleanup removes them. Cleanup runs only while Cairn is running, can take a while on a large store, and never covers index files for a search setup you no longer use. As with most databases, deleted text can also remain in unused file space until it is overwritten.
- Recall that asks for sources or reasons can be refused (`source_unavailable`) after you forget or correct a memory, until the other memories that came from a conversation it hid are corrected or forgotten. This needs a model key and is unchanged from 0.6.7; ordinary recall keeps working.
- The next two points are about the previous engine.
- After you forget something, the conversation it came from and any resumed or forked copy of it (for example `claude --resume`) are not saved from then on. Any conversation that tries to save a message dated within 30 minutes of the forgotten message is not saved from then on either, including one you start right after the forget. To resume saving, start a new conversation more than 30 minutes after the forgotten message was written.
- After any local forget, correct, conversation delete or Episode forget, conversations whose message times are unknown are hidden from Raw search, and a conversation that saves a message without a time is not saved from then on, including new conversations. Memories are kept. Claude Code and Codex normally record message times, so this only affects messages whose transcript entry has no timestamp.
- On the current engine, the conversation keeps being saved after you forget or correct a memory. The turn in which your assistant calls Cairn to do it is left out: your message, the answer, and everything in between. Cairn does not notice when you forget with a command in a terminal or when a subagent makes the call; such a turn is saved. What was saved before the call stays, for example when another hook made your assistant go on after its answer. An earlier turn that named the memory stays saved, for example the one in which your assistant first asked whether it should forget it, so a search of earlier conversations can still find it there. To remove it, delete that conversation. Messages recorded within 30 minutes of when that memory was saved stay hidden, and new messages in those 30 minutes are not saved. Messages without a recorded time are not hidden.
- On the current engine, turns that a script adds to one of your conversations (`claude -p --resume`, `codex exec resume`) are not saved. Older versions of Codex do not record who started a turn, so there they still are. If a turn of either kind was half saved when you upgraded from the previous engine, the rest of it is still saved.
- When capture resumes after being turned off, Cairn reads up to the last 4 KiB of the conversation file, and for Codex up to the first 4 KiB to find its session header; some of those bytes may have been written while capture was off. They are used only to identify the session and check the file wasn't replaced, never saved or sent.

Going back to 0.6.5: an **attested base-33 store with card lineage revision 1**
(physical 53, lineage 1) that 0.6.6 opened with Raw on is refused with
`unsupported_database`. Reinstall 0.6.6 to recover access. **Attested lineage-0
and ordinary local stores open in 0.6.5.** Captured Raw stays searchable, with
eligible excerpts readable through contextRead. Hidden conversations stay hidden
in both current and history Raw search because 0.6.5 enforces the existing
`raw_session_fences` rows. The new local tables remain intact and are ignored.
0.6.5 itself does not capture automatically, so its engine does not use the new
hide windows or fork fences for capture. Its setup leaves 0.6.6 hooks registered
with their retained engine; turn capture off with 0.6.6 before downgrading to
stop them.

已知問題：Node.js 24.22.3 內建的 SQLite 是 3.54，部分搜尋會變慢，記憶很多時，回想可能找到比較少的結果。已存的資料不受影響。Node.js 22，或 Node.js 24 的 24.22.2 以前版本，都跟以前一樣。安裝程式會用執行它的那個 Node.js，所以換版本後要重新跑一次安裝。

本說明對應**安裝器 0.8.1**，這一版還沒有發佈（npm 上是 0.7.8），各版的改動見 [Changelog](../../CHANGELOG.md)。Claude Code 的啟動 hook 如果在檢查權限時被取消或逾時，後續仍有機會恢復保存該對話。隨附的本機引擎會分開記錄中斷的啟動，並在恢復時保留已完成的啟動紀錄。擷取 hooks 使用這個引擎時，如果安裝器 0.6.10 留下的啟動中斷紀錄符合條件，後續保存時仍可用它恢復對話。若擷取維持開啟，重跑 setup 後，既有的 hooks 會繼續使用原本綁定的引擎。新存的內容通常約 10 秒內就搜得到，由腳本或
Agent SDK 啟動的 Claude Code 執行也不再被保存。在 macOS 上，Claude Code 和 Codex 都能自動保存對話：
npm 或 Homebrew 裝的 Codex 指令列工具，還有 VS Code 擴充功能裡的那一個都可以。
安裝時要找得到指令列工具，只裝擴充功能還不夠。ChatGPT 桌面 App 裡的 Codex 還不支援。在 Mac 上用 Codex 的人，請重新執行一次 setup，自動保存才會打開。
本機模式要原本就連了 Codex 才行。只連了 Claude Code 的人，請先執行
`npx @cairn-ink/memory@latest setup --local --client codex`，再執行
`npx @cairn-ink/memory@latest setup --local`。如果 `status` 已經顯示 `Local cutover active`，
現在才加的工具還不能自動保存對話，記憶工具可以用。
macOS 把程式的參數接成一行文字；從那一行分不清楚 Codex 是你開的還是程式自動開的，
Cairn 就不存那段對話，`status` 會說最近 30 天有幾段。
Codex CLI 0.167.0–0.180.0 已通過格式驗證，可以自動擷取；已經在 Cairn 使用
Codex 的人（本機或雲端模式）請重新執行 setup，以套用新的驗證。

`setup --local` 現在預設替所選工具安裝自動 Raw 擷取，把這台電腦上該工具的
對話文字，以明文存進 `cairn-local` 使用的同一份資料庫，不需要金鑰，也不
呼叫模型。新版引擎的本機資料庫沒有大小上限。舊版引擎每人最多可保存
200,000,000 位元組的對話文字，兩個工具合併計算。

沒有待完成的升級時，可用 `setup --local --no-capture` 或 `config --local-capture off`
關閉擷取。升級後也可以用這兩個指令。可加 `--client claude` 或 `--client codex` 指定工具。
關閉會移除安裝程式加入的 hooks，保留資料。清除設定後重裝仍會記住關閉偏好。
不加 `--client` 就會關閉兩個工具的對話儲存，之後才加入的工具也適用。
只要你關閉過其中一個工具的對話儲存，安裝程式就不會自行替另一個工具開啟。
原本正在儲存的工具會繼續儲存。新加入或重新連接的工具會等你開啟。
升級正在等待確認時，若還不能關閉，Cairn 會告訴你並記下選擇，升級完成後就會關閉。
關閉期間輸入的文字，之後不會補存。關閉當下正在存的那一則會存完，其他還沒存的也不會補存。
舊引擎例外：從一個對話分支出去時會從頭讀起，包括關閉期間打的字。
第一次安裝時若選擇關閉，請執行 `setup --local --capture`，不要加 `--client`，
或在提示時回答 `y`。其他情況，升級前可用 `config --local-capture on` 重新開啟。
在新版引擎上關閉後無法重新開啟。每個工具的安裝提示只顯示一次。

開啟對話儲存時，安裝程式會修改工具的設定檔（Claude Code 的 `settings.json`、Codex 的 `hooks.json`），並在 `~/.cairn-memory` 留一份只有你能讀的副本。設定檔裡如果有金鑰，副本裡也會有。`uninstall --local` 不會刪掉它，`uninstall --local --purge-config` 才會。

Codex 請到 `/hooks` 核准新增的 hooks。Codex 更新後，Cairn 會一邊檢查新版本，
一邊繼續保存。只有 Codex 改到 Cairn 會讀的部分才會停，`status` 會說明，
重跑一次 setup 就會更新 Cairn。第一次安裝時若選擇關閉，之後要求開啟時若 Codex 仍在等待格式驗證，
安裝程式只會準備擷取，不會寫入 hooks。請重跑 `setup --local` 並依照提示升級。
儲存對話仍需要支援的格式。

忘記或更正記憶時，也會隱藏記憶保存時間前後 30 分鐘內記錄的訊息，有時會隱藏整段對話。
這可能包含無關的內容，也可能漏掉其他談到相同主題的對話。要移除對話，請用 raw delete。
隱藏對話的分支或續接仍會保持隱藏。Codex 的分支對話不會保存在本機。
使用新版引擎時，用 `claude --fork-session` 複製 Claude Code 對話後，Cairn 會從你在副本中
傳送的第二則訊息開始保存，第一則訊息和回覆都不會保存。
Claude Code 新對話從第一輪開始保存，包含逐字稿在 session start 之後才建立的情況。
重新開啟擷取會保留這些隱藏規則。Claude Code 中一直開著的對話，要重開才會
繼續儲存。Codex 不用重開對話，從下一次提問開始儲存。

`uninstall --local` 會關閉擷取、移除 hooks 與 MCP 連接，保留 Raw。若有留存的擷取身分，
綁定的引擎也會一起保留。第一次安裝時若選擇關閉，重跑 setup 時若未指定 `--capture`，也未回答 `y`，就不會恢復擷取。
若解除安裝時停用了準備好的擷取安裝，就無法用 setup 重新開啟自動儲存。
請用 `remember_memory` 逐筆儲存記憶。要查看或移除一段對話：

```sh
npx @cairn-ink/memory raw list
npx @cairn-ink/memory raw list --client codex
npx @cairn-ink/memory raw delete <conversation-id>
npx @cairn-ink/memory raw delete <conversation-id> --yes
```

`raw list` 只列出 id、工具、時間範圍、數量與隱藏／封鎖狀態，不顯示文字；
可用 `--client claude|codex` 篩選。刪除時一次只能指定一個明確的 id，不能用
萬用字元。預設只預覽數量、工具與時間範圍，加上 `--yes` 才會刪除；未知 id
會報錯且不改動資料。這兩個指令需要已安裝的本機工具，雲端模式不能使用，
資料庫與命名空間都沿用 MCP 的設定。

刪除會移除該對話的 Raw 訊息與索引列、Episodes，並依既有來源關聯規則讓相依 Cards 的來源支持失效。已確認、由使用者撰寫的 Card 本文可能仍保留在資料庫。分支、續接或游標重設後重送的副本不會再次保存。從對話抽取的 Memories 會保留；若要移除，仍須各自執行 forget。

`raw delete <conversation-id> --yes` 會在一次執行中完成刪除，並顯示進度數量。
指令會自動重試，最長約 10 分鐘。若停止時尚未完成，請重跑同一個指令來繼續。
刪除大型對話時，
其他工作階段會暫停保存，完成後再補存；依[本機 Raw 指南](../../docs/raw-local-journal.md)
的同時保存情境，一段 10,000 則訊息的對話約會讓保存暫停 11–15 秒。

多個工作階段同時保存，不再導致其中一個停止保存。預設讀取到達時間上限時，
會保留已驗證的 Raw 片段並標示為 partial，不會把這些片段丟掉。

**保存後，搜尋需要時間追上。** 每一輪對話結束時就會存進本機資料庫。從安裝器 0.6.8 起，Raw 搜尋會優先為新保存的對話建索引，新保存的內容通常約 10 秒內就搜得到（很長的一輪可能要半分鐘左右，訊息非常多的一輪最多約兩分鐘）。Raw 搜尋會在 Cairn 執行時於背景建立完整索引：一般電腦每 1,000 則已保存訊息約需 15 分鐘，較慢的電腦最多約 20 分鐘；資料越多，每則花的時間越少（10,000 則在一般電腦約 1.5 小時，較慢的電腦約 3 小時）。從 0.6.7 升級後，這第一輪完整建索引會再跑一次，所以會有一段和首次建立差不多長的時間，Raw 搜尋回報 partial（部分涵蓋）。每保存一則新訊息，它會重新檢查整個索引（每 1,000 則約 5 分鐘），所以持續有新的保存時，完整索引可能要等保存停下來才跑得完；新保存的內容仍會優先建索引。實際時間取決於你的對話型態；長的回合越多，花的時間越久。建立或重新檢查完成之前，Raw 搜尋仍會回傳結果，但會回報 partial（部分涵蓋）。第一輪完整建索引完成之前，還沒處理到的對話可能不會出現在結果裡。涵蓋報告會把這類結果標為 partial，但透過記憶工具使用的助理只看得到結果本身，所以這段期間的空結果不代表沒有保存。Memories 與索引已涵蓋的對話不受影響，照常可以搜尋。

請從安裝輸出查看各工具的擷取狀態。使用舊引擎時，`status` 會顯示擷取狀態。
若有顯示 Codex 格式驗證結果，查詢會使用快取的驗證紀錄。其他檢查可能會啟動 Codex。
升級期間和升級後，`status` 可能只顯示升級摘要。
使用 `--no-capture` 時，設定只會顯示擷取已關閉，不再顯示預設開啟通知或
Codex 的 hooks 核准提示。升級前，執行 `--no-capture` 或
`config --local-capture off` 完成後，`status` 會顯示擷取已關閉。若作業中斷，
會提示再次執行關閉指令。升級後，請查看關閉指令對各工具顯示的結果。
如果指令顯示已記下選擇但尚未完成，請依提示重試。

和 Linux 一樣，使用者擁有的對話檔案可以是硬連結。

本版已知限制：
- 從關閉狀態恢復擷取時，Cairn 會讀取對話檔最後至多 4 KiB，Codex 還會讀取開頭至多 4 KiB 來找出 session 標頭；其中一部分可能是關閉期間寫入的。這些位元組只用來辨識 session、確認檔案沒有被替換，不會保存或送出。
- 在 macOS，同一使用者或 root 的程式仍可能在驗證期間精準切換目錄來重新導向開啟的檔案，但不會跨越權限邊界。
- 新一輪的對話內容持續存進來時，每個正在建索引的本機 MCP 伺服器大約每秒做一次小量寫入，約佔一個 CPU 核心的 3%。連到同一台背景伺服器的對話會共用索引工作。沒有對話連線時，共用伺服器會暫停建索引。
- 約 50,000 則訊息以上的歷史可能永遠建不完索引，搜尋會一直回報 partial。
- 由不自行維護索引的讀取端處理的搜尋（例如設定了 embedding 模型時的純關鍵字搜尋），即使索引已建完，也可能持續回報 partial；搜尋結果仍會照常回傳。
- 有設定 OpenAI 金鑰時，即使暫停保存，你或 AI 主動發出的回想請求仍可能用到金鑰。關閉對話保存只會停止保存，伺服器仍會用金鑰為已保存的記憶建立索引。用 `--no-context-semantic` 註冊伺服器會關閉搜尋用的 embedding。沒有設定金鑰的安裝不會送出任何內容。
- 如果 Claude Code 把 MCP 項目寫到自訂的 `CLAUDE_CONFIG_DIR`，本機安裝會檢查 `~/.claude.json`，可能因為無法確認該項目而停止。
- 設定自動保存時，如果工具的設定資料夾是符號連結，本機安裝會在連接工具前停止。這適用於 `~/.claude`、`~/.codex`，以及透過 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME` 指定的路徑。
- macOS 上用 Homebrew 安裝的 Node：設定會記下 Node 帶版本號的路徑，所以 `brew upgrade` 更新 Node 之後請重新執行 setup。
- 從 0.6.8 起，由腳本或 Agent SDK 啟動的 Claude Code 執行（例如 `claude -p`）不會被保存，互動對話仍照常保存。0.6.6 與 0.6.7 仍會保存這些執行；使用這兩個版本時，可以執行 `npx @cairn-ink/memory config --local-capture off --client claude`，避免它們存進來。這也會停止保存互動式 Claude Code 對話，直到你執行 `npx @cairn-ink/memory config --local-capture on --client claude`。
- 刪除對話或忘記記憶時，那段文字會立刻從 Cairn 的資料庫移除，之後不會再出現；只是因「忘記」而隱藏的對話仍然保存著，要刪除才會移除。搜尋不會回傳被刪除的文字，但本機搜尋索引檔可能還留著被刪內容的詞彙清單（開啟語意搜尋時還有向量），要等背景清理移除。清理只在 Cairn 執行時進行，資料多時可能要一段時間，而不再使用的搜尋設定留下的索引檔不會被清理。和多數資料庫一樣，刪掉的文字也可能留在檔案未使用的空間，直到被覆寫。
- 忘記或更正記憶之後，要求附上來源或理由的回想可能被拒絕（`source_unavailable`），直到被隱藏對話所產生的其他記憶都被更正或忘記為止。這需要設定模型金鑰，行為和 0.6.7 相同；一般回想照常可用。
- 下面兩點說的是前一版引擎。
- 忘記某些內容之後，它原本所在的對話，以及這個對話被接續或分支出的副本（例如 `claude --resume`），從那之後都不會被保存。任何對話只要有訊息的時間落在被忘記訊息前後 30 分鐘內，從那之後也不會被保存，包括忘記之後馬上開的新對話。要恢復保存，請在被忘記的那則訊息寫下 30 分鐘之後再開新對話。
- 在本機忘記、更正、刪除對話或忘記 Episode 之後，訊息時間不明的對話會從 Raw 搜尋中隱藏，而且從那之後，只要對話裡有沒有時間的訊息，整段對話就不會被保存，新對話也一樣。記憶會保留。Claude Code 和 Codex 平常都會記錄訊息時間，所以這只影響逐字稿裡沒有時間戳記的訊息。
- 在新版引擎上，你忘記或更正一則記憶以後，那段對話還是會繼續保存。AI 呼叫 Cairn 來做這件事的那一輪不會存：你說的話、AI 的回答和中間的過程都不存。你在終端機用指令忘記，或是由子代理去呼叫，Cairn 認不出來，那一輪還是會存。呼叫之前就已經存下的會留著，例如 AI 回答完了，又被別的 hook 要求繼續做。更早的一輪如果提到那則記憶，還是存著，例如 AI 先反問你要不要忘掉的那一輪，所以查以前的對話時，還是可能在那裡找到。要移除，請刪掉那段對話。那則記憶存下來的前後 30 分鐘內說過的話會隱藏起來，這段時間裡新說的話不會保存。沒有記錄時間的訊息不會被隱藏。
- 在新版引擎上，程式在你的對話裡加的那幾輪（例如 `claude -p --resume`、`codex exec resume`）不會存。舊版 Codex 沒有記錄是誰開始那一輪，所以在舊版還是會存。從前一版引擎升級的那一刻，如果這兩種的其中一輪剛好存到一半，剩下的部分還是會存。
- 從關閉狀態恢復擷取時，Cairn 會讀取對話檔最後至多 4 KiB，Codex 還會讀取開頭至多 4 KiB 來找出 session 標頭；其中一部分可能是關閉期間寫入的。這些位元組只用來辨識 session、確認檔案沒有被替換，不會保存或送出。

降回 0.6.5 時，若 0.6.6 已在開啟 Raw 的情況下開過
**經驗證的 base-33、card lineage revision 1 資料庫**（physical 53、lineage 1），
0.6.5 會以 `unsupported_database` 拒絕開啟；重裝 0.6.6 就能恢復存取。
**經驗證的 lineage-0 資料庫與一般本機資料庫，0.6.5 都能開啟。** 已保存的 Raw
仍可搜尋，符合讀取條件的片段也能透過 contextRead 閱讀。已隱藏的對話在
current 與 history 兩種 Raw 搜尋中都會保持隱藏，因為 0.6.5 仍會遵守既有的
`raw_session_fences` 記錄。新增的本機資料表會完整保留，0.6.5 不會使用它們。
0.6.5 本身不會自動擷取，因此它的引擎不會在擷取時使用新的隱藏時間窗與
分支封鎖規則。它的 setup 會保留 0.6.6 的 hooks，繼續使用原本保留的引擎；
若要停止它們，請先用 0.6.6 關閉擷取再降版。

## Setup / 安裝

```sh
npx @cairn-ink/memory@latest setup
# Or run this checkout directly / 或直接執行這份原始碼
node packages/setup/bin/memory.mjs setup
```

On a fresh interactive install, setup asks once where memory should live:
**1. Local** keeps data on this computer, free and usable offline after
installation, without sync across computers; **2. Cloud** shares memory across
computers and tools with cairn.ink sign-in. Existing cloud users keep their
flow without a new question.
Use `setup --local` or `setup --cloud` to choose directly. A fresh
non-interactive run without either flag writes nothing and prints both rerun
commands.

第一次互動安裝會先問一次記憶要存在哪裡：**1. 本機**把資料留在這台電腦，
免費、安裝後可離線使用，無法跨電腦同步；**2. 雲端**透過 cairn.ink 登入，
跨電腦和工具共用記憶。既有雲端使用者維持原流程，不會多問一次。
也可以用 `setup --local` 或 `setup --cloud` 直接選擇；第一次在非互動終端機
執行時，若沒選模式，不會寫入設定，會顯示兩個重跑指令。

## Local mode / 本機模式

```sh
npx @cairn-ink/memory@latest setup --local
npx @cairn-ink/memory status
npx @cairn-ink/memory status --verbose
npx @cairn-ink/memory uninstall --local
# Non-interactive confirmation / 非互動確認
npx @cairn-ink/memory uninstall --local --yes
```

No Cairn account or sign-in is needed. Local mode uses one private root,
`~/.cairn-memory`, or an absolute `CAIRN_MEMORY_HOME`. It keeps the installation
record in `installation.json`,
engine generations and the npm cache in `engine/`, and the initial store by default
in `data/memory.sqlite`. After the upgrade, the active store is a
`cairn-capture-*.sqlite` file in the same directory. Back up that file.
After upgrading, `data/memory.sqlite` only marks the previous store as retired.
Initial engine dependency
installation needs npm registry access unless its cache is already populated.
Setup registers a `cairn-local` stdio MCP server through each client's own CLI:
user scope for Claude Code, and `$CODEX_HOME/config.toml` (default `~/.codex`)
for Codex. Both use the same database and owner, with an absolute Node path.
Restart the tools after setup. If Node moves, rerun `setup --local`.
Capture stays off if you turned it off.

When the local engine supports Document Cards, keyless capture creates lexical
cards without amendments or card embeddings.

On Linux and macOS, a fresh `setup --local` normally upgrades the previous
engine to the current engine in one run. Automatic confirmation requires an
empty default store created by this run, automatic registration and working
capture.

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

A fresh `setup --local --no-capture` keeps the previous engine and creates no
database. Setup remembers the opt-out even after uninstall. To opt in,
run `setup --local --capture` without `--client` or answer `y` when prompted.
With an unopened default store and working capture, setup can upgrade and
start saving on the current engine in that run. If preparation fails, request
saving again explicitly. Once capture is prepared, plain `setup --local`
can verify the upgrade. Follow the confirmation instructions to switch engines.
During a pending upgrade, `--capture` is refused.

Third-party MCP hosts can run `node <root>/core-local.mjs` after activation.
With no arguments, the launcher supplies this installation’s active database,
owner and optional project. If you supply any arguments, it passes them through
unchanged. Claude Code and Codex continue to use the registered engine paths.

Existing older installations use two steps.
On Linux and macOS, rerun local setup to verify a supported legacy installation
for cutover. Use `cairn-memory local-cutover --activate` to verify it explicitly.
`cairn-memory local-cutover --confirm` switches the registered clients and
removes the previous store, migration backup and legacy search indexes.
Before confirmation, `cairn-memory local-cutover --abort` restores legacy service.

Known issue: if cutover confirmation is interrupted just as it takes the Codex
configuration lock, it can leave an empty Codex lock file, and later setup runs
refuse until you remove it. This applies on Linux and macOS. Make sure no other
Cairn setup is running, run the `rm` command that setup prints, then run
`setup --local` again.

On Linux, eligible sessions from the same installation share a background
server. The first session starts it, and it exits about 30 seconds after the
last one closes. Sessions with different server environments, such as a different `PATH`, use separate
servers. On macOS and other platforms, or for stores under `/mnt/` or on
network filesystems, each session starts its own server. If the shared server
can't start, the session automatically starts its own server.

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

本機模式不需要 Cairn 帳號或登入，共用一個私有目錄，預設為
`~/.cairn-memory`，也可用絕對路徑的 `CAIRN_MEMORY_HOME` 指定。
`installation.json` 保存安裝紀錄，`engine/` 放引擎
版本與 npm 快取，初始資料庫預設為 `data/memory.sqlite`。
升級後請備份同一目錄下的 `cairn-capture-*.sqlite`。
這時 `data/memory.sqlite` 只用來標記舊資料庫已停用。
第一次安裝引擎相依套件需要連到 npm registry，除非快取已備妥。
安裝器透過各工具的 CLI 註冊 `cairn-local` stdio MCP server：Claude Code
使用 user scope，Codex 使用 `$CODEX_HOME/config.toml`，預設在 `~/.codex`。
兩個工具共用資料庫與 owner，並使用 Node 的絕對路徑。安裝後請重開工具；
Node 路徑變動時，重跑 `setup --local`，已關閉的擷取會維持關閉。

在 Linux 和 macOS 上，全新執行 `setup --local` 通常一次就能從舊版引擎升級到新版。
只有這次安裝建立的預設資料庫仍為空白、工具已自動註冊且擷取正常時，才會自動確認升級。

在 `setup` 選擇「本機」和執行 `setup --local` 的流程相同。
全新安裝時，如果指定 `--no-capture` 或 `--client`、用 `--db` 指向外部資料庫、
需要手動註冊、擷取受阻或升級失敗，就會繼續使用舊引擎。第一次安裝中斷或失敗，
或 Codex 仍在等待格式驗證時，也可能繼續使用舊引擎。第一次安裝失敗後，若移除再重裝，
且未指定 `--capture` 或 `--no-capture`，也未回答 `y`，會繼續使用舊引擎。若曾選擇關閉對話儲存，
之後有工具沒有開啟成功，那個工具重裝時仍會維持關閉。
只要舊引擎看得到 `OPENAI_API_KEY`，無論有沒有記錄同意，都可能把記憶和搜尋文字
傳給 OpenAI。`recall_memory` 也可能送出它挑選的文字。

全新執行 `setup --local --no-capture` 會保留舊版引擎，不會建立資料庫。
移除後重裝時，若未指定 `--capture`，也未回答 `y`，就會維持關閉。要開啟請執行 `setup --local --capture`，
不要加 `--client`，或在詢問時回答 `y`。若預設資料庫尚未建立且擷取正常，
安裝程式可以在這次升級並開始用新版引擎儲存對話。若準備失敗，請再次明確要求開啟。
擷取準備完成後，執行 `setup --local` 可驗證升級，再依提示確認切換引擎。
升級尚未完成時不接受 `--capture`。

啟用後，第三方 MCP 工具可執行 `node <root>/core-local.mjs`。
不帶參數時，啟動程式會自動填入這份安裝正在使用的資料庫、owner 和已設定的專案。
只要有帶參數，就會原樣傳給引擎。Claude Code 和 Codex 仍使用註冊時指定的引擎路徑。

既有的舊版安裝分兩步升級。先重新執行 `setup --local` 驗證，再執行
`cairn-memory local-cutover --confirm` 切換工具並移除舊資料庫、移轉備份與舊搜尋索引。
確認前可執行 `cairn-memory local-cutover --abort` 回到舊版。

Linux 上使用同一份安裝且符合條件的對話會共用一個背景伺服器。第一個對話會啟動它，最後一個對話
關閉約 30 秒後，伺服器就會結束。伺服器使用的環境設定不同（例如 `PATH` 不同）
時，對話會各自連到不同的伺服器。macOS 等其他平台，以及把資料庫放在 `/mnt/`
底下或網路檔案系統時，每個對話會各自啟動一個伺服器。共用伺服器如果無法啟動，
對話會自動啟動自己的伺服器。

安裝器 0.6.12 支援 `npx @cairn-ink/memory daemon status --local`，可查看這份本機安裝的資料庫所用的共用伺服器。已安裝的引擎需要支援共用伺服器。在 Linux 上，指令會以 JSON 回傳已登記伺服器的資料庫短 ID、執行狀態、引擎 build，以及最近回報的對話數（如果有回報）。還沒有伺服器登記紀錄的端點可能顯示為 `endpoint_uncertain`。`npx @cairn-ink/memory daemon stop --local` 會向這個資料庫已驗證且仍在執行的伺服器送出 SIGTERM，最多等五秒，再針對已送出訊號的伺服器回報 `stopped` 和 `still_running`。請等對話閒置再執行。進行中的呼叫即使已經寫入資料，也可能收到 `daemon_outcome_unknown`。在其他平台，如果已安裝的引擎支援這兩個指令，兩個指令都會印出 `daemon_platform`。

**Local mode captures Raw automatically by default on supported platforms.** Use the explicit MCP tools:
`remember_memory`, `recall_memory`, `inspect_memory`, `correct_memory`,
`forget_memory`, alongside the default dated contextRead tools
`find_memory_candidates`, `fetch_memory_candidate_evidence`, and
`read_memory_context`. Automatic hooks fill Raw without a model; setup does not register `capture_memory`. Saving, inspecting, correcting and forgetting
need no model key. Semantic recall needs a model key; without one it reports
`model_not_configured`. With `OPENAI_API_KEY` available to the Cairn MCP server, memories and search text
go to OpenAI for semantic search, up to an estimated US$1 per day per running Cairn server. Sessions
that use the same background server share its budget. Saved
conversations are sent only if you opt in with `--raw-semantic` (or explicitly
configure `--context-embedder`). To keep everything on this computer, don't give
the server a key. `--no-context-semantic` only turns off embeddings; with a key,
recall and other model features still send memory text to OpenAI.
Local storage does not mean all processing is offline. Setup sends no user data;
it reads the Claude registration configuration file `~/.claude.json` with a
4 MiB bound and extracts only `type`/`command`/`args` from the named `cairn` and
`cairn-local` MCP registrations. It does not access credential stores or use
authentication fields. Unrelated entries and file contents are never printed.

**本機模式在支援的平台預設自動保存 Raw。** 可明確呼叫 `remember_memory`、
`recall_memory`、`inspect_memory`、`correct_memory`、`forget_memory`，
也可使用預設開啟、附日期的 contextRead 工具 `find_memory_candidates`、
`fetch_memory_candidate_evidence`、`read_memory_context`。自動 hooks 不需要模型就能保存 Raw，setup 不會註冊 `capture_memory`。
保存、查看、更正與遺忘不需要模型金鑰；語意回想需要模型金鑰，
沒有時回報 `model_not_configured`。若 Cairn MCP server 的環境有 `OPENAI_API_KEY`，語意搜尋會把記憶與搜尋文字
傳給 OpenAI，每個執行中的 Cairn server 每天預估上限約 US$1。連到同一個背景伺服器
的對話共用這份預算。已保存的對話只有在你用
`--raw-semantic`（或明確設定 `--context-embedder`）啟用後才會傳送。
要讓所有資料都留在這台電腦，請不要提供金鑰給 server。`--no-context-semantic` 只會關閉
embeddings；有金鑰時，回想和其他模型功能仍會把記憶文字傳給 OpenAI。
本機儲存不代表所有處理都離線。安裝器不會傳送你的資料；它會讀取上限 4 MiB 的 Claude 註冊設定檔
`~/.claude.json`，只取出 `cairn`、`cairn-local` MCP 項目的
`type`／`command`／`args`，不存取憑證儲存區，也不使用驗證欄位。
無關項目與檔案內容不會印出。

When both tools share the database, `storage_busy` is a retryable transient
result. Retry the operation. Before upgrading, `status` runs a read-only check
and shows registration, engine and Node details, each tool's capture state and
reason, and the shared limit on saved conversation text.
It does not test a live connection. `--verbose` adds private paths,
owner, engine ID and retained failed installations. After upgrading, `status`
reports the upgrade state and available diagnostics. Uninstall disables capture, removes hooks and detaches
selected registrations. **Memory data is kept**, along with any retained capture
identity and its pinned runtime. On Linux, an uninstall that removes the engine
first asks the store's running shared servers to stop. The stop request is best
effort, and uninstall proceeds regardless of the outcome.
`--client claude|codex` limits registration or detachment, not conflict
detection.
After detaching all tools, `uninstall --local --purge-config` removes the
descriptor, `.npmrc` and any legacy upgrade record. On an upgraded installation,
it also removes the upgrade records, including card-embedding consent, and the
retired marker at the old database path. A request already in flight may finish.
Cairn lists the kept store (including Raw), its `-wal` and `-shm` files if present,
each upgrade backup under `backups/` and any `.retained-capture-<attempt>`
directory. Backups can contain plaintext you later deleted or forgot. The
private directory keeps capture identities, keys, cursors and usage records.
Each purge can leave another copy. A private `purged.json` records the kept paths.
Until you reinstall, `status` and `uninstall --local` list them again.
The next `setup --local` starts fresh and refuses the kept store as `--db`.
Deleting the kept files does not make their paths available for reuse.
The next upgrade with a provider key asks again for card-embedding consent.
If interrupted, rerun `uninstall --local --yes --purge-config` to finish.
Omit `--client` when purging or uninstalling a pending setup.

兩個工具共用資料庫時，`storage_busy` 是暫時忙碌，請重試該操作，不能當成
沒有記憶。升級前，`status` 會以唯讀方式檢查註冊、引擎與 Node 狀態，顯示各工具的擷取狀態、
原因和兩個工具共用的對話文字儲存上限，不測試實際連線。`--verbose`
會多顯示私有路徑、owner、引擎 ID 與保留的失敗安裝。升級後，`status`
會顯示升級狀態與可用的診斷資訊。
解除安裝會關閉擷取、移除 hooks，並解除所選工具的連接。**記憶資料會保留**，
留存的擷取身分和綁定引擎也會保留。在 Linux 上，解除安裝時如果要移除引擎，
會先請這個資料庫還在執行的共用伺服器停止。無論伺服器是否停下來，解除安裝都會繼續。
`--client claude|codex` 只限制註冊或解除的工具，衝突仍檢查兩邊。
`uninstall --local --purge-config` 會在解除所有工具的連接後，刪除安裝紀錄、
`.npmrc` 和舊版升級紀錄。若已升級，還會刪除切換紀錄（含卡片 embedding
同意紀錄）及舊資料庫路徑上的停用標記。已送出的請求仍可能完成。
Cairn 會列出保留的資料庫（含 Raw 對話）、現有的 `-wal` 與 `-shm` 檔案、
`backups/` 下的每份升級備份，以及保留的 `.retained-capture-<attempt>` 目錄。
備份可能含有後來刪除或忘記的明文內容。私有目錄會保留擷取身分、金鑰、
讀取位置及用量紀錄，每次清除設定都可能多留一份。私有檔案 `purged.json`
會記錄保留的路徑。重新安裝前，`status` 和 `uninstall --local` 也會列出這些路徑。
下次執行 `setup --local` 會全新安裝，不能用 `--db` 指定保留的資料庫。
即使刪除保留的檔案，也無法重用這些路徑。
下次帶著供應商金鑰升級時，會重新詢問是否同意卡片 embedding。
若清除中斷，請再次執行 `uninstall --local --yes --purge-config` 完成清除。
清除設定或移除尚未完成的安裝時，不能搭配 `--client`。

### Local options / 本機選項

| Option | Local-mode behavior |
| --- | --- |
| `--owner ID` | `setup --local` only, with no descriptor. Otherwise setup generates and persists an owner. |
| `--db ABS` | `setup --local` only, with no descriptor. Requires an absolute path; supports an external database. Default: `~/.cairn-memory/data/memory.sqlite`, under the selected root's `data/`. |
| `--project ID` | `setup --local` only, with no descriptor or an `uninstalled` descriptor. Active/pending installations reject changes. |
| `--yes` | Confirms `uninstall --local` without a prompt; required for non-interactive uninstall. |
| `--purge-config` | With `uninstall --local`, removes the descriptor, `.npmrc`, upgrade records, embedding consent and the retired path marker after detachment. Keeps data. Cannot be used with `--client`. |
| `--dry-run` | With local setup, shows the plan without changing settings, starting the engine or resuming a pending operation. |
| Hosted setup options | `--endpoint`, `--reauthorize`, `--manual-token`, `--no-browser`, `--no-clipboard`, `--codex-daily-cap`, `--codex-capture-exec` are rejected with `local_option_invalid`. |
| `--no-capture` / `config --local-capture off\|on` | Both off commands keep data and work before and after upgrading outside a pending upgrade. Only before upgrading and without a first-install opt-out can you use `config --local-capture on`. After a first-install opt-out, request saving with `setup --local --capture` without `--client` or answer `y` when prompted. Saving disabled on the current engine cannot be re-enabled. |
| Hosted controls | `disable`, `pause`, `resume`, `prompt-recall-on`, `prompt-recall-off` and other `config` options are rejected on local-only installations with `local_control_unsupported`. |

| 選項 | 本機模式行為 |
| --- | --- |
| `--owner ID` | 只用於 `setup --local`，且不能已有安裝紀錄；省略時會產生並保存 owner。 |
| `--db ABS` | 只用於 `setup --local`，且不能已有安裝紀錄；須為絕對路徑，可用外部資料庫。預設為所選根目錄下的 `data/memory.sqlite`，一般是 `~/.cairn-memory/data/memory.sqlite`。 |
| `--project ID` | 只用於 `setup --local`，沒有安裝紀錄或紀錄為 `uninstalled` 時才接受；安裝中或使用中不能改。 |
| `--yes` | 略過 `uninstall --local` 的確認問題，非互動移除時必須指定。 |
| `--purge-config` | 搭配 `uninstall --local`，解除連接後刪除安裝紀錄、`.npmrc`、升級紀錄、embedding 同意紀錄與舊路徑的停用標記，保留資料，不能搭配 `--client`。 |
| `--dry-run` | 本機安裝預演，不改設定、不啟動引擎，也不接續尚未完成的操作。 |
| 雲端安裝選項 | `--endpoint`、`--reauthorize`、`--manual-token`、`--no-browser`、`--no-clipboard`、`--codex-daily-cap`、`--codex-capture-exec` 會回報 `local_option_invalid`。 |
| `--no-capture` / `config --local-capture off\|on` | 關閉擷取會保留資料。沒有待完成的升級時，升級前後都可用這兩個指令關閉。只有第一次安裝時未選擇關閉，才能在升級前用 `config --local-capture on` 開啟。第一次安裝時若關閉，請用 `setup --local --capture` 要求開啟，不要加 `--client`，或在提示時回答 `y`。在新版引擎上關閉後無法重新開啟。 |
| 雲端控制 | 本機模式使用 `disable`、`pause`、`resume`、`prompt-recall-on`、`prompt-recall-off` 與其他 `config` 選項會回報 `local_control_unsupported`。 |

If `claude mcp` or `codex mcp` lacks the required subcommands, setup prints a
manual registration snippet, marks that client `manual`, and exits 1. Follow
the snippet; this result does not prove an active connection.

If setup is killed, it leaves `.setup.lock`. Recovery is blocked while setup
or its npm child is still running. Once both have stopped, the next run prints
the stale-lock check and exact `rm` command. Confirm no install is running,
then use that command to remove only the stale lock. Rerun `setup --local` to
resume the recorded operation. The lock is never auto-removed.

若 `claude mcp` 或 `codex mcp` 缺少所需子指令，安裝器會印出手動註冊片段，
把該工具標為 `manual`，並以 exit 1 結束。請依片段操作，這個結果不代表已連線。

若安裝程序被強制結束，會留下 `.setup.lock`。安裝程序或 npm 子程序仍在執行
時不能恢復；兩者都停止後，下次執行會顯示過期鎖檢查提示與完整 `rm` 指令。
先確認沒有安裝仍在執行，再用該指令移除過期鎖，之後重跑 `setup --local`
才會接續紀錄中的操作。安裝器不會自動刪鎖。

Local and cloud cannot be mixed across these clients. A conflict or unreadable
configuration refuses setup without writes. To switch from cloud, follow the
printed commands in order, only for entries that exist:

1. Codex: `npx @cairn-ink/memory uninstall --client codex`, then
   `codex mcp remove cairn` (hosted uninstall keeps the MCP table).
2. Claude Code: `claude plugin uninstall cairn-memory@cairn-memory --scope user`
   for user scope; repeat with each scope printed by setup. If the legacy
   user-scope server exists, run `claude mcp remove --scope user cairn`.
3. Run `npx @cairn-ink/memory@latest setup --local`.

To switch to cloud, run `npx @cairn-ink/memory uninstall --local`, then
`npx @cairn-ink/memory@latest setup --cloud`. There is no data migration between modes.
If Claude shows two `cairn-local` servers, check `claude mcp list`:
project/local
scope can shadow user scope, which setup does not detect. Automatic saving runs on Linux, WSL and macOS. Native Windows local setup is refused (use WSL). The engine enables Raw retention for submitted captures, background Raw search
and dated three-layer contextRead with its preferred tools by default.
Use `--no-raw`, `--no-raw-search` or `--no-context-read` in the server registration
to disable them. Library `openMemoryCore` keeps Raw off unless `raw:true` is
supplied; stores whose attested layout cannot hold Raw run Memory-only. It uses BM25 without a key;
`OPENAI_API_KEY` enables bounded Memory and Card embeddings. Raw document and
query embeddings require `--raw-semantic` or an explicit `--context-embedder`
configuration; otherwise Raw uses BM25. `--no-context-semantic` disables all
semantic search. See [defaults and off switches](../../docs/defaults.md).

這兩個工具之間不能混用本機與雲端；遇到衝突或讀不到設定時，安裝器不改動設定。
從雲端切換時，依畫面指令順序操作，只移除實際存在的項目：

1. Codex：先執行 `npx @cairn-ink/memory uninstall --client codex`，
   再執行 `codex mcp remove cairn`，因為雲端解除安裝會保留 MCP 項目。
2. Claude Code：user scope 使用
   `claude plugin uninstall cairn-memory@cairn-memory --scope user`，
   其他 scope 依安裝器列出的指令逐一移除；有舊 user-scope MCP server 時，
   再執行 `claude mcp remove --scope user cairn`。
3. 執行 `npx @cairn-ink/memory@latest setup --local`。

切回雲端則先執行 `npx @cairn-ink/memory uninstall --local`，再執行
`npx @cairn-ink/memory@latest setup --cloud`，兩種模式不會搬移資料。
Claude 若出現兩個 `cairn-local`，請用 `claude mcp list` 檢查；project／local
scope 可能蓋過 user scope，安裝器不會偵測這種情況。自動保存支援 Linux、
WSL 與 macOS。
Windows 原生環境會拒絕本機安裝，請用 WSL。
安裝器不會開啟引擎的選用功能。

## Cloud mode / 雲端模式

Setup finds both tools, asks about new connections, and updates tools already
connected. Claude defaults to yes; Codex requires yes. When sharing memory,
close both tools and wait for background work to finish, then confirm once.
The default server is cairn.ink, shown on the browser sign-in line. There is no
endpoint or daily-cap question. `--endpoint https://your-server` remains supported.

安裝器會找出兩個工具，只詢問尚未連接的工具；已連接的工具直接更新。
Claude 預設同意，Codex 需要明確同意。共用記憶前，請完全關閉兩個工具、
等背景工作結束，再回答「都關好了嗎？」。預設連到 cairn.ink，登入時會顯示；
不用回答伺服器或每日上限的問題。需要自架伺服器時可用 `--endpoint`。

A memory ID connects the same project across tools. Setup retains existing IDs
and never silently switches them. Conflicting servers offer two choices. Codex
MCP URL changes are allowed only for verified URL-bound OAuth storage (0.160.1)
and configurations without explicit authentication fields; otherwise sign out
and remove its MCP entry before retrying. Two independent IDs require a choice.
The other key is renamed to a unique backup only after sign-in and validation
succeed, under the existing setup lock. It is never deleted. This preserves the
local key; old projects may no longer automatically match it. Setup does not
promise that all old account memories remain recallable with the selected ID.
Non-interactive conflict handling writes nothing and prints the rerun command.

「記憶身分」讓兩個工具認得同一個專案。既有身分會保留，不會默默切換。
兩邊連到不同伺服器時可選其中一邊；無法確認 Codex 憑證會依網址隔離時，
會請你先登出並移除 MCP 設定。兩份獨立身分需要選擇，另一把 key 只在登入
與驗證成功後才於鎖內改名備份，永不刪除。備份保留本機 key，但舊專案可能
不再自動對上原來的記憶。非互動終端機遇到衝突不會改設定，會顯示重跑指令。

One browser grant connects both tools. Adding Claude after Codex validates and
reuses the installer-owned credential. Adding Codex after Claude needs a browser
grant using the same account; Claude's sign-in is kept. Setup never reads Claude
native secret files. Enter the displayed one-time code on the device page;
press Enter to open it, or use `--no-browser` to open it on another device.

兩個工具第一次一起設定只需登入一次。先裝 Codex、後加 Claude，會驗證並
沿用安裝器保存的登入；先裝 Claude、後加 Codex，需要用同一帳號登入一次。
Claude 原有登入會保留。安裝器不讀取 Claude 原生秘密檔案。

Codex automatic memory (saving and recall) runs on Linux, WSL and macOS. If you
set up Codex on a Mac before macOS was supported, run setup once more. It asks
before automatic memory starts.

Codex 的自動記憶（保存和提問回想）支援 Linux、WSL 和 macOS。如果你在支援 macOS 之前
就在 Mac 上設定過 Codex，請再執行一次 setup，它會先問過你，才打開自動記憶。

To stop prompt recall while keeping automatic capture, run
`npx @cairn-ink/memory prompt-recall-off --client codex`.
Use `prompt-recall-on --client codex` to enable it again. This does not change MCP.

要關閉提問回想、保留自動保存，請執行
`npx @cairn-ink/memory prompt-recall-off --client codex`。
用 `prompt-recall-on --client codex` 重新開啟；MCP 不受影響。

## Cloud privacy / 雲端隱私

Conversations are saved after best-effort local masking. Each prompt sends a
masked, length-limited copy for recall. Claude plugin usage stats are on by
default and can be turned off. Codex's sign-in is an unencrypted file readable
only by its owner. Details and controls: [privacy](https://cairn.ink/memory/privacy).

對話會先在本機盡力遮蔽敏感內容，再保存。每次提問也會傳送遮蔽、限制長度的
副本來找相關記憶。Claude 外掛預設傳送使用統計，可以關閉；Codex 登入存於
未加密、僅使用者可讀的檔案。詳情與控制方式見上方隱私頁。

## Cloud commands / 雲端指令

```sh
npx @cairn-ink/memory@latest setup --client claude
npx @cairn-ink/memory@latest setup --client codex
npx @cairn-ink/memory@latest setup --reauthorize
npx @cairn-ink/memory@latest setup --no-browser --no-clipboard
npx @cairn-ink/memory@latest setup --dry-run
npx @cairn-ink/memory status
npx @cairn-ink/memory prompt-recall-off --client codex
npx @cairn-ink/memory pause
npx @cairn-ink/memory resume
npx @cairn-ink/memory config --codex-daily-cap 300
npx @cairn-ink/memory uninstall --client codex
```

Automated `codex exec` runs are not saved or given prompt-recall context by
default. Opt in with `npx @cairn-ink/memory config --codex-capture-exec on`
(or add `--codex-capture-exec on` during setup); `off` restores the default.
The setting enables both capture and recall for exec. Setup preserves it and
`status` shows it only when on. The signal is the verified, session-bound
`session_meta.payload.source` in the transcript header, plus a native exec
ancestor for `exec resume` of a thread originally created interactively. Missing, partial or
unverifiable headers skip capture and recall. Interactive CLI sessions continue
normally once their header is available. App-server threads (the TUI since Codex
0.160, the VS Code extension and the desktop app) count as interactive only when
their header `originator` names one of those clients; any other app-server client
is treated like exec and needs the same opt-in. Older frozen runtimes need a setup
update first; config prints the exact setup command before changing anything.

Codex 只會記下你自己的對話。`codex exec` 和其他由程式自動跑的
Codex 工作預設不會記下，也不會注入提問回想。
若需要，可用 `npx @cairn-ink/memory config --codex-capture-exec on` 開啟，
或安裝時加上同名選項；改成 `off` 就能關閉。這個設定同時開啟保存與回想。
重跑安裝會保留設定；只有開啟時，`status` 才會顯示。
來源以 transcript 首筆經驗證、符合本次 session ID 的
`session_meta.payload.source` 判斷；也檢查原生程序的 exec 指令，
避免自動續跑互動對話時漏判。無法確認 transcript 時，略過保存與回想。
走 app-server 的對話（Codex 0.160 起的 TUI、VS Code extension、桌面 app）
只有 header 的 `originator` 是這三種用戶端之一時才算互動；
其他 app-server 用戶端視同 exec，同樣要先開啟上面的設定。

Codex defaults to 200 automatic captures per day. Existing installs keep their
stored cap. Use `setup --codex-daily-cap N` or `config --codex-daily-cap N` to change
it (integer 1–100000). With an existing daily counter, cap changes apply at the next daily reset.
Status shows today's effective cap and any pending change; reaching the cap pauses
Codex automatic capture until the next day. Claude's quota remains independent.
`pause` and `resume` select installed Codex automatically; a paired installation
shares the pause with Claude. A Claude-only installation prints its plugin command.
Pausing does not backfill conversations. `disable --client codex` removes hooks
and retains settings. Uninstall preserves memories, keys and MCP settings.

Codex 預設每天自動保存 200 次，既有安裝保留原上限。可用上方 `config` 指令，
或安裝時加 `--codex-daily-cap N` 修改。已有當日計數時，新上限在下次每日重置套用，不會重設已用次數。
`status` 顯示「今日 12 / 200」這類計數與待套用的變更；
用完後停止自動保存，隔天重新計數。Claude 的額度獨立計算。
省略 `--client` 的暫停、恢復指令會使用已安裝的 Codex；共用身分時也暫停 Claude。
只有 Claude 時會顯示外掛指令。暫停期間的對話不會事後補存。

`--verbose` shows technical diagnostics without tokens. `status` reads local
state; it does not verify remote service or hooks. Review the four Cairn hooks
in Codex `/hooks` after setup. If Codex changed something that Cairn reads, there is
no automatic memory until Cairn is updated;
Codex-only setup can offer manual MCP tools. `--manual-token` is a single-client
MCP/Claude fallback; shared automatic hooks require browser authorization.
Legacy Claude MCP removal asks explicitly before writes.

`--verbose` 顯示技術診斷，不會印出 token。`status` 只讀本機狀態，不驗證遠端或
hooks。安裝後請在 Codex `/hooks` 檢查並允許四項 Cairn 設定。

[Format qualification and runtime safeguards](../../docs/codex-setup.md) ·
[0.5.0 investigation and safe copy decisions](../../docs/setup-v05-investigation.md)

## Verification

```sh
TMPDIR=/absolute/dedicated/test-tmp npm run test:setup
node packages/setup/build-runtime.mjs --check
npm pack --dry-run --prefix packages/setup
```

Tests use synthetic CLIs, authorization and credentials. No personal memories
or native credentials are read. Run suites serially in a dedicated TMPDIR.

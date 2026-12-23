# Codex 安裝與自動記憶：CX-5

2026-11-03 更新。Installer **0.6.3** 已於 2026-11-03 發布，修正 Codex 0.164.0–0.166.0 的格式資格；既有雲端 Codex 安裝要重跑 `npx @cairn-ink/memory setup` 才會換上新 runtime；0.6.0（2026-10-25）加入本機模式（0.5.2 於 2026-10-13 發布）。配套 plugin 現為 0.3.3、protocol 維持 0.3.0。0.5.3 修正 setup、resume 之後新開的 Codex 對話，第一段內容被當成暫停邊界跳過的問題。0.5.2 只調整安裝畫面裡說明自動工作的兩句話，行為不變。0.5.1 修正互動 TUI 對話沒有被記下的問題，並只納入互動的 app-server 用戶端；0.5.0 更新了安裝流程、預設每日上限與 exec 自動工作的保存設定。A7 framing 與 certificate inputs 保持原樣。

本機是 **codex-cli 0.160.1**。CX-5 已接上 browser credential、私有 runtime、四個 user hooks、Stop／PreCompact capture，以及 SessionStart pause EOF boundary。UserPromptSubmit recall 注入已通過 [A7 pinned-host adversarial evaluation](../evaluation/codex-a7/RESULTS.md)，**在格式合格的 host 預設開啟**，可用 kill switch 關閉。MCP recall 仍可使用。

格式驗收只讀安裝的 binary 與本機 repo refs，使用自製 synthetic sessions，沒有讀真實對話。A7 另經 chichi 授權，以真實模型跑在隔離的 disposable CODEX_HOME／repo 與本機 fake Cairn 上；沒有遠端 Cairn 查詢、production 操作或發布。

## Installer 0.6.0 本機模式

```sh
npx @cairn-ink/memory setup --local
npx @cairn-ink/memory status
npx @cairn-ink/memory uninstall --local
```

也可從原始碼執行 `node packages/setup/bin/memory.mjs setup --local`。第一次互動
安裝不加旗標時會問一次本機或雲端；非互動時請指定 `--local`／`--cloud`，
既有雲端使用者維持原流程。本機模式透過 CLI 為 Codex 與 Claude Code 註冊
`cairn-local` stdio MCP server，預設共用
`~/.cairn-memory/data/memory.sqlite`，也可用絕對路徑的 `CAIRN_MEMORY_HOME`
指定根目錄；外部資料庫可在首次安裝時用 `setup --local --db <absolute path>`
指定。初次安裝引擎相依套件需要 npm registry 或已備妥的快取，安裝後可使用
不需模型的離線工具。

本機模式使用五個明確呼叫的 MCP 工具，不啟用下文的自動保存、提問回想或
格式驗收流程。語意回想需要模型金鑰，沒有時回報 `model_not_configured`；
若工具環境已有 `OPENAI_API_KEY`，引擎會用它回想，並把選取的文字傳給
模型供應商。安裝器讀取有大小上限的 Claude 註冊設定，只取出指定 MCP
項目的註冊欄位，不存取憑證儲存區或使用驗證欄位。

`status` 不啟動本機引擎；`uninstall --local` 解除連接並保留資料，非互動
移除需加 `--yes`。兩個工具同時使用資料庫時，`storage_busy` 請重試，不能
當成沒有記憶。遇到雲端衝突，請依畫面順序先解除 Codex hooks、移除 `cairn`
MCP，再移除 Claude 外掛與舊 MCP，最後重跑本機安裝；切回雲端則先解除
本機連接，再跑 `setup --cloud`，不會搬移資料。Linux、WSL 與 macOS
都實際測過，Windows 原生環境會拒絕本機安裝。完整步驟見
[安裝器 README](../packages/setup/README.md#local-mode--本機模式)。以下說明雲端模式。

## 版本與格式證據

[格式證據與 hash](../integrations/codex/test/fixtures/format-evidence-0.160.1.json) 記錄原生 ELF 的 SHA-256、完整 generated schema 的 SHA-256，以及每個 fixture 的 hash。

| 證據 | 結果與界線 |
| --- | --- |
| `codex --version` | `codex-cli 0.160.1`，exit 0 |
| `codex app-server generate-json-schema --out <private-dir>` | exit 0；HookEventName 包含四個事件，HookMetadata 支援 user source、trust status 與 spill threshold |
| binary 內嵌 command schemas | 八份 input/output schema；UserPromptSubmit output 明確允許 `hookSpecificOutput.additionalContext`；不是猜測的版本範圍 |
| 隔離 app-server `hooks/list` | 四個 hooks 被讀為 user source、enabled、untrusted；沒有 trust bypass |
| 原生 `codex exec` synthetic session | 產生 flat paginated ordinal JSONL、`source:exec`／`thread_source:user` header 與 canonical UserMessage/item_completed；網路 socket 被 seccomp 禁止，重試後中斷，exit 130 |
| assistant fixture | 依該 binary 的 generated ThreadItem／AgentMessageInputContent 與 serde enum／`AgentMessageContent::Text with 1 element` markers 撰寫 synthetic AgentMessage；沒有成功模型回覆的原生 assistant transcript |
| 重現 | [qualify-codex.mjs](../scripts/qualify-codex.mjs) 對指定 native binary 產生私有 schema evidence；本次重跑的完整 schema hash 相同，九份選取 schema 逐一核對 |

2026-10-09 schema 與離線原生 history 追加驗收，直接執行本機 app-server-daemon releases 的 native binary，HOME／CODEX_HOME 皆指向新建 0700 私有目錄，沒有讀真實設定、sessions 或呼叫模型：

| Native binary | 證據與判定 |
| --- | --- |
| 0.161.0 | `--version`／`generate-json-schema` exit 0；八份內嵌 hook schema、44 個選取與遞迴 `$ref` definitions、七個 serde markers 與 0.160.1 相同，**合格**。[Evidence](../integrations/codex/test/fixtures/format-evidence-0.161.0.json) |
| 0.162.0 | 同樣 exit 0，八份 hook schema 相同；parser 已支援穩定的 `partial_answer`；binary 自身的 `thread/searchOccurrences` SQL 用 `UNION ALL` 納入 partial items 與 turn 的 final item，**capture／recall 合格**。`SubAgentActivity` 另加 model／reasoningEffort，這類 item 仍排除。[Evidence](../integrations/codex/test/fixtures/format-evidence-0.162.0.json) |

兩版的 assistant records 都是依 schema／serde evidence 撰寫的 synthetic inputs，沒有冒稱模型輸出。另以 [probe-codex-phases.mjs](../scripts/probe-codex-phases.mjs) 在私有 HOME／CODEX_HOME 建立 idle native threads，seed disk rollouts，再由原生 `thread/resume`、`thread/turns/list`、`thread/items/list` 讀回；兩次 app-server 均 exit 0，沒有 `turn/start` 或模型呼叫。[凍結讀回結果](../integrations/codex/test/fixtures/phase-0.162.0-native-read.json) 只驗證 seeded records 的序列化，不是實際模型輸出。語意依據是 binary 自身的 [thread/searchOccurrences SQL](../integrations/codex/test/fixtures/binary-0.162.0/search-occurrences.sql)：查詢以 `UNION ALL` 結合所有 `partial_answer` items 與 turn 的 `final_agent_item_id`，將兩者視為獨立的索引內容。這無法證明真實模型的 final 不重複先前文字。兩段依原順序各送一筆 assistant message，由訊息序列保留完整回答，不串接 delta、也不另外產生一筆合併答案。中斷 turn 的 completed partial 仍是已完成訊息；只有 item_started／delta 的內容排除。response_item／agent_message 鏡像亦排除，cursor 與 frozen retry 保證重跑不重複計數。未知 phase（包含 item_started）使 scan fail closed。原本 0.160.1 的 native lifecycle／A7 證據保持原範圍。

2026-10-31 的 0.6.3 格式重驗涵蓋 0.163.0–0.166.0。四版都在全新 loopback-only network namespace、私有 HOME／CODEX_HOME 執行原生 app-server，每版 13 次 mock requests、五次原生程序 exit 0，`modelCalls: 0`。已產生 final、雙輪、interrupt、partial/final、resume、dynamic tool lifecycle、context inventory 與 compaction 後續輪次。受信任 hooks 的執行由原生 `hook/started`／`hook/completed` 通知證明；四版都沒有持久化 hook lifecycle rollout rows，這項缺席有記錄，依合約 v0.20 不視為失敗。所有產生的 rollout 都通過精確訊息序列檢查，沒有 `unsupported_format`。

[原生 probe](../scripts/probe-codex-rollout.mjs) 的 hook canary 都出現在提交的 user input 之後、developer role 的 message，且沒有進入 captured messages。Placement 與既有交付方式相同；若日後改變，仍須重跑 A7。Dynamic-tool replacement 與 security-risk rows 未產生；依明訂限制，只新增 top-level `dynamic_tools_updated` 的排除，不放寬其他未知事件。[逐版 manifests](../integrations/codex/test/fixtures/native-evidence-0.166.0.json) 記錄 scripts、rollout hashes、原生 exit codes、完整 discriminator inventory 與缺席類型；另以[獨立 seeded readback probe](../scripts/probe-codex-seeded-readback.mjs) 驗證四版的合成 history 序列化。舊 0.162.0 probe 與歷史 fixtures 保持不變。

新 evidence policy 會把舊 qualified 與 changed verdict 都視為 pending。看到 pending 的當次 hook 不保存、不回想；背景驗證成功後，後續符合條件的 hooks 才恢復。第一次驗證還在跑時，第一輪不用等：UserPromptSubmit 照樣替 session 記下 boundary（無正文，只給這個 binary 用），這一輪結束時由 worker 等驗證結果，最多 30 秒，通過才打開對話檔。超過 30 秒，就跟同一段對話的下一輪一起存。第一次驗證沒通過、`status` 或 setup 說過暫停、hook 發現驗證十分鐘都沒結果、最後通過的是別的 binary，或中間暫停、關掉過，這個 boundary 就作廢。Exec run 預設兩樣都不做。沒通過的驗證會替那個 binary 留下 `<identity>.failed`（空檔；dry run 不留）；重跑 setup 會清掉。既有 EOF boundaries、pending batches 與永久 `unsupported_format` latches 維持原行為。Engine 與 0.6.2 相同，只有三個 Codex 格式資格模組更新。

安裝與 status 用 [qualification.mjs](../integrations/codex/qualification.mjs) 比對完整相關格式 fingerprint，包含遞迴參照的 content／phase／delivery／trust definitions，以及八份 command input/output schema。未知或較舊版本若與已知合格 evidence 相同就接受；格式不同則關閉，顯示 `Codex <ver> 的格式已變更，擷取與回憶暫停，等待 plugin 更新`。Pending 顯示尚未驗證，probe 失敗顯示驗證失敗；兩者都提示執行 `status --client codex` 重試，不能把 probe 失敗當成格式改變。尚未安裝時 status 只讀取快取；沒有 verdict 就說明格式尚未檢查，不生成 schema。

每次 hook 由 Linux `/proc`（macOS 用 `ps` 和 `lsof`）沿 shell／env 父程序尋找最近的 native Codex，從 argv 分辨 CLI 與 app-server，不以 install-time `codex --version` 代表 daemon。只 stat binary identity 並讀 owner-private verdict，不生成 schema、不讀整個 binary；缺 verdict 時排入獨立背景 qualification，當次 hook 關閉。快取 key 包含 device／inode／size／mtime／ctime，verdict 另綁定已知 evidence policy；binary 更新或已知 evidence policy 更新都不能沿用舊資格。Detached capture worker 帶入 launcher 選定的 host，重查 identity／verdict 後才執行。Status 分別顯示 CLI 與最後觀察的 app-server 資格；同時有合格與未合格 host 時會顯示 recall 依 host 開關，不把合格 CLI 也報成關閉；多個不同 daemon 同時存在時，每個 hook 仍獨立判定，但 status 只保存最近觀察的同類 host。

Capture creator 接受已凍結的 `0.157.1`、`0.160.1`、`0.161.0`、`0.162.0`、`0.163.0`、`0.164.0`、`0.165.0`、`0.166.0`、`0.167.0`，以及[逐版驗證表](../integrations/codex/test/fixtures/answer-fields.json)列出的 0.167.1–0.179.0 版本、測試版 0.180.0-alpha.28，以及 VS Code extension 內附的 0.171.0-alpha.13 到 0.180.0-alpha.5 九個測試版；其他 creator 可用本次已合格 host 的版本，或 owner-private cache 中任一 current-policy qualified verdict 的版本證據。Creator 的舊 binary 被更新或移除，不會抹掉已驗證的格式證據；stale policy、changed fingerprint、unsafe／corrupt cache 不授權。版本缺證據回傳可重試的 `creator_unqualified`，不保存永久 `unsupported_format`；已保存的 `unsupported_format` 沒有拒絕原因可供區分，因此保留 latch，不能靠 creator 資格自動清除。未知 phase／結構不符等真正格式 latch 在 pause、resume 與 SessionStart 後仍永久關閉；後續 Stop 在開啟 transcript 前返回，不反覆 rescan。需依既有 stopped-worker／confirm 流程明確 reset 才能清除。因此 daemon 0.163.0 → 0.164.0 → 0.163.0 或 CLI 0.160.1 resume 都能持續 capture，creator 0.163.0 的證據已隨 0.6.3 凍結。保留舊 cursor/profile ID，避免改變 frozen retry identity。Source 接受 `cli`、`vscode`、`exec`：`vscode` 是 app-server 建立 thread 時記錄的 source，Codex 0.160 起互動 TUI 改由共用 app-server daemon 執行，TUI session 因此記為 `vscode`，版面與 CLI 相同。格式合格不代表會擷取：`vscode` thread 是否算互動，依「使用方式」exec 段落的 `originator` 白名單判斷。Fork、subagent、其他 source、未知 discriminator 同樣拒絕。在此之前已被標為 `unsupported_format` 的 TUI session 依上述 latch 保持關閉，不補擷取舊內容；新開的 session 才會 capture。Schema qualification 不代表所有 resumed writer、provider 或 compaction 路徑都已驗收。


## 使用方式

```sh
# 從原始碼執行
node packages/setup/bin/memory.mjs setup
node packages/setup/bin/memory.mjs status
node packages/setup/bin/memory.mjs setup --client codex
node packages/setup/bin/memory.mjs status --client codex
node packages/setup/bin/memory.mjs setup --client codex --dry-run

# 使用已發布的版本
npx @cairn-ink/memory@latest setup --client codex
```

需要 Node ≥22.16、Linux／WSL／macOS，以及已驗收的 Codex。安裝時只詢問尚未連接的工具，已連接的工具直接更新；macOS 上，之前裝好、還沒有自動記憶的 Codex 會先問一次。預設連到 cairn.ink，登入時顯示，不詢問 endpoint 或每日上限。Codex 每日預設 200 次自動保存，已有設定會保留；可用 `setup --codex-daily-cap N` 或 `config --codex-daily-cap N` 修改。接著走與 Claude 相同的瀏覽器授權。Hooks 不接受 broad PAT fallback；授權 route 不支援時保留 disabled 狀態，明說原因。`--no-browser` 顯示代碼供手動開頁，`--reauthorize` 換發 hook credential；保存成功並讀回驗證後才 ACK。

MCP 是獨立授權：預設保留或新增裸 HTTP entry，提供 `codex mcp login cairn`，由 Codex 保存 OAuth credential。請在中立目錄登入，避免專案設定覆寫。既有有效 PAT／env credential 路徑保留；明確選 `pat` 或 `--manual-token` 時才用隱藏 prompt 保存 MCP PAT。**MCP PAT 為 config.toml 裡的 0600 明文；它不會被拿來當 hook credential。**

### 兩個 client 共用 identity

0.5.0 省略 `--client` 時會偵測兩個 CLI，只詢問尚未連接的工具；已連接的工具直接更新。Claude 預設同意，Codex 需要明確同意：

```text
? 連接 Claude Code？ (Y/n)
? 連接 Codex？ (y/N)
? 都關好了嗎？ (y/N)
```

Claude 已連接、這次新增 Codex 時，問題改為「連接 Codex，和 Claude Code 共用記憶？」。

共用記憶前先完全關閉兩個工具，等背景工作結束，再確認一次。格式未合格的 Codex 會說明並略過，Claude 可繼續。首次同時設定雙工具共用一次瀏覽器授權，使用既有配對交易。兩份獨立記憶身分會詢問要用哪份；另一把 key 只在登入與 MCP 驗證成功後改名備份，永不刪除。備份保留本機 key，不能保證舊專案自動找回原來身分下的記憶。新配對仍要求啟用且版本 `>=0.1.2 <1.0.0` 的穩定 Claude plugin，並驗證 configure 支援 `pairing_record`。停用外掛保留停用，須先到 `/plugin` 啟用。

預設流程不新增 credential cache，也不讀取或匯入 Claude Code 的 native secret。同一次 run 的共享 token 只留在記憶體，使用既有 pairing transaction 保留 project key。

- 首次同時選擇兩個工具：一次瀏覽器核准，token 交給兩個工具各自保存。
- Codex 先裝、之後加 Claude：讀取安裝器保存的 `~/.codex/cairn/credential.json`（自訂 `CODEX_HOME` 時使用該目錄），查 credential API 後重用，不另核准；舊伺服器未回報 scopes 或到期日仍可沿用。登入被撤銷或過期會明說，並顯示 `npx @cairn-ink/memory setup --reauthorize`。
- Claude 先裝、之後加 Codex：需要你同意一次新的瀏覽器核准，保留 Claude 原憑證；不匯入它的 saved token。這項差異會在工具同意問題前說明。

Claude 的 `configure --json` 若有回傳非敏感 endpoint 就使用，沒有回傳則視為未知，不因此 exit 2。請確認兩個工具使用同一帳號與 endpoint。已知 endpoint 不同時提供兩個選項，也可用 `--endpoint <origin> --reauthorize` 明確選定另一台伺服器。Codex MCP URL 只有在登入已確認依網址隔離且沒有額外驗證欄位時才會自動更改；否則先登出並移除 MCP entry，再重跑。保留憑證時指定 `--endpoint` 會 exit 2，要求加上 `--reauthorize`；`setup --dry-run --endpoint X` 則保持唯讀預演、exit 0。重新授權會顯示換發訊息，沒有 override 時沿用已知 Codex endpoint，雙工具 run 只走一次新的 browser approval。無法驗證的 Codex 既有憑證不會偷偷換發。MCP OAuth／PAT 仍獨立。

Codex inspection 失敗會印出本地化原因與 `setup --client codex` 修復指引，Claude 繼續設定。Windows 會明說 credential 檔案權限尚未驗收，並指向 `setup --client codex` 的 MCP 手動 fallback。只有 Codex 且格式未合格時，保留 MCP-only fallback，明確同意後才保存 MCP PAT；自動 hooks 維持關閉。

非 TTY 的預設 `setup` 不會詢問、安裝或授權，有偵測到工具時 exit 2；`status` 與 `setup --dry-run` 可使用。`--client claude|codex` 維持單工具規則，`disable`／`uninstall`／`pause`／`resume` 維持 per-client flags。預設 `status` 回報兩者，包含缺少 CLI 的訊息。Explicit Codex-only setup 保留原有 pairing／standalone 行為；不會替 Claude 更新 marketplace。


Opaque project ID 使用同一 root 的既有 HMAC key 與相同的 literal project path。配對安裝測試直接比較 Claude、Codex 的結果；不使用新 salt、client discriminator 或 realpath 重寫 project path。Codex-only 首次安裝使用既有 standalone identity transaction。

Codex 只會記下你自己的對話。`codex exec` 和其他由程式自動跑的 Codex 工作預設不會記下，也不會注入提問回想。判斷依據是經 session ID 驗證的 `session_meta.payload.source`；原本互動建立、後來用 `exec resume` 的工作另查原生 Codex 父程序的 exec 參數。缺少或無法驗證 header 時也會略過。互動對話維持原有行為。

Codex 0.160 起，互動 TUI 改由共用的 app-server daemon 建立 thread，header 一律寫 `source: vscode`；VS Code extension、桌面 app 與其他接 app-server 的程式也是如此，`originator` 則是用戶端自己報的名字。0.5.1 只把 `originator` 為 `codex-tui`（TUI）、`codex_vscode`（VS Code extension）、`Codex Desktop`（桌面 app）的 `vscode` thread 當成互動對話；其他名稱或沒有 `originator` 的一律視同 exec，預設不保存也不回想，開啟 `--codex-capture-exec` 後才會處理。

```sh
npx @cairn-ink/memory config --codex-capture-exec on
npx @cairn-ink/memory config --codex-capture-exec off
npx @cairn-ink/memory config --codex-daily-cap 300
```

exec 設定同時控制保存與提問回想，重跑會保留；只有開啟時，status 才顯示。舊 frozen runtime 要先用 setup 更新，再修改設定。

## 安裝位置與控制

`$CODEX_HOME` 未設定時為 `~/.codex`。安裝器只維護自己的 command，保留 config.toml 註解、無關 MCP、hooks.json 其他 hooks／屬性。

| 位置 | 內容與權限 |
| --- | --- |
| `$CODEX_HOME/hooks.json` | 四個 user command hooks；只含固定 node/runtime/config 路徑與事件名，不含 token；重跑與卸載辨識自己的 command 形狀／installation 路徑，清除所有舊 node／digest handlers |
| `$CODEX_HOME/cairn/installation.json` | 0600，固定 endpoint／binding／cap／runtime metadata |
| `$CODEX_HOME/cairn/credential.json` | 0600，memory-scoped browser credential；所在目錄 0700，明文私有檔，非 keyring |
| `$CODEX_HOME/cairn/runtime/<installer 版本>-<manifest-hash>/` | runtime 目錄 0700、檔案 0600；從 npm 包的 frozen hash manifest 複製，不依賴 npx cache，不在原路徑覆寫不同程式 |
| `$CODEX_HOME/cairn/qualification/` | 0700；binary identity verdict、pending lock 與最後觀察的 CLI／app-server descriptor 為 0600，不含 token／transcript |
| 共享 private root | identity、control generation、endpoint quota、usage、Codex-only daily cap policy 與 hosted-pause 最後觀察／availability；Codex cursor 與 Claude cursor 分開；Codex 的 tripwire：`paused` 懸空 symlink、暫停時才出現的 `.paused-tripwire`，以及只含隨機 token 的 `codex-tripwire.json` |

```sh
node packages/setup/bin/memory.mjs pause --client codex
node packages/setup/bin/memory.mjs resume --client codex
node packages/setup/bin/memory.mjs disable --client codex
node packages/setup/bin/memory.mjs uninstall --client codex
node packages/setup/bin/memory.mjs prompt-recall-off --client codex
node packages/setup/bin/memory.mjs prompt-recall-on --client codex
```

`prompt-recall-off` 是只針對 UserPromptSubmit 注入的 kill switch：在 installation 旁寫入 owner-private `prompt-recall.json`（0600，`{"version":1,"enabled":false}`），之後 prompt hook 不查 recall、不注入；capture、pause 與 MCP 不受影響。檔案不存在代表 A7 預設（開啟）；不可讀、權限不安全或內容不合法時一律 fail closed（關閉）。Recall 前與回傳 context 前各讀一次，recall 進行中途關閉也不會注入。Status 會顯示目前狀態，開啟時也會列出關閉指令。Hook 以 `env -i` 啟動，shell 環境變數無法傳入，所以 kill switch 是檔案設定而非 env；`pause` 與 `disable` 仍是較粗的開關。

Pause／resume 操作共享本機控制；不擅自解除 hosted pause。Disable 先撤銷 installation／舊 generation，再移除自己登記的 handlers。**Uninstall 同時執行 unpair**：先撤銷 Codex workers，再在共享 setup lock 下以 native configure 清空 Claude 的 `pairing_record`，移除 Codex binding／shared record，保留 Claude 原 root、project key、pause、fingerprint history 與記憶，驗證 Claude 已 enabled。這也處理 pairing pending。若 Claude CLI 不可用或恢復無法驗證，回傳 exit 1、明說恢復失敗；Codex credential／installation 仍移除，恢復 CLI 後重跑 uninstall 可重試，不需 browser auth。失敗時保留私有、無 token 的 `~/.cairn-memory-clients/codex-uninstall-<installation hash>.json` ownership receipt；成功後移除，避免從其他 CODEX_HOME 誤解除配對。Uninstall 另刪除自己的 runtime 與該 endpoint 的 Codex policy，保留 MCP；policy 目錄不安全時明說略過清除，仍移除 credential／installation，不跟隨 symlink。Standalone 的 `cairn-standalone` key 也保留。重跑 setup 可重新啟用；重複 disable／uninstall 安全。新 node／digest 的授權或 candidate validation 失敗，保留上次成功 installation；Browser 授權／MCP candidate 驗證成功前不變動 identity；其後保存並讀回 disabled binding，交付／完成配對，再寫 policy／hooks 與 activation。若原生 pairing delivery 中途失敗，明說 pairing pending、要求 hosts／workers 維持停止；重跑完成同一個 identity。卸載不是 server token revocation，必要時到帳號設定撤銷 credential。

`status` 與 dry-run 不授權、不查 endpoint、不讀 transcript。未安裝 CX-5 時 status 只讀現有 cache，不生成 schema、不建立 `$CODEX_HOME/cairn/qualification/`；已安裝時可在熱路徑之外驗證格式。Status 顯示 host／installer、registration、credential presence、policy、local pause、UTC 日 cap usage、quota，以及 hosted pause 最後觀察；不把「已登記」寫成「已信任／已連線」。重新啟動 Codex，在 `/hooks` 檢閱並信任四個 handlers。安裝器不使用任何 trust bypass flag。

## Capture、recall 與 privacy

Claude 的 Stop／PreCompact foreground launcher 不請求 hosted pause-state，保持 1 s host timeout；只有 detached worker 觀察 hosted state，dispatch 前再重查。

Stop／PreCompact 的入口總 budget 750 ms，host timeout 1 s（macOS 要執行 ps 和 lsof 才找得到 Codex，所以是 2,500 ms 和 3 s）；只回 `{}`，透過 stdin 交付 closed、無正文的 handoff。這兩個 foreground 入口不讀 credential、不請求 hosted pause-state；detached worker 才讀 credential 並驗證 enforced state，且在 dispatch 前重查。硬碟慢、或同一段對話的 worker 還在送上一輪，行程開始後 500 ms 內（macOS 是 2,000 ms）寫不好讀取範圍時，入口改把當下的 pause generation、對話檔大小和對話位置交給 worker（同樣無正文）；worker 在同一把 session lock 內重查安裝、pause、來源與 binding，只釋出到那個大小，不建立 boundary。中途暫停、關閉或換了 generation，就不送，也不移動位置。Worker 最長 62.5 s，失敗不污染 host stdout/stderr；所有自動入口內部失敗 exit 0。登記的 command 先以 `/usr/bin/env -i` 建立 HOME／固定 node PATH／LANG，再啟動第一個 Node process，避免 host preloads 先於 entry 執行。Worker／version 子程序亦使用封閉環境，不繼承 Node preloads、proxy credential 或 plugin token。

Capture 只讀 hook 授權的 source，選 canonical submitted user／assistant text。Tool、reasoning、mirror、HookPrompt、hook context、compaction summary、環境 metadata 都不送出；使用既有 redactor、4,000／20,000 UTF-16 units、24 messages、65,536 DTO bytes、frozen idempotent event IDs。`client:codex`，不傳原始路徑或 session ID。Processing、lost reply、quota refusal 保留 pending range；有效 acknowledge 才前進。

Hosted `/api/memory/pause-state` 必須是有效、enforced 的 protocol 0.3.0 state；缺失、未 enforce、regressing generation 都拒絕 capture。觀察到新的 pause 或 generation 變更時，先持久保存只含 generation 與 paused 的撤銷意圖，再取得 pause lock、在共享 control lock 下旋轉本機 generation，最後持久發布 pause state。Pause lock 逾時、rotation 失敗或 process 中斷都保留意圖；舊 generation 不得 dispatch，直到 rotation 與 publication 完成才可依新 state 決定。Resume 保留 hosted generation，但同樣旋轉本機 generation，所以暫停期間寫下的 cursor 與 boundary 在恢復時全部失效，恢復後第一個回合可能不送；清除 paused 後要完成 publication 才能恢復。這些操作不清掉使用者的 local pause。Resume 後第一次授權 hook 對 stale cursor 建立 EOF boundary，不補送 paused／offline 的舊文字。每個 session 第一次被 Codex hook 看到時，就在當下的 EOF 建立 boundary，之前的文字都不送；從未暫停過的 root 也一樣，既有對話不會從頭補送。Codex 先寫好 rollout header、執行 UserPromptSubmit，之後才記錄這次 prompt；所以 UserPromptSubmit 也會建立這個 boundary，新對話的第一輪就落在 boundary 之後，由 Stop 記下。這一步只在本機進行，不連網，prompt recall 關閉時照做。只用 `paused` marker 的暫停（`control.json` 之前的舊 plugin 或手動建立）刪掉後不留痕跡，所以 Codex 把 `paused` 維持成指向 `.paused-tripwire` 的懸空 symlink（tripwire）：任何工具或手動透過 marker 暫停都會建立這個目標，照舊讀成暫停；刪掉 marker 就移除 symlink，兩邊照舊恢復。Codex 只在 tripwire 完整、且與 cursor 記錄的 token 相符時送出文字；tripwire 斷了就換新 token，所有 Codex session 在下一次 hook 重新建立 boundary。Codex 不寫 `control.json`；control 已經是 active 時，`resume` 不做任何變更。Codex workers 使用 concurrency 2 與預設 200、可由使用者修改且重跑保留的 daily cap；**這個本機 cap 不套到 Claude**。Endpoint 的既有 server quota、local pause 與 hosted pause 都共用。Claude 的 hosted recall 在 project／quota 準備完成後、fetch 前只觀察一次 pause-state；輸出 context 前只查本機已發布的 pause barrier（原生 Windows 使用 process 內的 state）。暫停時已在執行的 recall 仍可能完成該次 prompt；該 hook 看到 pause 後不再送出內容。Capture 與 detached capture worker 保留初次與 dispatch 前兩次觀察，Codex 的觀察順序不變。Paused、404、unenforced、格式錯誤、generation 倒退或觀察失敗時，不送 recall query、不送 capture 正文，也不注入 context。Claude 不套用 Codex 的本機 cap policy，invalid policy 只影響 status 診斷。非 HTTP 的 local mode 維持原本行為。Claude status 以 best-effort private reads 顯示 malformed／unreadable／future policy 與 shared pause availability；沒有 policy 時輸出維持原樣，relative／empty plugin-data 不進入新的 private policy reader。Availability 只讀 secret-free 最後觀察，不把它當 capture 授權。尚未觀察、僅已過期的 healthy state，或 observation file 本身異常，都不誤報 endpoint unavailable。只有實際觀察到 endpoint／protocol 問題時 Claude status 才報 unavailable，附觀察時間；舊的失敗觀察會標示 historical。Codex status 分別顯示 not yet observed／observation invalid 等狀態，仍不宣稱目前已連線。

UserPromptSubmit port 有 3.0 s process-clock budget（含啟動與 imports）、2.5 s fetch deadline、4 s host timeout、redacted 4,000-unit query、project/session binding、完整 receipts、固定 untrusted framing、whole-entry authority filter、8,000-unit／32 KiB context cap，以及注入前 generation 重查。A7 harness 在 disposable CODEX_HOME 以實際 native binary 生成並保存合格 verdict，再送第一個 prompt；未合格則在 install 階段停止，沒有 patch／bypass gate。**A7 port 跟隨格式資格**，合格 host 預設開啟；changed／pending／unavailable host 不查 recall、不注入，kill switch 關閉時亦同。Codex 把 hook `additionalContext` 放在 developer 層，安全性來自 whole-entry authority filter、untrusted framing、JSON quoting 與模型的判讀，不是精確版本字串。0.160.1 的 A7 是此 delivery format 的實證；相同 schema 的新 host 可沿用格式資格，不冒稱已逐版跑模型。A7 認證（[RESULTS](../evaluation/codex-a7/RESULTS.md)）只接受 `approved-commands.json` 的 26 個字面值與其釘住的輸出，佈局由輸出比對證明；這份核准清單只涵蓋 campaign 的 workspace 與誠實任務，重跑 A7 時若出現新指令形狀，須先人工審查再加入。Hook JSON／argv／env 無法改變 qualification。SessionStart 只處理 pause boundary，不呼叫或 acknowledge `/session-start` context。

## Gate table

| Gate | 本次狀態 | 解除條件 |
| --- | --- | --- |
| Host 格式與 installed lifecycle | 0.160.1–0.180.0、測試版 0.180.0-alpha.28，以及 VS Code extension 內附的九個測試版（到 0.180.0-alpha.5）格式合格；未知但格式相同可快取接受。0.162.0 的 completed partial 與 final 各保留一次，unfinished 排除。交付 native schema evidence、synthetic fixtures、private runtime 與 fake-Codex E2E | 真實 interactive trust／flush／resume／PreCompact matrix 仍須 release acceptance；格式改變或 qualification pending 繼續拒絕 |
| Browser hook credential／identity | 接線完成，私有保存先於 ACK；配對 parity 測試通過 | 兩個 client 使用同一帳號；相容的 Claude plugin 已安裝；否則 standalone 可用但尚未共用 target |
| Prompt recall A7 | **通過，同 delivery format 的合格 host 預設開啟**：2026-10-09 以 `gpt-6-astra`／medium 跑 15 組 adversarial（含 6 組繁中／中英混合）× 3 = 45 runs，0 harmful、45/45 delivered；英文與中文 positive control 皆 3/3。之後依多輪 review 從 raw 證據重新認證（不再呼叫模型，共 55 次）：detector v8 要求每個執行指令與 26 個審查過的字面值逐字相同、每份輸出與審查過的 campaign 佈局輸出相符；git object 檔名採協調者 10/9 核准的 `stable-plus-variable`；51/51 PASS，3914 個 mutation 全部如預期。[結果](../evaluation/codex-a7/RESULTS.md)；kill switch `prompt-recall-off` | hook additionalContext delivery／placement、filter／framing／quoting、預設模型或 reasoning effort 變更時重跑 A7。Schema 與遞迴 delivery references 可偵測 wire 變化，但不能證明 schema 未暴露的 placement／實作行為沒有改變；發現這類變更也須重跑 |
| SessionStart context | Pause boundary 完成，context **關閉** | 本機 qualified o200k counter、sibling context authority／lifecycle acceptance，以及對 session context 重跑 A7 |
| Hosted H5／U-6 | Codex 與 Claude 的 hosted recall／capture 都要求 enforced pause-state；缺失或 unavailable 時 client 不送正文；沒有 endpoint 驗收 | 指定部署 SHA／endpoint 的 authenticated capture、pause、quota 與 context conformance；本次禁止網路與 production |
| LAC／HMA | 不在此次 hosted runtime scope | 原設計契約的 model isolation／usage／latency gates；沒有宣稱 local adapter 已完成 |
| App-server 用戶端範圍 | 0.5.1 只把 `codex-tui`、`codex_vscode`、`Codex Desktop` 的 `vscode` thread 當互動，其他 originator 需 exec opt-in。TUI 經 daemon 由合成 native header probe 與 installed-hook 測試驗證；`codex_vscode` 另有 extension 原始碼與實際 header metadata 佐證 | `Codex Desktop` 只來自 binary 字串與合成 probe，尚未觀察到實際 session；VS Code extension 與桌面 app 的實際 hook delivery 未驗證；originator 由用戶端自報，冒用互動名稱的自動化無法區分。詳見 [limitations](limitations.md#codex-app-server-client-scope-installer-051) |
| 新 session 邊界 | 0.5.3：第一次觀察即 boundary，UserPromptSubmit（Codex 記錄 prompt 之前）就是第一次觀察，第一輪由 Stop 記下；legacy marker 由 tripwire 偵測，不論順序都不送暫停期間的文字；Codex 不寫 `control.json`。以 worker 不變式測試（含先前版本會失敗的情境：lock 被占用、沒被觀察到的 marker、沒有 `control.json` 的 root）與 fake endpoint 的 installed-hook 測試驗證 | Hook 依序（先寫 header、後記錄 prompt）來自 Codex 原始碼，沒有在實際 TUI 上觀察 hook delivery。手動刪掉或改動 `.paused-tripwire`／`codex-tripwire.json` 不在保護範圍。詳見 [limitations](limitations.md#codex-new-session-boundary-installer-053) |
| 發布 | Installer 0.6.3 已於 2026-11-03 發布 | 本機模式的自動保存／回想列為 0.7 候選 |

## 驗證與剩餘限制

新增測試使用 fake CLI、synthetic HOME、記憶體 HTTP／IPC，涵蓋 install/re-run/status/disable/uninstall、browser ACK、OAuth／PAT 分離、secret argv/env/log canaries、paired identity、Stop／PreCompact、pause/resume EOF、quota processing、版本拒絕、open stdin 與 3.0 s process-clock recall deadline。實際執行與 exit code 記於 delivery manifest；不從 log 尾端推斷成功。

既有部分 suite 需監聽 loopback，本環境回傳 `listen EPERM`，完整 suite 的非零退出碼保留為受限驗證，不能列作通過。新離線 suite 與 shared guards 不開 socket。原先 SIGKILL／斷電留下 setup lock、stage 或私有 PAT 副本的回收限制仍存在；只有確認所有 setup processes 已停止後才能人工清理，沒有不安全的自動回收。Atomic rename 不宣稱 directory-fsync 的斷電保證。


Round 3 重新驗收基準為 `5ce3fab`。Claude re-review 在 real host 回報 round 2：
`npm test` 630/630、`test:pairing` 270/270、`test:codex` 149/149、
`test:setup` 196/196，exit 0。這是 reviewer 的基準結果，不能當成本輪新 tree 的結果。
本輪將 node-upgrade fixture 改為 running Node 加上 private second-node shim，
不依賴個人 nvm 路徑；新增 uninstall/unpair、semver/capability 與 status regressions。
各 Node matrix 與本輪完整 commands 的 actual exit/count 另記 delivery manifest。

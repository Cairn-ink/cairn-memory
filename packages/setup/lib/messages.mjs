import { formatChanged, formatUnread } from '../runtime/integrations/codex/installed-state.mjs';
// All user-facing installer text. Approved 0.5.0 copy with verified safety adjustments.
import { DEFAULT_ENDPOINT, LOCAL_CAPTURE_FLAG } from './constants.mjs';
import { shellArgument } from './output.mjs';
const legacyProviderDisclosure = {
  en: "The installed local engine uses a key from the MCP server’s environment. Saved conversations go to OpenAI only with --raw-semantic or an explicit --context-embedder configuration. The --no-context-semantic option turns off embeddings only. With a key, recall and other model features can still send memory text to OpenAI.",
  zh: "目前安裝的本機引擎會使用 MCP server 環境中的金鑰。只有使用 --raw-semantic 或明確設定 --context-embedder 時，才會把保存的對話傳給 OpenAI。--no-context-semantic 只會關閉 embeddings。有金鑰時，回想和其他模型功能仍可能把記憶文字傳給 OpenAI。",
};

const localPrivacyIntro = {
  en: "Memory stays on this computer. Setup sends no user data.",
  zh: "記憶留在這台電腦，安裝程式不會傳送你的資料。",
};
const upgradedProviderDisclosure = {
  en: "sends memory text to OpenAI for embeddings when saving or correcting memories. Semantic recall sends the recall query for embeddings. These requests require recorded consent and an OpenAI key in the Cairn MCP server’s environment. Conversation capture builds Cards locally. No saved conversation text is sent for extraction. Keyless installs send nothing to OpenAI. Run setup --local with OPENAI_API_KEY to record consent. If you add the key later, run setup --local again with the key to enable embeddings. Semantic search costs up to an estimated US$1 per day per running Cairn server.",
  zh: "在儲存或更正記憶時，會把記憶文字傳給 OpenAI 並轉成 embeddings。語意回想會傳送查詢文字來產生 embeddings。Cairn 必須已記錄你的同意，而且 MCP server 的環境中有 OpenAI 金鑰，才會送出這些請求。對話擷取會在本機建立卡片，不會把已保存的對話文字傳出去做擷取。無金鑰的安裝不會傳送任何資料給 OpenAI。在有設定 OPENAI_API_KEY 的環境執行 setup --local，就會記錄你的同意。如果事後才加上金鑰，請帶著金鑰再跑一次 setup --local 才能啟用 embeddings。語意搜尋的費用，每個執行中的 Cairn server 每天預估上限約 US$1。",
};
const legacyCutoverDisclosure = {
  en: `${legacyProviderDisclosure.en}\nAfter you confirm the cutover, the upgraded local engine ${upgradedProviderDisclosure.en}`,
  zh: `${legacyProviderDisclosure.zh}\n確認切換後，新版的本機引擎${upgradedProviderDisclosure.zh}`,
};
const localProviderDisclosure = {
  en: `The upgraded local engine ${upgradedProviderDisclosure.en}\nThe previous local engine uses a key from the MCP server’s environment. On that engine, saved conversations go to OpenAI only with --raw-semantic or an explicit --context-embedder configuration. On the previous engine, --no-context-semantic turns off embeddings only. With a key, recall and other model features can still send memory text to OpenAI.`,
  zh: `新版的本機引擎${upgradedProviderDisclosure.zh}\n舊版的本機引擎會使用 MCP server 環境中的金鑰。舊版只有在用 --raw-semantic 啟用，或明確設定 --context-embedder 時，才會把保存的對話傳給 OpenAI。在舊版引擎上，--no-context-semantic 只會關閉 embeddings。有金鑰時，回想和其他模型功能仍可能把記憶文字傳給 OpenAI。`,
};
const localCaptureSetupNotice = {
  en: "{client} local capture: on by default. Conversation text from this tool's sessions on this computer is saved as plaintext Raw in the local store, without a key or model calls. Forgetting or correcting a memory hides the messages recorded within 30 minutes of its save time, and in some cases the whole conversation; this can include unrelated text and miss other conversations about the same subject. To remove one, use raw list, then raw delete <conversation-id> (preview); add --yes to delete. Turn off with setup --local --no-capture or config --local-capture off. If you chose off on first install, turn it on with setup --local --capture. Otherwise, before upgrading, you can turn capture back on with config --local-capture on. After upgrading, you cannot turn it back on.",
  zh: "{client} 本機擷取預設開啟，會把這台電腦上該工具的對話文字，以明文 Raw 存進本機資料庫，不需要金鑰，也不呼叫模型。忘記或更正記憶時，也會隱藏記憶保存時間前後 30 分鐘內記錄的訊息，有時會隱藏整段對話，其中可能包含無關的內容，也可能漏掉其他談到相同主題的對話。要移除對話，先用 raw list，再用 raw delete <conversation-id> 預覽；加上 --yes 才會刪除。關閉方式：setup --local --no-capture 或 config --local-capture off。第一次安裝時若選擇關閉，可用 setup --local --capture 開啟。其他情況，升級前可用 config --local-capture on 重新開啟。升級後無法重新開啟擷取。",
};

export const messages = {
  local_client_directory_unsafe: {
    en: "The local memory directory is unsafe.",
    zh: "本機記憶目錄不安全。",
  },
  client_writable: {
    en: "Other accounts on this computer could change {path}.\nchmod go-w {path}",
    zh: "這台電腦上的其他帳號可能會更改 {path}。\nchmod go-w {path}",
  },
  client_not_saving: {
    en: "Cairn may not be saving your {client} conversations.",
    zh: "{client} 的對話現在可能沒有存下來。",
  },
  installation_unverified: {
    zh: "記憶已設定。Cairn 尚未確認這個工具的連線狀態，請在工具中試用記憶後再檢查。",
    en: "Memory is configured. Cairn could not verify this tool's connection indicator. Try a memory tool and check again.",
  },
  handoff_option: {
    zh: "臨時交辦請使用 npx @cairn-ink/memory@latest setup --cloud --handoff。",
    en: "Use npx @cairn-ink/memory@latest setup --cloud --handoff for temporary tasks.",
  },
  handoff_windows: {
    zh: "? Windows 的 Codex 尚未支援自動記憶。要為 Codex 加入臨時交辦嗎？ (y/N) ",
    en: "? Codex on Windows has no automatic memory yet. Add temporary tasks to Codex? (y/N) ",
  },
  handoff_dry: {
    zh: "臨時交辦會另行請你授權，並在選取的工具中加入獨立的 MCP 和收件提醒。",
    en: "Temporary tasks ask for separate approval and add a dedicated MCP server and reply hooks to the selected tools.",
  },
  handoff_desktop: {
    zh: "找到 {client} 的桌面設定，找不到命令列工具。這次只設定臨時交辦，不會安裝自動記憶。請先關閉應用程式。",
    en: "Found the {client} desktop profile without its CLI. Setup can add temporary tasks only. Automatic memory will stay unchanged. Close the app first.",
  },
  handoff_desktop_confirm: {
    zh: "? 要在上面的桌面設定加入交辦和收件提醒嗎？ (y/N) ",
    en: "? Add temporary tasks and reply hooks to the listed desktop profile(s)? (y/N) ",
  },
  handoff_desktop_login: {
    zh: "請登入已連上收件助理的 Cairn 帳號。任務保留 7 天。",
    en: "Sign in to the Cairn account with your receiving assistants. Tasks are kept for 7 days.",
  },
  handoff_no_profile: {
    zh: "找不到可安全更新的桌面設定。請先開啟 Claude Code 或 Codex 完成初始設定，關閉後再試。也可以安裝對應的命令列工具。",
    en: "No supported desktop profile could be updated safely. Finish first-time setup in Claude Code or Codex, close the app and retry, or install its CLI.",
  },
  handoff_login: {
    zh: "請用記憶服務的同一個 Cairn 帳號確認臨時交辦。只將你指定的任務交給助理，訊息保留 7 天。",
    en: "Confirm temporary tasks with the same Cairn account as memory. Send only the work you choose. Messages stay for 7 days.",
  },
  handoff_ready: {
    zh: "已為 {client} 設定臨時交辦。請重新開啟程式，依提示允許收件提醒。更新後可能要再允許一次。沒允許就不會收到提醒。接著開新對話問「Cairn 可以交辦給誰？」",
    en: "Temporary tasks are set up for {client}. Reopen the app and approve reply notifications when prompted. An update may ask you to approve them again. Without approval, you won’t get reminders. In a new chat, ask “Who can I send a task to through Cairn?”",
  },
  handoff_saved: {
    zh: "{client} 臨時交辦已設定。這次只檢查本機設定，還沒測試能否送達。請回到交辦時的對話，試著問「請幫我查一下，上次交辦的事有回覆了嗎？」閒置時，可能要等下次提問才會看到提醒。",
    en: "{client} temporary tasks configured locally. Delivery was not tested. Return to the conversation where you sent the task and try asking “Can you check whether my last task has a reply?” If the app is idle, you may see the reminder when you next send a message.",
  },
  handoff_check: {
    zh: "請檢查 {client} 的臨時交辦設定。記憶和交辦分開授權。要修復交辦，請執行 npx @cairn-ink/memory@latest setup --cloud --handoff，重新開啟程式後問「Cairn 可以交辦給誰？」",
    en: "Check temporary tasks in {client}. Memory and task permissions are separate. To repair task setup, run npx @cairn-ink/memory@latest setup --cloud --handoff, reopen the app and ask “Who can I send a task to through Cairn?”",
  },
  handoff_missing: {
    zh: "之前已連過臨時交辦，但目前的 {client} 設定檔找不到這項設定。請先確認使用的是哪個設定檔。要補上交辦功能，請執行 npx @cairn-ink/memory@latest setup --cloud --handoff，再重新開啟程式。",
    en: "You previously set up temporary tasks, but they’re missing from this {client} profile. Check which profile you’re using. To add temporary tasks, run npx @cairn-ink/memory@latest setup --cloud --handoff and reopen the app.",
  },
  handoff_failed: {
    zh: "臨時交辦沒有裝完。請確認 Cairn 已開放此功能，再執行一次同樣的指令。已完成的記憶設定會保留。",
    en: "Temporary task setup did not finish. Check access in Cairn, then run the same command again. Completed memory setup is preserved.",
  },
  handoff_left: {
    zh: "這個檔可能還留著一點臨時交辦的設定，沒辦法確認，請自己看一下：{path}",
    en: "This file may still hold part of the temporary task settings. Setup could not confirm it, so please look at it yourself: {path}",
  },
  handoff_busy: {
    zh: "臨時交辦沒有裝完：Claude Code 或 Codex 一直在改同一個設定檔。請再執行一次同樣的指令，不用關掉它們。已完成的記憶設定會保留。",
    en: "Temporary task setup did not finish: Claude Code or Codex kept changing the same settings file. Run the same command again. You do not need to close them. Completed memory setup is preserved.",
  },
  handoff_account: {
    zh: "無法確認記憶和臨時交辦使用相同帳號及網址。請加上 --reauthorize 重試，並登入同一個 Cairn 帳號。",
    en: "Could not confirm the same account and endpoint for memory and tasks. Retry with --reauthorize and use the same Cairn account.",
  },
  handoff_reuse: {
    zh: "? 無法自動核對先前的記憶帳號。你確定臨時交辦使用同一個 Cairn 帳號，並要沿用嗎？ (y/N) ",
    en: "? We could not verify the existing memory account. Are you sure the saved task connection uses that account and you want to reuse it? (y/N) ",
  },
  handoff_denied: {
    zh: "臨時交辦尚未授權。已完成的記憶設定會保留。",
    en: "Temporary tasks were not approved. Completed memory setup is preserved.",
  },
  "codex_last_capture": {
    "zh": "  上次成功保存：{date}（本機時間）",
    "en": "  Last successful capture: {date} (local time)"
  },
  "codex_last_capture_none": {
    "zh": "  · 沒有存過任何一則 Codex 對話的紀錄。",
    "en": "  · There is no record of a saved Codex conversation yet."
  },
  "engine_bundle_invalid": {
    "zh": "本機引擎套件損壞，請重新下載安裝程式。",
    "en": "The local engine bundle is invalid. Download the installer again."
  },
  "engine_bundle_stale": {
    "zh": "本機引擎套件已過期，請重新產生套件。",
    "en": "The local engine bundle is stale. Rebuild the bundle."
  },
  "engine_bundle_sha_drift": {
    "zh": "本機引擎封裝雜湊不同；所有檔案內容均已驗證相同。",
    "en": "Engine archive hash changed; every file's content is identical."
  },
  "local_engine_installing": {
    "zh": "正在安裝本機記憶引擎……",
    "en": "Installing the local memory engine…"
  },
  "local_repair_too_large": {
    "zh": "修復後的本機安裝紀錄會超過 64 KiB 上限。安裝程式已在變更工具註冊前停止。",
    "en": "The repaired local installation record would exceed the 64 KiB limit. Setup stopped before changing client registrations."
  },
  "local_engine_install_failed": {
    "zh": "本機引擎安裝失敗，已保留安裝檔案。請重跑 setup --local。",
    "en": "Local engine installation failed. Files were kept. Rerun setup --local."
  },
  "local_engine_verification_failed": {
    "zh": "本機引擎驗證失敗，已保留安裝檔案。請重跑 setup --local。",
    "en": "Local engine verification failed. Files were kept. Rerun setup --local."
  },
  "cap_pending": {
    "zh": "  新上限 {cap} 將於下次每日重置套用；Claude Code 不受影響。",
    "en": "  New limit {cap} takes effect at the next daily reset; Claude is unaffected."
  },
  "cap_pending_reached": {
    "zh": "  今天上限已達；新上限 {cap} 將於下次每日重置套用。",
    "en": "  Today's limit is reached; new limit {cap} applies at the next daily reset."
  },
  "cap_policy_conflict": {
    "zh": "每日上限與既有設定衝突，Codex 自動記憶已停用。",
    "en": "The daily limit conflicts with existing settings. Codex memory was disabled."
  },
  "host_format_status": {
    "zh": "{observed}{kind}：Codex {version}：格式已驗證",
    "en": "{observed}{kind}: Codex {version}: format qualified"
  },
  "last_observed_prefix": {
    "zh": "最近偵測到的 ",
    "en": "last observed "
  },
  "recall_per_host": {
    "zh": "只對已驗證的工具開啟",
    "en": "on for verified hosts only"
  },
  "clients_missing": {
    "zh": "找不到 Claude Code 或 Codex。\n" +
      "  沒有改動任何設定。\n" +
      "  先安裝一個工具：https://code.claude.com/docs/en/setup",
    "en": "Neither Claude Code nor Codex was found.\n" +
      "  Nothing was changed.\n" +
      "  Install a tool first: https://code.claude.com/docs/en/setup"
  },
  "client_missing": {
    "zh": "{client}：沒有安裝（找不到指令）",
    "en": "{client}: not installed (command not found)"
  },
  "handoff_cli_missing": {
    "zh": "找不到 {client} 的命令列工具。",
    "en": "CLI for {client}: not installed or not on PATH."
  },
  "sudo_root": {
    "zh": "你用了 sudo。這樣 Cairn 會裝給系統管理員（root），不是你平常的帳號（{user}），你自己打開 Claude Code 或 Codex 時不會有作用。",
    "en": "You used sudo. Cairn would then be set up for the administrator account (root), not for yours ({user}), and it would do nothing in your own Claude Code or Codex."
  },
  "sudo_continue": {
    "zh": "? 還是要裝給 root？ (y/N) ",
    "en": "? Set it up for root anyway? (y/N) "
  },
  "sudo_stopped": {
    "zh": "好，沒有改動任何東西。請不要加 sudo，再跑一次：",
    "en": "OK. Nothing was changed. Run it again without sudo:"
  },
  "clients_declined": {
    "zh": "好，這次沒有連接任何工具，也沒有改動任何設定。",
    "en": "OK. No tools were connected and nothing was changed."
  },
  "codex_setup_skipped": {
    "zh": "這個 Codex 版本還不支援自動記憶，這次只裝 Claude Code。\n" +
      "  Codex 更新後再執行一次 setup。",
    "en": "This Codex version does not support automatic memory. Only Claude Code is set up.\n" +
      "  Update Codex, then run setup again."
  },
  "authorization_shared": {
    "zh": "已交付本次瀏覽器授權，token 僅在此 run 的記憶體共用。",
    "en": "This run's browser authorization delivered; the token is shared in memory only."
  },
  "authorization_reused": {
    "zh": "✓ 沿用 Codex 的登入（有效到 {date}）",
    "en": "✓ Reusing Codex's sign-in (valid until {date})"
  },
  "credential_replaced": {
    "zh": "  舊的登入不會自動撤銷；不再使用的話，到 {url} 撤銷。",
    "en": "  The old sign-in is not revoked. Revoke it at {url}."
  },
  "codex_inspection_skipped": {
    "zh": "略過 Codex：{reason}\n" +
      "  Claude Code 照常安裝，Codex 沒有改動。\n" +
      "  修好後執行：\n" +
      "npx @cairn-ink/memory setup --client codex",
    "en": "Skipping Codex: {reason}\n" +
      "  Claude Code can continue. Codex is unchanged.\n" +
      "  After fixing it, run:\n" +
      "npx @cairn-ink/memory setup --client codex"
  },
  "codex_config_unsafe": {
    "zh": "Codex 設定檔權限不安全，或它是連結，所以沒有動它。",
    "en": "Codex settings have unsafe permissions or are a link. The file was not changed."
  },
  "authorization_endpoint_conflict": {
    "zh": "Claude Code 和 Codex 連到不同的 Cairn，無法共用記憶。",
    "en": "Claude Code and Codex use different Cairn servers and cannot share memory."
  },
  "authorization_delivered_endpoint_conflict": {
    "zh": "本次已交付登入，但另一個工具連到不同的 Cairn。",
    "en": "This run already delivered a sign-in, but the other tool uses a different Cairn."
  },
  "authorization_credential_unavailable": {
    "zh": "無法確認 Codex 原本的登入還能用。",
    "en": "Cannot confirm that the saved Codex sign-in is still usable."
  },
  "codex_windows_skipped": {
    "zh": "Windows 上的 Codex 還不支援自動記憶，這次只裝 Claude Code。\n" +
      "  要手動使用：\n" +
      "npx @cairn-ink/memory setup --client codex",
    "en": "Automatic memory is not supported for Codex on Windows yet.\n" +
      "  Only Claude Code is set up.\n" +
      "  For manual tools:\n" +
      "npx @cairn-ink/memory setup --client codex"
  },
  "authorization_manual_unsupported": {
    "zh": "--manual-token 只能用在單一工具。",
    "en": "--manual-token can only be used with a single tool."
  },
  "codex_fallback_disclosure": {
    "zh": "這個 Codex 版本還不支援自動記憶，只能加入 Cairn 工具手動存取記憶。",
    "en": "This Codex version supports only manual memory through the Cairn tools."
  },
  "connect_codex_mcp": {
    "zh": "? 加入 Cairn 工具到 Codex？ (y/N) ",
    "en": "? Add the Cairn tools to Codex? (y/N) "
  },
  "connect_claude": {
    "zh": "? 連接 Claude Code？ (Y/n) ",
    "en": "? Connect Claude Code? (Y/n) "
  },
  "connect_codex": {
    "zh": "? 連接 Codex？ (y/N) ",
    "en": "? Connect Codex? (y/N) "
  },
  "connect_codex_shared": {
    "zh": "? 連接 Codex，和 Claude Code 共用記憶？ (y/N) ",
    "en": "? Connect Codex and share Claude Code's memory? (y/N) "
  },
  "codex_format_pending": {
    "zh": "自動記憶暫停中：這個 Codex 版本（{version}）還沒驗證完。\n" +
      "  重新檢查：\n" +
      "npx @cairn-ink/memory status --client codex",
    "en": "Automatic memory is paused: Codex {version} has not been verified yet.\n" +
      "  Recheck:\n" +
      "npx @cairn-ink/memory status --client codex"
  },
  "codex_format_unavailable": {
    "zh": "自動記憶暫停中：無法驗證這個 Codex 版本（{version}）。\n" +
      "  重新檢查：\n" +
      "npx @cairn-ink/memory status --client codex",
    "en": "Automatic memory is paused: Codex {version} could not be verified.\n" +
      "  Recheck:\n" +
      "npx @cairn-ink/memory status --client codex"
  },
  "codex_format_unchecked": {
    "zh": "這個 Codex 版本（{version}）還沒檢查過，對話照常存。\n" +
      "  重新檢查：\n" +
      "npx @cairn-ink/memory status --client codex",
    "en": "This Codex version ({version}) has not been checked yet. Conversations are saved as usual.\n" +
      "  Check again:\n" +
      "npx @cairn-ink/memory status --client codex"
  },
  // Status can look at more than one Codex, so it names the version.
  "codex_format_changed": {
    "zh": formatChanged.zh.replace("Codex", "Codex {version}"),
    "en": formatChanged.en.replace("Codex", "Codex {version}")
  },
  "codex_format_unread": formatUnread,
  "codex_stopped_current": {
    "zh": "{count} 段對話停在讀不懂的地方，更新 Cairn 後會接著存。",
    "en": "{count} conversations stopped where the format is unknown. They continue after an update of Cairn."
  },
  "codex_stopped_refused": {
    "zh": "{count} 段對話不存：Codex 標了不要保存。",
    "en": "{count} conversations are not saved: Codex marked them as not to be kept."
  },
  "codex_stopped_older": {
    "zh": "{count} 段對話停在舊版 Cairn 讀不懂的地方，不會再接。新開的對話會正常存。",
    "en": "{count} conversations stopped at a format that an older Cairn did not know. They do not continue. New conversations are saved as usual."
  },
  "codex_phase_failed": {
    "zh": "Codex 沒有安裝完成。",
    "en": "Codex setup did not finish."
  },
  "codex_host_unqualified": {
    "zh": "這個 Codex 版本還不支援自動記憶。\n" +
      "  更新 Codex 後再執行一次 setup。",
    "en": "This Codex version does not support automatic memory yet.\n" +
      "  Update Codex, then run setup again."
  },
  "codex_browser_required": {
    "zh": "這個 Cairn 伺服器還不支援瀏覽器登入，Codex 自動記憶需要它。\n" +
      "  請先更新伺服器的登入功能，再執行一次 setup。",
    "en": "This Cairn server does not support the browser sign-in Codex memory needs.\n" +
      "  Update the server to support browser sign-in, then run setup again."
  },
  "codex_hooks_status": {
    "zh": "  {state}",
    "en": "  {state}"
  },
  "codex_runtime_version": {
    "zh": "安裝器 {version}；本機 Codex {host}",
    "en": "Installer {version}; local Codex {host}"
  },
  "codex_hosted_pause_status": {
    "zh": "  · Cairn 帳號端：{state}（上次看到的狀態）",
    "en": "  · Cairn account: {state} (last observed)"
  },
  "codex_hooks_trust": {
    "zh": "  請確認已在 Codex 的 /hooks 允許 Cairn 的 4 個項目（這裡無法檢查）。",
    "en": "  Make sure the 4 Cairn entries are allowed in Codex /hooks (not checked here)."
  },
  "codex_hooks_policy": {
    "zh": "  · 記憶：{pause}{shared}\n" +
      "  · 今日 {used} / {cap}",
    "en": "  · Memory: {pause}{shared}\n" +
      "  · Today {used} / {cap}"
  },
  "codex_hooks_dry": {
    "zh": "預演：安裝私有版本 runtime 與 user hooks.json；browser credential 存於 cairn/credential.json（0600）；MCP 預設 OAuth。",
    "en": "Dry run: private versioned runtime and user hooks.json; browser credential in cairn/credential.json (0600); MCP defaults to OAuth."
  },
  "codex_hooks_ready": {
    "zh": "✓ Codex 自動記憶已安裝",
    "en": "✓ Codex automatic memory installed"
  },
  "codex_hook_plaintext": {
    "zh": "  Codex 的登入資訊存在只有你能讀的檔案裡，沒有加密。",
    "en": "  Codex keeps this sign-in in a file only you can read. It is not encrypted."
  },
  "codex_standalone_kept": {
    "zh": "Codex 目前用自己的記憶，這次不改，避免舊記憶對不上。\n" +
      "  要共用：關閉兩個工具，執行 uninstall --client codex，再執行 setup。",
    "en": "Codex keeps its own memory so existing project memories remain addressable.\n" +
      "  To share: close both tools, run uninstall --client codex, then setup."
  },
  "codex_unpair_failed": {
    "zh": "✗ Codex 已移除，但無法確認 Claude Code 已恢復成單獨使用。\n" +
      "  Codex 的登入和設定已刪除；Claude Code 的記憶身分沒有改動。\n" +
      "  保持兩個工具關閉，確認 claude 指令能執行後，再跑一次：\n" +
      "npx @cairn-ink/memory uninstall --client codex",
    "en": "✗ Codex was removed, but Claude Code's standalone setup couldn't be confirmed.\n" +
      "  Codex's sign-in and settings were deleted. Claude Code's memory ID is kept.\n" +
      "  Keep both tools closed, make sure the claude command runs, then run again:\n" +
      "npx @cairn-ink/memory uninstall --client codex"
  },
  "codex_policy_cleanup_unsafe": {
    "zh": "有一個 Cairn 設定檔權限不安全，沒有刪它；其他都已移除。",
    "en": "An optional Cairn settings file is unsafe and was kept. The rest was removed."
  },
  "codex_standalone": {
    "zh": "Claude Code 外掛無法共用，Codex 會用自己的記憶。",
    "en": "The Claude Code plugin cannot share memory. Codex uses its own memory."
  },
  "codex_pairing_pending": {
    "zh": "  兩個工具的記憶連結做到一半。請保持 Claude Code 和 Codex 關閉。",
    "en": "  Memory pairing is incomplete. Keep Claude Code and Codex closed."
  },
  "codex_existing_pair_kept": {
    "zh": "Claude Code 外掛目前無法確認，Codex 繼續用原本共用的記憶。",
    "en": "The Claude Code plugin cannot be checked. Codex keeps its shared memory."
  },
  "codex_shared_pause_availability": {
    "zh": "共用暫停開關最後觀察：{state}；Codex 與 Claude 都需要伺服器強制執行。",
    "en": "Shared pause gate last observation: {state}; Codex and Claude both require enforced state."
  },
  "codex_prompt_recall_status": {
    "zh": "  · 提問時找回記憶：{state}",
    "en": "  · Find memories when you ask: {state}"
  },
  "codex_startup_gate": {
    "zh": "SessionStart 建立暫停時的檔案結尾界線；啟動時的記憶注入尚未通過本機斷詞器與相關內容驗收，保持關閉。",
    "en": "SessionStart establishes the pause EOF boundary; startup context stays disabled pending a local tokenizer and sibling context acceptance."
  },
  "input_cancelled": {
    "zh": "已取消。",
    "en": "Cancelled."
  },
  "claude_manual": {
    "zh": "請在 Claude Code 裡依序輸入：",
    "en": "Run these commands inside Claude Code:"
  },
  "configuration_incomplete": {
    "zh": "Claude Code 的設定沒有存完整。\n" +
      "  在 Claude Code 輸入 /plugin configure cairn-memory@cairn-memory 補上。",
    "en": "Claude Code settings were not fully saved.\n" +
      "  Type /plugin configure cairn-memory@cairn-memory in Claude Code to complete them."
  },
  "help": {
    "zh": "用法：\n" +
      "npx @cairn-ink/memory <指令> [選項]\n" +
      "\n" +
      "常用指令：setup、status、pause、resume、uninstall、config\n" +
      "  daemon status|stop --local  查看或停止共用伺服器（Linux）\n" +
      "  setup --cloud --handoff  連接記憶並設定臨時交辦\n" +
      "  --client claude|codex  只操作其中一個工具\n" +
      "  --endpoint URL        指定 Cairn 網址（預設 {defaultEndpoint}）\n" +
      "  --codex-daily-cap N    Codex 每日自動記憶上限（1–100000）\n" +
      "  --codex-capture-exec on|off  Codex 自動工作的記憶（預設 off）\n" +
      "  --verbose             顯示技術細節\n" +
      "  --lang zh|en          選擇語言\n" +
      "  --dry-run             只檢查，不改動\n" +
      "  --agree-card-embeddings  同意本機卡片與查詢的 v2 embeddings 說明（setup --local）\n" +
      "  --no-browser          自行開啟瀏覽器\n" +
      "  --no-clipboard        不複製一次性代碼\n" +
      "  --manual-token        手動貼上存取碼\n" +
      "  --reauthorize         重新登入\n" +
      "\n" +
      "修改上限：\n" +
      "npx @cairn-ink/memory config --codex-daily-cap 200\n" +
      "\n" +
      "  要關閉提問回想：\n" +
      "npx @cairn-ink/memory prompt-recall-off --client codex",
    "en": "Usage:\n" +
      "npx @cairn-ink/memory <command> [options]\n" +
      "\n" +
      "Commands: setup, status, pause, resume, uninstall, config\n" +
      "  daemon status|stop --local  Inspect or stop shared servers (Linux)\n" +
      "  setup --cloud --handoff  Connect memory and temporary tasks\n" +
      "  --client claude|codex  Act on one tool only\n" +
      "  --endpoint URL        Cairn URL (default {defaultEndpoint})\n" +
      "  --codex-daily-cap N    Codex daily automatic memory limit (1-100000)\n" +
      "  --codex-capture-exec on|off  Memory for Codex automation (default off)\n" +
      "  --verbose             Show technical details\n" +
      "  --lang zh|en          Choose language\n" +
      "  --dry-run             Inspect without changing anything\n" +
      "  --agree-card-embeddings  Accept v2 embedding consent (setup --local)\n" +
      "  --no-browser          Open the browser yourself\n" +
      "  --no-clipboard        Do not copy the one-time code\n" +
      "  --manual-token        Paste an access token manually\n" +
      "  --reauthorize         Sign in again\n" +
      "\n" +
      "Change limit:\n" +
      "npx @cairn-ink/memory config --codex-daily-cap 200\n" +
      "\n" +
      "  To turn prompt recall off:\n" +
      "npx @cairn-ink/memory prompt-recall-off --client codex"
  },
  "unknown_command": {
    "zh": "不認得這個指令或選項。用法：\n" +
      "npx @cairn-ink/memory --help",
    "en": "Unknown command or option. Use:\n" +
      "npx @cairn-ink/memory --help"
  },
  "node_required": {
    "zh": "需要 Node.js 22.16 以上。更新 Node.js 後再執行一次。",
    "en": "Node.js 22.16 or later is required. Update Node.js and retry."
  },
  "node_windows": {
    "zh": "這個 Node 版本在你的 Windows 上有問題，Cairn 會存不了。請更新 Node（22 版要 22.17 以上，24 版要 24.2 以上），再跑一次。",
    "en": "This Node.js version has a problem on your Windows, and Cairn would not be able to save. Update Node.js (version 22 to 22.17 or later, version 24 to 24.2 or later), then run this again."
  },
  "claude_missing": {
    "zh": "找不到 claude 指令。先安裝：https://code.claude.com/docs/en/setup",
    "en": "claude CLI not found on PATH. Install Claude Code: https://code.claude.com/docs/en/setup"
  },
  "claude_available": {
    "zh": "Node.js 與 Claude Code 可用",
    "en": "Node.js and Claude Code are available."
  },
  "claude_list_required": {
    "zh": "Claude Code 版本太舊，看不到外掛狀態。請更新後再試。",
    "en": "Claude Code is too old to read plugin status. Update it and retry."
  },
  "added": {
    "zh": "已加入",
    "en": "added"
  },
  "absent": {
    "zh": "未設定",
    "en": "absent"
  },
  "plugin_absent": {
    "zh": "  ✗ 外掛沒有安裝\n" +
      "  安裝：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  ✗ Plugin is not installed\n" +
      "  Install:\n" +
      "npx @cairn-ink/memory setup"
  },
  "enabled": {
    "zh": "已啟用",
    "en": "enabled"
  },
  "disabled": {
    "zh": "停用",
    "en": "disabled"
  },
  "plugin_load_error": {
    "zh": "外掛載入失敗。\n" +
      "  在 Claude Code 輸入 /plugin 查看原因。",
    "en": "The plugin failed to load.\n" +
      "  Check /plugin in Claude Code for the cause."
  },
  "configured": {
    "zh": "已設定",
    "en": "configured"
  },
  "configuration_unavailable": {
    "zh": "無法讀取外掛設定（Claude Code 版本可能太舊）。",
    "en": "Cannot read plugin settings (Claude Code may be too old)."
  },
  "legacy_present": {
    "zh": "還有舊版 Cairn MCP 設定，可能出現重複工具。\n" +
      "  移除：\n" +
      "claude mcp remove cairn",
    "en": "Old Cairn MCP settings may create duplicate tools.\n" +
      "  Remove:\n" +
      "claude mcp remove cairn"
  },
  "status_unverified": {
    "zh": "這裡只讀本機設定，沒有實際連線測試。\n" +
      "詳細資料：\n" +
      "npx @cairn-ink/memory status --verbose",
    "en": "Only local settings were read; no connection was tested.\n" +
      "Details:\n" +
      "npx @cairn-ink/memory status --verbose"
  },
  "dry_run": {
    "zh": "預演：只檢查，不修改",
    "en": "Dry run: inspect only, no changes."
  },
  "dry_checks": {
    "zh": "1. 檢查 Node ≥22.16 與 claude CLI",
    "en": "1. Check Node ≥22.16 and claude CLI."
  },
  "dry_authorize": {
    "zh": "4. 在瀏覽器登入 Cairn（或用 --manual-token 貼上存取碼）",
    "en": "4. Sign in to Cairn in a browser (or paste a token with --manual-token)"
  },
  "dry_manual": {
    "zh": "5. 由 Claude Code 詢問 endpoint 與 token",
    "en": "5. Configure endpoint and token inside Claude Code."
  },
  "dry_restart": {
    "zh": "7. 重新啟動 Claude Code",
    "en": "7. Restart Claude Code."
  },
  "installed": {
    "zh": "已安裝",
    "en": "installed"
  },
  "dry_legacy": {
    "zh": "預演不檢查舊版 MCP 設定（那需要連網）。",
    "en": "Dry run does not check old MCP settings (that may connect to the network)."
  },
  "tty_required": {
    "zh": "安裝需要在終端機裡回答幾個問題。",
    "en": "Setup needs you to answer a few questions in a terminal."
  },
  "tty_confirmation_required": {
    "zh": "安裝需要在終端機裡確認這次連接。",
    "en": "Setup needs a terminal to confirm this connection."
  },
  "confirmation_retry": {
    "zh": "  請在終端機執行：\n" +
      "npx @cairn-ink/memory setup --endpoint {endpointArg} --reauthorize",
    "en": "  Run this command in a terminal:\n" +
      "npx @cairn-ink/memory setup --endpoint {endpointArg} --reauthorize"
  },
  "claude_manual_required": {
    "zh": "這個 Claude Code 版本不能自動安裝外掛。",
    "en": "This Claude Code version cannot install plugins automatically."
  },
  "claude_capabilities_required": {
    "zh": "Claude Code 版本太舊，無法安全地儲存登入。\n" +
      "  更新 Claude Code 後再執行一次。",
    "en": "Claude Code is too old to save a sign-in safely.\n" +
      "  Update Claude Code, then run setup again."
  },
  "marketplace_update_required": {
    "zh": "Claude Code 版本太舊，無法安全更新外掛來源。\n" +
      "  更新 Claude Code 後再執行一次。",
    "en": "Claude Code is too old to update the plugin source safely.\n" +
      "  Update Claude Code, then run setup again."
  },
  "plugin_update_required": {
    "zh": "Claude Code 版本太舊，無法安全更新外掛。\n" +
      "  更新 Claude Code 後再執行一次。",
    "en": "Claude Code is too old to update the plugin safely.\n" +
      "  Update Claude Code, then run setup again."
  },
  "marketplace_ready": {
    "zh": "Marketplace 已就緒",
    "en": "Marketplace ready."
  },
  "plugin_unconfirmed": {
    "zh": "外掛已安裝，但無法確認它有載入。\n" +
      "  在 Claude Code 輸入 /plugin 查看，再執行一次 setup。",
    "en": "The plugin was installed, but setup cannot confirm it loaded.\n" +
      "  Check /plugin in Claude Code, then run setup again."
  },
  "plugin_version_unconfirmed": {
    "zh": "外掛已安裝，但無法確認它有載入。\n" +
      "  在 Claude Code 輸入 /plugin 查看，再執行一次 setup。",
    "en": "The plugin was installed, but setup cannot confirm it loaded.\n" +
      "  Check /plugin in Claude Code, then run setup again."
  },
  "plugin_disabled": {
    "zh": "外掛已安裝但被停用。\n" +
      "  在 Claude Code 輸入 /plugin 啟用 Cairn.ink Memory，再執行一次 setup。",
    "en": "The plugin is installed but disabled.\n" +
      "  Enable Cairn.ink Memory in Claude Code /plugin, then run setup again."
  },
  "credential_kept": {
    "zh": "✓ 沿用原本的登入",
    "en": "✓ Reusing the existing sign-in"
  },
  "credential_endpoint_unset": {
    "zh": "Claude Code 的 Cairn 設定少了伺服器位址。",
    "en": "Claude Code Cairn settings are missing the server address."
  },
  "endpoint_invalid": {
    "zh": "這不是有效的 Cairn 網址，請用 https://，例如 {defaultEndpoint}。",
    "en": "This is not a valid Cairn URL. Use HTTPS, for example {defaultEndpoint}."
  },
  "browser_unsupported": {
    "zh": "這個 Cairn 伺服器不支援瀏覽器登入，改用存取碼。",
    "en": "This Cairn server does not support browser sign-in. Use an access token instead."
  },
  "token_prompt": {
    "zh": "? 貼上存取碼（不會顯示）：",
    "en": "? Paste the access token (hidden): "
  },
  "token_invalid": {
    "zh": "存取碼不能是空的，也不能有空白。請再貼一次；尚未保存存取碼。",
    "en": "The access token must not be empty or contain spaces. Try again; it is not saved."
  },
  "manual_no_expiry": {
    "zh": "✓ 已連上 Cairn（這個存取碼沒有到期日）",
    "en": "✓ Connected to Cairn (this access token has no expiry)"
  },
  "legacy_removed": {
    "zh": "✓ 已移除舊版 Cairn MCP 設定",
    "en": "✓ Old Cairn MCP settings removed"
  },
  "legacy_kept": {
    "zh": "保留舊版設定；之後要移除：\n" +
      "claude mcp remove cairn",
    "en": "Old settings kept. To remove them later:\n" +
      "claude mcp remove cairn"
  },
  "legacy_pending": {
    "zh": "注意：還有舊版的 Cairn MCP 設定，可能出現重複的工具。",
    "en": "Old Cairn MCP settings are still present and may create duplicate tools."
  },
  "claude_restart": {
    "zh": "接下來：\n" +
      "  1. 重新開啟 Claude Code，送出一則訊息。\n" +
      "  2. 確認狀態：在 Claude Code 輸入 /cairn-memory:status",
    "en": "Next:\n" +
      "  1. Reopen Claude Code and send a message.\n" +
      "  2. Check status: type /cairn-memory:status in Claude Code"
  },
  "node_path_none": {
    "zh": "找不到 Node",
    "en": "cannot find Node"
  },
  "node_path_old": {
    "zh": "用的是 Node {version}，Cairn 需要 22.16 以上",
    "en": "use Node {version}, and Cairn needs 22.16 or later"
  },
  "node_path_missing": {
    "zh": "\n注意：新開的終端機和編輯器{problem}，那樣 Cairn 完全不會動。\n" +
      "請先貼上這一行，再把 Claude Code 全部關掉重開：",
    "en": "\nNote: new terminals and editors {problem}. Cairn does nothing in Claude Code then.\n" +
      "Paste this line first, then close Claude Code everywhere and open it again:"
  },
  "node_path_editor": {
    "zh": "\n注意：編輯器（例如 VS Code）{problem}，那樣 Cairn 在編輯器裡完全不會動。從終端機打開 Claude Code 沒有問題。\n" +
      "會用編輯器的話，請貼上這一行，再把編輯器全部關掉重開：",
    "en": "\nNote: editors such as VS Code {problem}. Cairn does nothing in them. Claude Code opened from a terminal works.\n" +
      "If you use an editor, paste this line, then close the editor completely and open it again:"
  },
  "node_path_folder": {
    "zh": "（這不是指令，要自己改設定檔）把這個資料夾加進你的 shell 的 PATH：{directory}",
    "en": "(Not a command: this one is for your shell's settings file.) Add this folder to the PATH of your shell: {directory}"
  },
  "first_message_wait": {
    "zh": "\n現在跟 Claude Code 說一句話，這裡會告訴你有沒有接上。\n" +
      "沒有反應的話，把 Claude Code 全部關掉再打開，再說一次。\n" +
      "（安裝已經完成。想用這個視窗，按 Ctrl+C 就好。）",
    "en": "\nSend Claude Code a message now. You will see here whether Cairn is connected.\n" +
      "If nothing happens, close all of Claude Code, open it again and send another.\n" +
      "(Setup is done. Press Ctrl+C to use this window.)"
  },
  "first_message_started": {
    "zh": "✓ Claude Code 已經載入 Cairn。跟它說一句話。",
    "en": "✓ Claude Code has loaded Cairn. Send it a message."
  },
  "first_message_ok": {
    "zh": "✓ 收到了，Claude Code 已經接上 Cairn。",
    "en": "✓ Got it. Claude Code is connected to Cairn."
  },
  "first_message_rejected": {
    "zh": "Cairn 不接受這台電腦的鑰匙。請重新登入：",
    "en": "Cairn did not accept this computer's key. Sign in again:"
  },
  "first_message_unreachable": {
    "zh": "Claude Code 已經載入 Cairn，但連不到 Cairn 網站。請檢查網路，再跟它說一句話。",
    "en": "Claude Code has loaded Cairn but cannot reach the Cairn website. Check your connection, then send another message."
  },
  "first_message_silent": {
    "zh": "Claude Code 已經載入 Cairn，但還沒收到你說的話。之後說一句，再輸入 /cairn-memory:status 確認就好。",
    "en": "Claude Code has loaded Cairn, but no message has arrived yet. Send one later and check with /cairn-memory:status."
  },
  "first_message_nothing": {
    "zh": "還沒看到 Claude Code 載入 Cairn。請試試：\n" +
      "  1. 開一個新的終端機，輸入 claude。看到紅字 Executable not found in $PATH: \"node\"，就是找不到 Node（編輯器裡看不到這行字）。\n" +
      "     請先做這一步，再打開 Claude Code：",
    "en": "Claude Code has not loaded Cairn yet. Try this:\n" +
      "  1. Open a new terminal and type claude. Red text saying Executable not found in $PATH: \"node\" means it cannot find Node (an editor does not show this).\n" +
      "     Do this first, then open Claude Code again:"
  },
  "first_message_nothing_more": {
    "zh": "  2. 沒有紅字：把開著的 Claude Code 全部關掉，再打開，說一句話。\n" +
      "  3. 還是不行，在 Claude Code 輸入 /plugin，看 cairn-memory 有沒有錯誤。",
    "en": "  2. No red text: close every open Claude Code window, open it again and send a message.\n" +
      "  3. If that does not help, type /plugin in Claude Code and look for an error at cairn-memory."
  },
  "setup_failed": {
    "zh": "安裝沒有完成。",
    "en": "Setup did not finish."
  },
  "client_invalid": {
    "zh": "--client 只能是 claude 或 codex。",
    "en": "--client must be claude or codex."
  },
  "codex_unknown": {
    "zh": "不認得這個指令或選項。用法：\n" +
      "npx @cairn-ink/memory --help",
    "en": "Unknown command or option. Use:\n" +
      "npx @cairn-ink/memory --help"
  },
  "codex_failed": {
    "zh": "Codex 沒有安裝完成。",
    "en": "Codex setup did not finish."
  },
  "interactive_retry": {
    "zh": "這一步需要在終端機回答問題，請直接執行：",
    "en": "This step needs answers in a terminal. Run directly:"
  },
  "codex_env_fallback": {
    "zh": "或從你自己管理的環境變數讀取存取碼：",
    "en": "Or read the access token from an environment variable you manage:"
  },
  "codex_env_explanation": {
    "zh": "這只記下變數名稱，不會存存取碼；每次啟動 Codex 前都要設好這個變數。",
    "en": "This saves only the variable name. Set the variable before each Codex launch."
  },
  "codex_automatic": {
    "zh": "Codex 自動記憶尚未開啟（這個版本還沒驗證）。",
    "en": "Codex automatic memory is off (this version has not been verified)."
  },
  "codex_automatic_ready": {
    "zh": "Codex 自動記憶尚未開啟。想打開的話，再執行一次 setup。",
    "en": "Codex automatic memory is off. To turn it on, run setup again."
  },
  "codex_explicit_only": {
    "zh": "目前可以在 Codex 用 /mcp 的 Cairn 工具手動存取記憶。",
    "en": "You can use the Cairn tools in Codex /mcp to save and find memories manually."
  },
  "codex_windows": {
    "zh": "Windows 上的 Codex 還不支援自動記憶。",
    "en": "Automatic memory is not supported for Codex on Windows yet."
  },
  "codex_macos": {
    "zh": "Codex：自動記憶現在支援 macOS，這台電腦上的還沒打開。要打開，請再執行一次：\n" +
      "npx @cairn-ink/memory setup",
    "en": "Codex: automatic memory now works on macOS, but it is not on here yet.\n" +
      "  To turn it on, run setup once more:\n" +
      "npx @cairn-ink/memory setup"
  },
  "codex_macos_new": {
    "zh": "Codex：自動記憶現在支援 macOS。這台電腦上目前只有記憶工具。",
    "en": "Codex: automatic memory now works on macOS. Right now, this computer has\n" +
      "  only the memory tools."
  },
  "codex_macos_start": {
    "zh": "? 打開 Codex 的自動記憶？ (y/N) ",
    "en": "? Turn on automatic memory for Codex? (y/N) "
  },
  "codex_macos_setting": {
    "zh": "設定已存好，打開 Codex 的自動記憶以後才會生效。",
    "en": "The setting is saved. It takes effect once automatic memory for Codex is on."
  },
  "codex_tmpdir": {
    "zh": "暫存目錄位於 Codex 專案設定下，請改用中立目錄。",
    "en": "TMPDIR has ancestor project settings. Choose a neutral temporary directory."
  },
  "codex_managed": {
    "zh": "這台電腦的 Codex 由系統統一管理，安裝程式不會修改。",
    "en": "This computer has system-managed Codex settings. Setup cannot change them."
  },
  "codex_state_error": {
    "zh": "讀不懂 Codex 回傳的狀態（版本可能太新或太舊）。",
    "en": "Cannot read the Codex state (its version may be too new or too old)."
  },
  "codex_missing": {
    "zh": "找不到 codex 指令。先安裝：https://developers.openai.com/codex/cli",
    "en": "codex CLI not found on PATH. Install Codex: https://developers.openai.com/codex/cli"
  },
  "codex_available": {
    "zh": "Node.js 與 Codex CLI 可用",
    "en": "Node.js and Codex CLI are available."
  },
  "codex_update_required": {
    "zh": "Codex 版本太舊，無法安全確認設定。請更新 Codex。",
    "en": "Codex is too old to check its settings safely. Please update Codex."
  },
  "compatible_endpoint": {
    "zh": "HTTP endpoint 格式符合",
    "en": "compatible HTTP endpoint"
  },
  "inspect_config": {
    "zh": "既有設定需手動檢查",
    "en": "inspect existing configuration"
  },
  "unverified": {
    "zh": "尚未確認",
    "en": "unverified"
  },
  "codex_preserve": {
    "zh": "既有有效設定不重寫，衝突或停用設定保留",
    "en": "Preserve configured, conflicting or disabled entries."
  },
  "dry_unverified": {
    "zh": "未驗證 PAT、遠端服務或 hook 執行",
    "en": "PAT, remote service and hooks are not tested."
  },
  "codex_repair": {
    "zh": "Codex 裡已有 Cairn 設定，但目前停用或無法連線。\n" +
      "  在 Codex 輸入 /mcp 修好或啟用後，再執行一次 setup。",
    "en": "Cairn settings exist in Codex but are disabled or unusable.\n" +
      "  Fix or enable them in Codex /mcp, then run setup again."
  },
  "codex_credential_kept": {
    "zh": "✓ 沿用原本的登入",
    "en": "✓ Reusing the existing sign-in"
  },
  "codex_oauth": {
    "zh": "想在 Codex 裡直接搜尋記憶，執行：",
    "en": "To search memories inside Codex, run:"
  },
  "codex_neutral": {
    "zh": "請在沒有專案設定的資料夾執行，例如先執行 cd ~。",
    "en": "Run from a folder without project settings, for example after cd ~."
  },
  "codex_login_kept": {
    "zh": "之後在 Codex 執行上面的登入指令即可。",
    "en": "Run the sign-in command above when you are ready."
  },
  "codex_pending": {
    "zh": "還沒設定，沒有收集存取碼。",
    "en": "Not set up yet. No access token was collected."
  },
  "codex_directory": {
    "zh": "Codex 目錄權限不安全。\n" +
      "  檢查：ls -ld ~/.codex（應只有你能寫入、不是連結）",
    "en": "The Codex directory has unsafe permissions.\n" +
      "  Check: ls -ld ~/.codex (only you should be able to write; no link)"
  },
  "codex_candidate": {
    "zh": "Codex 不接受新的設定，原本的設定保持不變。",
    "en": "Codex did not accept the candidate settings. Original settings are kept."
  },
  "codex_plaintext": {
    "zh": "存取碼會以未加密方式存在 Codex 的設定檔，只有你能讀。",
    "en": "The access token is saved in an unencrypted Codex settings file only you can read."
  },
  "codex_lock": {
    "zh": "另一個 Cairn 安裝程式正在執行。",
    "en": "Another Cairn setup is running."
  },
  "codex_concurrent": {
    "zh": "你輸入的時候 Codex 設定被改過了，為了安全沒有寫入。",
    "en": "Codex settings changed while you answered. Setup stopped before writing."
  },
  "codex_changed": {
    "zh": "你輸入的時候 Codex 設定被改過了，為了安全沒有寫入。",
    "en": "Codex settings changed while you answered. Setup stopped before writing."
  },
  "codex_saved_unverified": {
    "zh": "設定已寫入，但讀回確認失敗。\n" +
      "  在 Codex 輸入 /mcp 檢查 cairn。",
    "en": "Settings were written, but could not be confirmed.\n" +
      "  Check cairn in Codex /mcp."
  },
  "codex_saved": {
    "zh": "✓ 已把 Cairn 工具加入 Codex",
    "en": "✓ Cairn tools added to Codex"
  },
  "codex_restart": {
    "zh": "接下來：重新開啟 Codex，輸入 /mcp 確認 cairn。",
    "en": "Next: reopen Codex and check cairn in /mcp."
  },
  "saving": {
    "zh": "正在儲存登入資訊…",
    "en": "Saving your sign-in…"
  },
  "rate_wait": {
    "zh": "Cairn 要求放慢一點，稍等後會自動再試…",
    "en": "Cairn asked us to slow down. Retrying shortly…"
  },
  "auth_interrupted": {
    "zh": "已取消。",
    "en": "Cancelled."
  },
  "auth_timeout": {
    "zh": "等太久了，這組代碼已過期。",
    "en": "Sign-in timed out; this code has expired."
  },
  "auth_access_denied": {
    "zh": "你在瀏覽器選了「拒絕」，所以沒有連接。",
    "en": "You clicked Deny in the browser, so nothing was connected."
  },
  "auth_expired_token": {
    "zh": "這組代碼已過期。",
    "en": "This sign-in code has expired."
  },
  "auth_rate_limited": {
    "zh": "登入請求太頻繁，Cairn 暫時拒絕。",
    "en": "Sign-in requests are too frequent. Cairn is rate-limiting them."
  },
  "auth_active_token_limit": {
    "zh": "你的 Cairn 帳號登入數量到上限了。",
    "en": "Your Cairn account has reached its sign-in limit."
  },
  "auth_configure": {
    "zh": "登入成功，但沒能存進設定。",
    "en": "Sign-in succeeded but could not be saved to settings."
  },
  "auth_protocol": {
    "zh": "Cairn 的回應和預期不同，為了安全先停下。",
    "en": "Cairn's response was unexpected. Setup stopped for safety."
  },
  "auth_network": {
    "zh": "連不到 Cairn，登入沒有完成。",
    "en": "Couldn't reach Cairn, so sign-in didn't finish."
  },
  "auth_server": {
    "zh": "Cairn 暫時無法登入，可能正在維護。",
    "en": "Cairn can't sign you in right now. It may be under maintenance."
  },
  "auth_credential": {
    "zh": "Cairn 不接受目前的登入（可能已過期或被撤銷）。",
    "en": "Cairn rejected this sign-in (it may be expired or revoked)."
  },
  "auth_failed_revoked": {
    "zh": "登入花太久，Cairn 已作廢這次的登入。",
    "en": "Sign-in delivery took too long; Cairn revoked it."
  },
  "auth_ack_unknown": {
    "zh": "設定已儲存，但無法確認 Cairn 有收到。",
    "en": "Settings were saved, but delivery to Cairn could not be confirmed."
  },
  "lang_invalid": {
    "zh": "無效語言選項，請使用 --lang zh 或 --lang en。",
    "en": "Invalid language option. Use --lang zh or --lang en."
  },
  "endpoint_option_invalid": {
    "zh": "--endpoint 要接一個 https:// 網址，而且只能用在 setup。",
    "en": "--endpoint needs an HTTPS URL and can only be used with setup."
  },
  "command_failed": {
    "zh": "{client} 的指令執行失敗。",
    "en": "A {client} command failed."
  },
  "claude_state_error": {
    "zh": "讀不懂 Claude Code 回傳的狀態（版本可能太新或太舊）。",
    "en": "Cannot read the Claude Code state (its version may be too new or too old)."
  },
  "manual_marketplace": {
    "zh": "/plugin marketplace add {repository}",
    "en": "/plugin marketplace add {repository}"
  },
  "manual_install": {
    "zh": "/plugin install {plugin}",
    "en": "/plugin install {plugin}"
  },
  "manual_configure": {
    "zh": "/plugin configure {plugin}",
    "en": "/plugin configure {plugin}"
  },
  "create_pat": {
    "zh": "在這裡建立一組存取碼，等一下貼上：{url}",
    "en": "Create an access token here, then paste it: {url}"
  },
  "configure_options": {
    "zh": "在 Configure options 填入伺服器位址（預設 {defaultEndpoint}）和存取碼。",
    "en": "In Configure options, enter the server URL (default {defaultEndpoint}) and token."
  },
  "configure_menu": {
    "zh": "也可開啟 /plugin → Installed → Cairn.ink Memory → Configure options。",
    "en": "Or open /plugin → Installed → Cairn.ink Memory → Configure options."
  },
  "open_manually": {
    "zh": "無法自動開啟瀏覽器，請手動開啟：{url}",
    "en": "Couldn't open the browser. Open this URL yourself: {url}"
  },
  "installer_version": {
    "zh": "Cairn.ink Memory 安裝程式 {version}",
    "en": "Cairn.ink Memory setup {version}"
  },
  "marketplace_status": {
    "zh": "Marketplace：{state}",
    "en": "Marketplace: {state}"
  },
  "plugin_status": {
    "zh": "  ✓ 外掛 {version} 已安裝並{state}",
    "en": "  ✓ Plugin {version} installed and {state}"
  },
  "plugin_presence": {
    "zh": "外掛：{state}",
    "en": "Plugin: {state}"
  },
  "option_status": {
    "zh": "{key}：{state}",
    "en": "{key}: {state}"
  },
  "plugin_version": {
    "zh": "✓ Claude Code 外掛 {version} 已安裝",
    "en": "✓ Claude Code plugin {version} installed"
  },
  "dry_marketplace": {
    "zh": "2. marketplace 不存在時：\n" +
      "claude plugin marketplace add {repository}\n" +
      "   已存在時：\n" +
      "claude plugin marketplace update cairn-memory",
    "en": "2. If absent:\n" +
      "claude plugin marketplace add {repository}\n" +
      "   If present:\n" +
      "claude plugin marketplace update cairn-memory"
  },
  "dry_plugin": {
    "zh": "3. 安裝使用者範圍的外掛，已安裝時更新：\n" +
      "claude plugin install {plugin} --scope user\n" +
      "claude plugin update {plugin} --scope user",
    "en": "3. Install the user plugin; update it if already installed:\n" +
      "claude plugin install {plugin} --scope user\n" +
      "claude plugin update {plugin} --scope user"
  },
  "dry_configure": {
    "zh": "5. 以標準輸入交付 JSON 設定，不印出存取碼：\n" +
      "claude plugin configure {plugin} --values-stdin",
    "en": "5. Deliver JSON settings through stdin; do not print the access token:\n" +
      "claude plugin configure {plugin} --values-stdin"
  },
  "dry_remove": {
    "zh": "6. 檢查舊版設定，存在時先詢問再移除：\n" +
      "claude mcp get cairn\n" +
      "claude mcp remove cairn",
    "en": "6. Inspect legacy settings; ask before removing them if present:\n" +
      "claude mcp get cairn\n" +
      "claude mcp remove cairn"
  },
  "connected_expiry": {
    "zh": "✓ 已登入 Cairn，有效到 {date}",
    "en": "✓ Signed in to Cairn, valid until {date}"
  },
  "manual_expiry": {
    "zh": "✓ 已連上 Cairn，存取碼有效到 {date}",
    "en": "✓ Connected to Cairn, access token valid until {date}"
  },
  "manual_unverified": {
    "zh": "設定已儲存，但這個伺服器無法驗證存取碼。\n" +
      "  在 Claude Code 輸入 /cairn-memory:status 確認。",
    "en": "Settings were saved, but this server cannot verify the access token.\n" +
      "  Type /cairn-memory:status in Claude Code to check."
  },
  "legacy_prompt": {
    "zh": "? 找到舊版 Cairn MCP 設定，可能出現重複的工具。要移除嗎？ (y/N) ",
    "en": "? Old Cairn MCP settings may create duplicate tools. Remove them? (y/N) "
  },
  "legacy_remove_command": {
    "zh": "claude mcp remove cairn",
    "en": "claude mcp remove cairn"
  },
  "waiting": {
    "zh": "等待你在瀏覽器按「允許」… 剩 {time}",
    "en": "Waiting for you to click Allow in the browser… {time} left"
  },
  "authorization_code": {
    "zh": "  一次性代碼：{code}{copied}",
    "en": "  One-time code: {code}{copied}"
  },
  "code_deadline": {
    "zh": "代碼將於 {minutes} 分鐘後到期。",
    "en": "Code expires in {minutes} minutes."
  },
  "open_device": {
    "zh": "  按 Enter 開啟 {url}",
    "en": "  Press Enter to open {url}"
  },
  "clipboard_copied": {
    "zh": "（已複製）",
    "en": " (copied)"
  },
  "code_deadline_seconds": {
    "zh": "代碼將於 {seconds} 秒後到期。",
    "en": "Code expires in {seconds} seconds."
  },
  "endpoint_flag": {
    "zh": "Cairn endpoint：{endpoint}（來自 --endpoint）。",
    "en": "Cairn endpoint: {endpoint} (from --endpoint)."
  },
  "endpoint_config": {
    "zh": "Cairn endpoint：{endpoint}（來自既有設定）。",
    "en": "Cairn endpoint: {endpoint} (from existing config)."
  },
  "endpoint_default": {
    "zh": "Cairn endpoint：{endpoint}（預設值）。",
    "en": "Cairn endpoint: {endpoint} (default)."
  },
  "endpoint_prompt_source": {
    "zh": "Cairn endpoint：{endpoint}（來自互動輸入）。",
    "en": "Cairn endpoint: {endpoint} (from prompt)."
  },
  "endpoint_reauthorize": {
    "zh": "已有登入時指定 --endpoint，請同時加上 --reauthorize。",
    "en": "When using --endpoint with a saved sign-in, also pass --reauthorize."
  },
  "codex_endpoint_conflict": {
    "zh": "Codex 的 Cairn 工具連到另一台伺服器，這次沒有改動。\n" +
      "先登出並移除，再重新連接：\n" +
      "codex mcp logout cairn\n" +
      "codex mcp remove cairn\n" +
      "npx @cairn-ink/memory setup --client codex --reauthorize",
    "en": "The Cairn tools in Codex use a different server. Nothing was changed.\n" +
      "Sign out and remove them, then connect again:\n" +
      "codex mcp logout cairn\n" +
      "codex mcp remove cairn\n" +
      "npx @cairn-ink/memory setup --client codex --reauthorize"
  },
  "codex_retry_command": {
    "zh": "npx @cairn-ink/memory setup --client codex",
    "en": "npx @cairn-ink/memory setup --client codex"
  },
  "codex_env_command": {
    "zh": "codex mcp add cairn --url {defaultEndpoint}/api/mcp --bearer-token-env-var CAIRN_MCP_TOKEN",
    "en": "codex mcp add cairn --url {defaultEndpoint}/api/mcp --bearer-token-env-var CAIRN_MCP_TOKEN"
  },
  "codex_user_status": {
    "zh": "使用者層級 MCP cairn：{state}",
    "en": "User-level MCP cairn: {state}"
  },
  "codex_connection": {
    "zh": "連線：{state}",
    "en": "Connection: {state}"
  },
  "codex_enabled": {
    "zh": "啟用狀態：{state}",
    "en": "Enabled: {state}"
  },
  "codex_credential": {
    "zh": "憑證：{state}",
    "en": "Credential: {state}"
  },
  "codex_dry_token": {
    "zh": "以隱藏輸入取得 PAT，寫入 CODEX_HOME/config.toml 的 Cairn http_headers（0600，明文）。",
    "en": "Hidden PAT → native http_headers (0600, plaintext)."
  },
  "codex_login_command": {
    "zh": "codex mcp login cairn",
    "en": "codex mcp login cairn"
  },
  "codex_endpoint_save": {
    "zh": "Cairn 工具會連到：{url}",
    "en": "The Cairn tools will use: {url}"
  },
  "status_header": {
    "zh": "Cairn.ink Memory {version}",
    "en": "Cairn.ink Memory {version}"
  },
  "found_both": {
    "zh": "在這台電腦找到 Claude Code 和 Codex。",
    "en": "Found Claude Code and Codex on this computer."
  },
  "found_claude": {
    "zh": "在這台電腦找到 Claude Code（沒有找到 Codex）。",
    "en": "Found Claude Code on this computer (Codex not found)."
  },
  "found_codex": {
    "zh": "在這台電腦找到 Codex（沒有找到 Claude Code）。",
    "en": "Found Codex on this computer (Claude Code not found)."
  },
  "privacy_both": {
    "zh": "連接後，你和 AI 的對話會先在本機盡量遮掉密碼、金鑰等敏感資訊，再存到你的 Cairn。\n" +
      "每次提問時，也會送出一段遮過、有長度上限的提問，用來找回相關記憶。\n" +
      "Claude Code 外掛預設會送出使用統計，不含任何對話內容。\n" +
      "使用統計可以關閉，記憶也隨時可以暫停。完整說明：{privacy}",
    "en": "Once connected, your conversations with the AI are saved to your Cairn.\n" +
      "Passwords and keys are masked on this computer first (best effort).\n" +
      "Each prompt also sends a masked, length-limited copy to find related memories.\n" +
      "The Claude Code plugin sends usage stats by default, never conversation text.\n" +
      "Turn off stats or pause memory at any time. Details: {privacy}"
  },
  "privacy_codex": {
    "zh": "連接後，你和 AI 的對話會先在本機盡量遮掉密碼、金鑰等敏感資訊，再存到你的 Cairn。\n" +
      "每次提問時，也會送出一段遮過、有長度上限的提問，用來找回相關記憶。\n" +
      "記憶隨時可以暫停。完整說明：{privacy}",
    "en": "Once connected, your conversations with the AI are saved to your Cairn.\n" +
      "Passwords and keys are masked on this computer first (best effort).\n" +
      "Each prompt also sends a masked, length-limited copy to find related memories.\n" +
      "You can pause memory at any time. Details: {privacy}"
  },
  "claude_connected": {
    "zh": "✓ Claude Code 已連接（外掛會順便更新）",
    "en": "✓ Claude Code is connected (its plugin will be updated)"
  },
  "codex_connected": {
    "zh": "✓ Codex 已連接",
    "en": "✓ Codex is connected"
  },
  "stop_hint": {
    "zh": "兩個工具要共用同一份記憶，安裝時都必須關閉。\n" +
      "請完全結束 Claude Code 和 Codex，並等背景工作結束。",
    "en": "To share one memory, both tools must be closed while setup runs.\n" +
      "Quit Claude Code and Codex completely, and wait for background work to finish."
  },
  "ask_hosts_stopped": {
    "zh": "? 都關好了嗎？ (y/N) ",
    "en": "? Are both closed? (y/N) "
  },
  "reauthorize_hint": {
    "zh": "這次會重新登入，換掉所選工具目前的登入。",
    "en": "This run signs in again and replaces the selected tools' current sign-in."
  },
  "codex_own_login": {
    "zh": "Codex 需要自己的登入，安裝程式不會讀取 Claude Code 的登入資訊。\n" +
      "  請用和 Claude Code 同一個 Cairn 帳號。",
    "en": "Codex needs its own sign-in. Setup never reads Claude Code's sign-in.\n" +
      "  Use the same Cairn account as Claude Code."
  },
  "login_heading": {
    "zh": "在瀏覽器登入 Cairn（{host}）",
    "en": "Sign in to Cairn in your browser ({host})"
  },
  "login_replaced": {
    "zh": "✓ 已重新登入 Cairn，有效到 {date}",
    "en": "✓ Signed in again, valid until {date}"
  },
  "plugin_updated": {
    "zh": "✓ Claude Code 外掛已更新到 {version}",
    "en": "✓ Claude Code plugin updated to {version}"
  },
  "plugin_current": {
    "zh": "✓ Claude Code 外掛 {version} 已是最新版",
    "en": "✓ Claude Code plugin {version} is up to date"
  },
  "plugin_updates_on": {
    "zh": "外掛有新版時會自己更新。要關掉：在 Claude Code 輸入 /plugin，選 Marketplaces → cairn-memory → Turn off auto-update。",
    "en": "The plugin updates itself when there is a new version. To turn this off, type /plugin in Claude Code and choose Marketplaces → cairn-memory → Turn off auto-update."
  },
  "plugin_updates_off": {
    "zh": "外掛的自動更新是關的，照你的設定，沒有動。",
    "en": "Automatic updates of the plugin are off. Setup kept your choice."
  },
  "plugin_updates_failed": {
    "zh": "外掛的自動更新沒有打開，其他都裝好了。要自己打開：在 Claude Code 輸入 /plugin，選 Marketplaces → cairn-memory → Turn on auto-update。",
    "en": "Setup could not turn on automatic updates of the plugin. Everything else is done. To turn them on, type /plugin in Claude Code and choose Marketplaces → cairn-memory → Turn on auto-update."
  },
  "codex_hooks_updated": {
    "zh": "✓ Codex 自動記憶已更新",
    "en": "✓ Codex automatic memory updated"
  },
  "done_shared": {
    "zh": "✓ 兩個工具共用同一份記憶",
    "en": "✓ Both tools share one memory"
  },
  "next_both": {
    "zh": "接下來：\n" +
      "  1. 重新開啟 Claude Code，送出一則訊息。\n" +
      "  2. 重新開啟 Codex，輸入 /hooks，允許 Cairn 的 4 個項目。\n" +
      "  3. 確認狀態：\n" +
      "npx @cairn-ink/memory status",
    "en": "Next:\n" +
      "  1. Reopen Claude Code and send a message.\n" +
      "  2. Reopen Codex, type /hooks and allow the 4 Cairn entries.\n" +
      "  3. Check status:\n" +
      "npx @cairn-ink/memory status"
  },
  "next_codex": {
    "zh": "接下來：重新開啟 Codex，輸入 /hooks，允許 Cairn 的 4 個項目。\n" +
      "  確認狀態：\n" +
      "npx @cairn-ink/memory status",
    "en": "Next: reopen Codex, type /hooks and allow the 4 Cairn entries.\n" +
      "  Check status:\n" +
      "npx @cairn-ink/memory status"
  },
  "next_reopen": {
    "zh": "接下來：重新開啟 Claude Code 和 Codex。",
    "en": "Next: reopen Claude Code and Codex."
  },
  "local_next_reopen": {
    "zh": "接下來：重新開啟 {client}。",
    "en": "Next: reopen {client}.",
  },
  "optional_mcp": {
    "zh": "  選用：想在 Codex 裡直接搜尋記憶，執行\n" +
      "codex mcp login cairn",
    "en": "  Optional: to search memories inside Codex, run\n" +
      "codex mcp login cairn"
  },
  "login_open_other_device": {
    "zh": "  在任何裝置開啟 {url}，輸入上面的代碼。",
    "en": "  Open {url} on any device and enter the code above."
  },
  "endpoint_choices": {
    "zh": "Claude Code 連 {claude}、Codex 連 {codex}，還不能共用記憶。\n" +
      "  1. {codex}  {reuse}\n" +
      "  2. {claude}  Codex 要在瀏覽器重新登入\n" +
      "換過去的工具，之後的記憶存到新的 Cairn；已經存的記憶留在原處。",
    "en": "Claude Code uses {claude} and Codex uses {codex}.\n" +
      "They can't share memory yet.\n" +
      "  1. {codex}  {reuse}\n" +
      "  2. {claude}  Codex must sign in again in the browser\n" +
      "The tool that switches saves new memories to the new server.\n" +
      "Memories it already saved stay where they are."
  },
  "endpoint_reuse_option": {
    "zh": "Claude Code 改用 Codex 的登入，不必再登入",
    "en": "Claude Code reuses Codex's sign-in; no new sign-in"
  },
  "endpoint_browser_option": {
    "zh": "Claude Code 要在瀏覽器重新登入",
    "en": "Claude Code must sign in again in the browser"
  },
  "ask_endpoint_choice": {
    "zh": "? 要統一用哪一個？(1/2) ",
    "en": "? Which one should both tools use? (1/2) "
  },
  "endpoint_mcp_switch": {
    "zh": "Codex 的 Cairn 工具（/mcp）也會改連 {host}。",
    "en": "The Cairn tools in Codex (/mcp) will also switch to {host}."
  },
  "endpoint_auth_blocked": {
    "zh": "Codex 的 Cairn 工具有自己的驗證設定，無法安全改連另一台伺服器。",
    "en": "The Cairn tools have authentication settings; switching servers is unsafe."
  },
  "endpoint_version_blocked": {
    "zh": "這個 Codex 版本尚未確認登入會綁定伺服器，無法自動改連。",
    "en": "This Codex version's sign-in binding is unverified; setup cannot switch it."
  },
  "endpoint_remove_retry": {
    "zh": "  沒有改動任何設定。\n" +
      "  先登出並移除 Codex 的 Cairn 工具：\n" +
      "codex mcp logout cairn\n" +
      "codex mcp remove cairn\n" +
      "  接著執行：\n" +
      "npx @cairn-ink/memory setup --endpoint {endpointArg} --reauthorize",
    "en": "  Nothing was changed.\n" +
      "  Sign out and remove the Cairn tools in Codex:\n" +
      "codex mcp logout cairn\n" +
      "codex mcp remove cairn\n" +
      "  Then run:\n" +
      "npx @cairn-ink/memory setup --endpoint {endpointArg} --reauthorize"
  },
  "conflict_retry": {
    "zh": "  在終端機直接執行，安裝程式會問你要用哪一個：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  Run setup in a terminal and it will ask which one to use:\n" +
      "npx @cairn-ink/memory setup"
  },
  "identity_choices": {
    "zh": "這台電腦有兩份 Cairn 記憶身分。記憶身分決定一則記憶屬於哪個專案。\n" +
      "{choices}\n" +
      "兩個工具只能用一份。沒選的那份會改名留作備份，不會刪除。\n" +
      "切換後，舊身分的專案記憶不會再自動對應；本機備份會保留原本的身分。",
    "en": "This computer has two Cairn memory IDs. A memory ID links memories to projects.\n" +
      "{choices}\n" +
      "Both tools must use the same one. The other is renamed as a backup, not deleted.\n" +
      "Old project memories will no longer match automatically.\n" +
      "The local backup keeps the original memory ID."
  },
  "identity_claude": {
    "zh": "Claude Code 正在用的",
    "en": "The one Claude Code uses"
  },
  "identity_created": {
    "zh": "{date} 建立",
    "en": "created {date}"
  },
  "ask_identity_claude": {
    "zh": "? 要用 Claude Code 正在用的那份嗎？ (Y/n) ",
    "en": "? Use the one Claude Code uses? (Y/n) "
  },
  "ask_identity_other": {
    "zh": "? 改用 {root} 那份嗎？Claude Code 也會跟著換。 (y/N) ",
    "en": "? Use {root} instead? Claude Code will switch to it too. (y/N) "
  },
  "ask_identity_number": {
    "zh": "? 要用哪一份？(1/2) ",
    "en": "? Which memory ID should both tools use? (1/2) "
  },
  "identity_conflict": {
    "zh": "這台電腦有兩份 Cairn 記憶身分，安裝程式不會替你選。",
    "en": "This computer has two Cairn memory IDs. Setup won't pick one for you."
  },
  "identity_declined": {
    "zh": "好，這次只安裝 Claude Code，Codex 沒有任何改動。",
    "en": "OK. Only Claude Code is set up this time. Codex is unchanged."
  },
  "identity_bound": {
    "zh": "另一份記憶身分仍被既有安裝使用，不能移成備份。",
    "en": "The other memory ID is still used by an existing installation."
  },
  "identity_changed": {
    "zh": "回答之後記憶身分被改過，為了安全先停下。",
    "en": "A memory ID changed after you answered. Setup stopped for safety."
  },
  "identity_backup": {
    "zh": "  另一份已改名備份：{path}",
    "en": "  Backup of the other one: {path}"
  },
  "identity_restored": {
    "zh": "  記憶身分備份已還原成原本的檔名。",
    "en": "  The memory ID backup was restored to its original name."
  },
  "identity_restore_failed": {
    "zh": "  記憶身分備份還原失敗，請保持兩個工具關閉並檢查備份收據。",
    "en": "  Backup restoration failed. Keep both tools closed and check the receipt."
  },
  "nothing_changed": {
    "zh": "  沒有改動任何設定。",
    "en": "  Nothing was changed."
  },
  "retry_setup": {
    "zh": "  要重新連接，請執行：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  To try again, run:\n" +
      "npx @cairn-ink/memory setup"
  },
  "error_details": {
    "zh": "  詳細原因：\n" +
      "npx @cairn-ink/memory setup --verbose",
    "en": "  Details:\n" +
      "npx @cairn-ink/memory setup --verbose"
  },
  "phase_details": {
    "zh": "  階段：{phase}；錯誤碼：{code}",
    "en": "  Phase: {phase}; error code: {code}"
  },
  "progress_claude_plugin": {
    "zh": "  Claude Code 外掛已安裝，但還沒連上 Cairn；Codex 沒有任何改動。",
    "en": "  The Claude Code plugin is installed but not connected yet. Codex is unchanged."
  },
  "progress_claude_configured": {
    "zh": "  Claude Code 的登入已儲存；Codex 尚未完成安裝。",
    "en": "  Claude Code's sign-in was saved; Codex setup is incomplete."
  },
  "progress_codex": {
    "zh": "  Codex 已改動：{changes}。",
    "en": "  Codex changes: {changes}."
  },
  "progress_credential": {
    "zh": "登入資訊已儲存",
    "en": "sign-in saved"
  },
  "progress_config": {
    "zh": "MCP 設定已寫入",
    "en": "MCP settings written"
  },
  "progress_install": {
    "zh": "安裝設定已寫入",
    "en": "installation settings written"
  },
  "progress_runtime": {
    "zh": "私有執行程式已複製",
    "en": "private runtime copied"
  },
  "progress_hooks": {
    "zh": "自動記憶項目已寫入",
    "en": "memory hooks written"
  },
  "lock_retry": {
    "zh": "  等它結束再試；確定沒有在跑時，刪除這個鎖檔：",
    "en": "  Wait for it to finish. If none is running, remove this lock file:"
  },
  "invalid_cap": {
    "zh": "--codex-daily-cap 必須是 1–100000 的整數。",
    "en": "--codex-daily-cap must be an integer from 1 to 100000."
  },
  "cap_configured": {
    "zh": "✓ Codex 每日自動記憶上限已設為 {cap}",
    "en": "✓ Codex daily automatic memory limit set to {cap}"
  },
  "cap_reached": {
    "zh": "  已達每日自動記憶上限，明天會再繼續；Claude Code 不受影響。",
    "en": "  Daily automatic memory limit reached; resumes tomorrow. Claude is unaffected."
  },
  "cap_status_hint": {
    "zh": "  達到每日上限後，Codex 當天不再自動記憶；Claude Code 不受影響。",
    "en": "  At the daily limit, Codex stops saving for the day. Claude Code is unaffected."
  },
  "shared_status": {
    "zh": "，和 Claude Code 共用",
    "en": ", shared with Claude Code"
  },
  "active": {
    "zh": "進行中",
    "en": "active"
  },
  "paused": {
    "zh": "已暫停",
    "en": "paused"
  },
  "on": {
    "zh": "開啟",
    "en": "on"
  },
  "off": {
    "zh": "關閉",
    "en": "off"
  },
  "unknown": {
    "zh": "無法確認",
    "en": "unknown"
  },
  "open": {
    "zh": "可使用",
    "en": "available"
  },
  "registered": {
    "zh": "✓ 自動記憶已安裝，連到 {host}",
    "en": "✓ Automatic memory installed, using {host}"
  },
  "unsupported_host": {
    "zh": "✗ 這個 Codex 版本還不支援自動記憶",
    "en": "✗ This Codex version does not support automatic memory"
  },
  "registration_incomplete": {
    "zh": "✗ 自動記憶安裝不完整，請重新執行 setup",
    "en": "✗ Automatic memory setup is incomplete. Run setup again"
  },
  "credential_missing": {
    "zh": "✗ 登入遺失，請執行 setup --reauthorize",
    "en": "✗ Sign-in missing. Run setup --reauthorize"
  },
  "policy_invalid_or_unreadable": {
    "zh": "✗ 每日上限設定無法讀取，請重新執行 setup",
    "en": "✗ Daily limit settings cannot be read. Run setup again"
  },
  "policy_missing_or_conflicting": {
    "zh": "✗ 每日上限設定不一致，請重新執行 setup",
    "en": "✗ Daily limit settings do not match. Run setup again"
  },
  "not_installed": {
    "zh": "自動記憶尚未安裝\n" +
      "  安裝：\n" +
      "npx @cairn-ink/memory setup",
    "en": "Automatic memory is not installed\n" +
      "  Install:\n" +
      "npx @cairn-ink/memory setup"
  },
  "status_unsafe": {
    "zh": "✗ 無法安全讀取自動記憶設定\n" +
      "  檢查檔案權限後，再執行 status --verbose",
    "en": "✗ Automatic memory settings cannot be read safely\n" +
      "  Check file permissions, then run status --verbose"
  },
  "signin_saved": {
    "zh": "  ✓ 已存好登入資訊",
    "en": "  ✓ Sign-in saved"
  },
  "signin_missing": {
    "zh": "  ✗ 還沒登入 Cairn\n" +
      "  登入：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  ✗ Not signed in to Cairn yet\n" +
      "  Sign in:\n" +
      "npx @cairn-ink/memory setup"
  },
  "claude_status_tip": {
    "zh": "  最近一次是否連線成功，請在 Claude Code 輸入 /cairn-memory:status",
    "en": "  To see whether the last connection worked, type /cairn-memory:status in it."
  },
  "quota_limited": {
    "zh": "  · 用量限制：已達上限或無法讀取",
    "en": "  · Usage limit: reached or unreadable"
  },
  "pause_done": {
    "zh": "✓ 已暫停：不再自動記下對話，也不會自動找回記憶。",
    "en": "✓ Paused: conversations are not saved and memories are not looked up."
  },
  "pause_shared": {
    "zh": "  Claude Code 和 Codex 共用這個開關，兩邊都暫停了。",
    "en": "  Claude Code and Codex share this switch, so both are paused."
  },
  "pause_no_backfill": {
    "zh": "  暫停期間的對話不會記下，恢復後也不會補記。\n" +
      "  要恢復：\n" +
      "npx @cairn-ink/memory resume",
    "en": "  Conversations during the pause are not saved later either.\n" +
      "  To resume:\n" +
      "npx @cairn-ink/memory resume"
  },
  "resume_done": {
    "zh": "✓ 已恢復自動記憶（{clients}）",
    "en": "✓ Automatic memory resumed ({clients})"
  },
  "resume_quota_reached": {
    "zh": "  帳號用量仍已達上限，等用量重置後才會繼續。",
    "en": "  Account usage is still at its limit; wait for it to reset."
  },
  "resume_busy": {
    "zh": "  背景工作尚在收尾，完成後會繼續。",
    "en": "  Background work is still finishing; saving continues after it completes."
  },
  "resume_repaired": {
    "zh": "  用量狀態已修復，可以繼續。",
    "en": "  Usage state repaired; saving can continue."
  },
  "disabled_control": {
    "zh": "✓ 已停用 Codex 自動記憶",
    "en": "✓ Codex automatic memory disabled"
  },
  "uninstalled_control": {
    "zh": "✓ 已從 Codex 移除 Cairn 自動記憶\n" +
      "  Claude Code 不受影響，記憶也都還在。\n" +
      "  已存的記憶仍在你的 Cairn。這台電腦的登入不會自動撤銷，\n" +
      "  可到 {url} 撤銷。\n" +
      "  Codex 裡的 Cairn 工具（/mcp）保留；要一併移除：\n" +
      "codex mcp remove cairn",
    "en": "✓ Cairn automatic memory removed from Codex\n" +
      "  Claude Code is not affected, and its memories are kept.\n" +
      "  Saved memories stay in your Cairn. This computer's sign-in is not revoked;\n" +
      "  revoke it at {url}.\n" +
      "  The Cairn tools in Codex (/mcp) stay. To remove them:\n" +
      "codex mcp remove cairn"
  },
  "claude_control": {
    "zh": "Claude Code 的控制要在 Claude Code 裡操作：輸入 /cairn-memory:{action}",
    "en": "Control Claude Code from inside it: type /cairn-memory:{action}"
  },
  "claude_pause": {
    "zh": "Claude Code 的暫停要在 Claude Code 裡操作：輸入 /cairn-memory:pause",
    "en": "Pause Claude Code from inside it: type /cairn-memory:pause"
  },
  "claude_pairing_unavailable": {
    "zh": "Claude Code 外掛太舊或設定失敗，無法共用。\n" +
      "  更新：\n" +
      "claude plugin update cairn-memory@cairn-memory",
    "en": "The Claude Code plugin is too old or could not be configured for sharing.\n" +
      "  Update:\n" +
      "claude plugin update cairn-memory@cairn-memory"
  },
  "sharing_required": {
    "zh": "你沒有確認兩個工具已關閉，所以沒有共用記憶。",
    "en": "You have not confirmed both tools are closed, so memory was not shared."
  },
  "command_details": {
    "zh": "  指令：{client} {args}；結束碼：{code}",
    "en": "  Command: {client} {args}; exit code: {code}"
  },
  "identity_reappeared": {
    "zh": "  又找到另一份記憶身分。請保持兩個工具關閉，再執行 setup 檢查。",
    "en": "  Another memory ID appeared. Close both tools and run setup to check it."
  },
  "pause_availability_not_yet_observed": {
    "zh": "尚未觀察",
    "en": "not yet observed"
  },
  "pause_availability_observation_invalid": {
    "zh": "觀察資料無效",
    "en": "observation invalid"
  },
  "pause_availability_observation_unreadable": {
    "zh": "無法讀取觀察資料",
    "en": "observation unreadable"
  },
  "pause_availability_available": {
    "zh": "可使用",
    "en": "available"
  },
  "pause_availability_unavailable": {
    "zh": "無法使用",
    "en": "unavailable"
  },
  "recovery_reauthorize": {
    "zh": "  重新登入：\n" +
      "npx @cairn-ink/memory setup --reauthorize",
    "en": "  Sign in again:\n" +
      "npx @cairn-ink/memory setup --reauthorize"
  },
  "recovery_network": {
    "zh": "  確認網路或公司 proxy 後，再執行：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  Check your network or proxy, then run:\n" +
      "npx @cairn-ink/memory setup"
  },
  "recovery_server": {
    "zh": "  過幾分鐘再執行：\n" +
      "npx @cairn-ink/memory setup",
    "en": "  Try again in a few minutes:\n" +
      "npx @cairn-ink/memory setup"
  },
  "recovery_tokens": {
    "zh": "  到 {url} 撤銷不用的登入，再執行 setup。",
    "en": "  Revoke unused sign-ins at {url}, then run setup again."
  },
  "recovery_ack": {
    "zh": "  過一分鐘後重新開啟工具，再檢查狀態。\n" +
      "  若登入被拒，到 {url} 撤銷，再執行 setup --reauthorize。",
    "en": "  Wait 60 seconds, reopen your tool and check its status.\n" +
      "  If rejected, revoke at {url} and run setup --reauthorize."
  },
  "progress_claude_only": {
    "zh": "  Claude Code 的登入已儲存。",
    "en": "  Claude Code's sign-in was saved."
  },
  "exec_runtime_update_required": {
    "zh": "先更新 Codex 的記憶設定，才能修改自動工作的記憶。\n" +
      "npx @cairn-ink/memory setup --client codex --codex-capture-exec {setting}",
    "en": "Update Codex memory setup before changing automation memory.\n" +
      "npx @cairn-ink/memory setup --client codex --codex-capture-exec {setting}"
  },
  "invalid_exec_setting": {
    "zh": "--codex-capture-exec 只接受 on 或 off，適用於 setup 和 config。",
    "en": "--codex-capture-exec accepts on or off, for setup and config only."
  },
  "config_option_required": {
    "zh": "請指定 --codex-daily-cap N 或 --codex-capture-exec on|off。",
    "en": "Specify --codex-daily-cap N or --codex-capture-exec on|off."
  },
  "codex_exec_skipped": {
    "zh": "只會記下你自己在 Codex 裡的對話。\n" +
      "程式自動跑的 Codex 工作不會記下，需要的話可以打開。",
    "en": "Only conversations you have yourself in Codex are saved.\n" +
      "Codex work that programs run on their own is not saved. You can turn this on."
  },
  "codex_unclear_runs": {
    "zh": "最近 30 天有 {count} 段 Codex 對話沒有保存：分不清楚是你開的，還是程式自動開的。",
    "en": "Codex conversations not saved in the last 30 days: {count}. Cairn could not tell whether you or a program had started Codex."
  },
  "codex_replaced": {
    "zh": "有 {count} 個開著的 Codex 還是更新前的版本，現在的對話不會保存。請把 Codex 關掉再打開，在編輯器裡用的也一樣。",
    "en": "Open Codex programs that still run the version from before an update: {count}. Their conversations are not saved now. Quit Codex and open it again, in your editor too."
  },
  "codex_exec_enabled": {
    "zh": "程式自動跑的 Codex 工作也會記下，並在提問時參考。",
    "en": "Codex work that programs run on their own is also saved and used when you ask."
  },
  "list_joiner": {
    "zh": "、",
    "en": ", "
  },
  "shared_clients": {
    "zh": "Claude Code 和 Codex",
    "en": "Claude Code and Codex"
  },
  "host_cli": {
    "zh": "命令列",
    "en": "cli"
  },
  "host_app-server": {
    "zh": "應用程式伺服器",
    "en": "app-server"
  },
  "scope_label": {
    "zh": "適用範圍",
    "en": "scope"
  },
  "scope_user": {
    "zh": "使用者",
    "en": "user"
  },
  "scope_project": {
    "zh": "專案",
    "en": "project"
  },
  "scope_local": {
    "zh": "本機",
    "en": "local"
  },
  "scope_managed": {
    "zh": "組織管理",
    "en": "managed"
  },
  "cap_option_scope": {
    "zh": "--codex-daily-cap 只適用於 Codex 的 setup 或 config。",
    "en": "--codex-daily-cap is only available for Codex setup or config."
  },
  "prompt_recall_off_hint": {
    "zh": "  要關閉提問回想：\n" +
      "npx @cairn-ink/memory prompt-recall-off --client codex",
    "en": "  To turn prompt recall off:\n" +
      "npx @cairn-ink/memory prompt-recall-off --client codex"
  },
  "codex_claude_declined": {
    "zh": "你選擇不連接 Claude Code，Codex 會用自己的記憶。\n" +
      "要共用：關閉兩個工具，依序執行：\n" +
      "npx @cairn-ink/memory uninstall --client codex\n" +
      "npx @cairn-ink/memory setup",
    "en": "You chose not to connect Claude Code. Codex uses its own memory.\n" +
      "To share later, close both tools, then run:\n" +
      "npx @cairn-ink/memory uninstall --client codex\n" +
      "npx @cairn-ink/memory setup"
  },
  "claude_uninstall": {
    "zh": "這次沒有移除 Claude Code 外掛。請在終端機執行：\n" +
      "claude plugin uninstall cairn-memory@cairn-memory",
    "en": "The Claude Code plugin was not removed. Run in a terminal:\n" +
      "claude plugin uninstall cairn-memory@cairn-memory"
  },
  "claude_disable": {
    "zh": "這次沒有停用 Claude Code 外掛。請在終端機執行：\n" +
      "claude plugin disable cairn-memory@cairn-memory",
    "en": "The Claude Code plugin was not disabled. Run in a terminal:\n" +
      "claude plugin disable cairn-memory@cairn-memory"
  },
  "claude_control_unavailable": {
    "zh": "Claude Code 外掛尚不支援這個設定，這次沒有改動。\n" +
      "要暫停記憶，請在 Claude Code 輸入 /cairn-memory:pause。",
    "en": "The Claude Code plugin does not support this setting yet. Nothing changed.\n" +
      "To pause memory, type /cairn-memory:pause inside Claude Code."
  },
};
// Local mode uses the same catalog and terminal wrapping as hosted setup.
Object.assign(messages, {
  "ask_mode": {"zh": "? 記憶要存在哪裡？(1/2) ", "en": "? Where should memory live? (1/2) "},
  "mode_local_description": {"zh": "1. 本機：資料留在這台電腦，免費、可離線使用，無法跨電腦同步。", "en": "1. Local: data stays on this computer, free and offline, without computer sync."},
  "mode_cloud_description": {"zh": "2. 雲端：記憶可跨電腦和工具共用，需要登入 cairn.ink。", "en": "2. Cloud: memory is shared across computers and tools, with cairn.ink sign-in."},
  "mode_required": {"zh": "請選擇本機或雲端，再重新執行安裝。", "en": "Choose local or cloud storage and run setup again."},
  "mode_conflict": {"zh": "--local 和 --cloud 只能選一個。", "en": "Choose either --local or --cloud."},
  "mode_option_scope": {"zh": "--local 適用於 setup、uninstall 與 daemon。--cloud 只適用於 setup。", "en": "--local is for setup, uninstall and daemon. --cloud is for setup only."},
  "mode_conflict_cloud": {"zh": "這台電腦已有雲端記憶設定，請依序解除連接後再安裝本機記憶。", "en": "Cloud memory is configured. Detach it in this order before local setup."},
  "mode_conflict_local": {"zh": "這台電腦已有本機記憶設定，請先解除連接再安裝雲端記憶。", "en": "Local memory is configured. Detach it before cloud setup."},
  "mode_mixed": {"zh": "找到本機和雲端兩種記憶設定，請先解除連接。", "en": "Both local and cloud memory are configured. Detach them first."},
  "mode_unknown": {"zh": "無法確認 {client} 的記憶設定（{probe}），這次沒有改動。", "en": "Cannot inspect {client} memory settings ({probe}). Nothing was changed."},
  "local_option_invalid": {"zh": "這個選項不適用於目前的本機記憶設定。", "en": "This option is not available for the current local memory setup."},
  "local_control_unsupported": {"zh": "本機擷取請使用 config --local-capture off|on；本機模式不支援此雲端控制。", "en": "Use config --local-capture off|on for local capture. This cloud control is unavailable in local mode."},
  "local_windows_unsupported": {"zh": "本機記憶目前不支援 Windows 原生環境，請使用 WSL。", "en": "Local memory does not support native Windows yet. Use WSL."},
  "local_keyless_provider_later": {"en": "An OpenAI key is set. This install runs keyless. Keyed local features arrive in a later release.", "zh": "你已設定 OpenAI 金鑰，這套安裝目前仍以無金鑰模式執行。需要金鑰的本機功能會在後續版本推出。"},
  "local_keyless_provider_ready": {"en": "An OpenAI key is set. This install runs keyless. Run setup --local to turn on keyed local features.", "zh": "你已設定 OpenAI 金鑰，這套安裝目前仍以無金鑰模式執行。執行 setup --local 就能開啟需要金鑰的本機功能。"},
  "local_cutover_timeless_raw_one": {"en": "Local cutover paused. Found {count} Raw session without event times. Legacy service remains active until a follow-up release addresses this.", "zh": "本機切換已暫停。發現 {count} 個 Raw 工作階段缺少事件時間。舊版服務會繼續運作，直到後續版本解決此限制。"},
  "local_cutover_timeless_raw_many": {"en": "Local cutover paused. Found {count} Raw sessions without event times. Legacy service remains active until a follow-up release addresses this.", "zh": "本機切換已暫停。發現 {count} 個 Raw 工作階段缺少事件時間。舊版服務會繼續運作，直到後續版本解決此限制。"},
  "cutover_model_configured": {"en": "Local cutover is unavailable for model-configured installations. Legacy service remains active. To keep it working after January 14, update it in place. If an upgrade is already prepared, first run npx @cairn-ink/memory@latest local-cutover --abort. Then run npx @cairn-ink/memory@latest setup --local --client claude (or --client codex).", "zh": "已設定模型的安裝目前無法切換本機引擎。舊版服務會繼續運作。要讓它在 1 月 14 日之後繼續正常運作，請原地更新。如果已經準備好升級，先執行 npx @cairn-ink/memory@latest local-cutover --abort。再執行 npx @cairn-ink/memory@latest setup --local --client claude（或 --client codex）。"},
  "cutover_legacy_content_unrepresentable": {"en": "Local cutover cannot migrate all data in this installation. Legacy service remains active.", "zh": "本機切換無法搬移這套安裝的所有資料。舊版服務會繼續運作。"},
  "cutover_activation_confirmed": {"en": "Local cutover can no longer be aborted. Run local-cutover --confirm to finish.", "zh": "本機切換已無法取消。請執行 local-cutover --confirm 完成切換。"},
  "local_cutover_store_busy": {"en": "Local cutover paused. The legacy store is in use. Close local Cairn sessions, then retry. If you just used Codex, its background program stays open for a short time. Wait a minute or two, then retry.", "zh": "本機切換已暫停。舊版資料庫正在使用中，請關閉本機 Cairn 工作階段後再試。剛用過 Codex 的話，它的背景程式還會開一下，請等一兩分鐘再試。"},
  "local_cutover_daemon_busy": {"en": "Local cutover paused. The legacy daemon is still running. Close local Cairn sessions, then retry. If you just used Codex, its background program stays open for a short time. Wait a minute or two, then retry.", "zh": "本機切換已暫停。舊版背景服務仍在執行，請關閉本機 Cairn 工作階段後再試。剛用過 Codex 的話，它的背景程式還會開一下，請等一兩分鐘再試。"},
  "local_cutover_daemon_unavailable": {"en": "Local cutover paused. Setup could not verify that the legacy daemon stopped.", "zh": "本機切換已暫停。安裝程式無法確認舊版背景服務已停止。"},
  "local_cutover_exclusion_unavailable": {"en": "Local cutover paused. Setup could not secure exclusive access to the legacy store.", "zh": "本機切換已暫停。安裝程式無法取得舊版資料庫的獨佔存取權。"},
  "local_cutover_store_changed": {"en": "Local cutover paused. The legacy store changed during verification. Retry with local Cairn sessions closed. If you just used Codex, its background program stays open for a short time. Wait a minute or two, then retry.", "zh": "本機切換已暫停。舊版資料庫在驗證期間發生變更，請關閉本機 Cairn 工作階段後再試。剛用過 Codex 的話，它的背景程式還會開一下，請等一兩分鐘再試。"},
  "local_cutover_store_missing": {"en": "Local cutover paused. The legacy store file could not be found.", "zh": "本機切換已暫停。找不到舊版資料庫檔案。"},
  "local_cutover_unsafe_store": {"en": "Local cutover paused. The legacy store path is unsafe. Check its path, owner and permissions.", "zh": "本機切換已暫停。舊版資料庫路徑不安全，請檢查路徑、擁有者和權限。"},
  "local_cutover_unsafe_state": {"en": "Local cutover paused. A required local file or directory could not be verified as safe.", "zh": "本機切換已暫停。無法確認切換所需的本機檔案或目錄是否安全。"},
  "local_cutover_unsupported_store": {"en": "Local cutover paused. This legacy database layout is unsupported.", "zh": "本機切換已暫停。目前不支援這個舊版資料庫格式。"},
  "local_cutover_invalid_store": {"en": "Local cutover paused. The legacy store did not pass the data integrity checks.", "zh": "本機切換已暫停。舊版資料庫未通過資料完整性檢查。"},
  "local_cutover_backup_unverified": {"en": "Local cutover paused. Setup could not create or verify the migration backup.", "zh": "本機切換已暫停。安裝程式無法建立或驗證搬移備份。"},
  "local_cutover_target_unverified": {"en": "Local cutover paused. The migrated store could not be verified.", "zh": "本機切換已暫停。無法驗證搬移後的資料庫。"},
  "local_cutover_client_unavailable": {"en": "Local cutover paused. A registered MCP client is unavailable or lacks the required commands.", "zh": "本機切換已暫停。有已註冊的 MCP 工具目前無法使用，或不支援必要指令。"},
  "local_cutover_client_changed": {"en": "Local cutover paused. A registered MCP entry differs from the local installation record.", "zh": "本機切換已暫停。有已註冊的 MCP 項目與本機安裝紀錄不符。"},
  "local_cutover_capture_unverified": {"en": "Local cutover paused. The legacy capture settings or migration records could not be verified.", "zh": "本機切換已暫停。無法驗證舊版擷取設定或搬移紀錄。"},
  "local_cutover_state_busy": {"en": "Local cutover paused. Another local operation holds the setup lock. Wait for it to finish, then retry.", "zh": "本機切換已暫停。另一項本機作業持有安裝鎖，請等它結束後再試。"},
  "local_cutover_installation_required": {"en": "Local cutover paused. An installed local engine is required.", "zh": "本機切換已暫停。必須先安裝本機引擎。"},
  "local_cutover_platform": {"en": "Local cutover is available on supported Linux and macOS hosts.", "zh": "本機切換適用於受支援的 Linux 和 macOS 主機。"},
  "local_cutover_prepare_failed": {"en": "Local cutover paused. An unexpected error interrupted preparation.", "zh": "本機切換已暫停。準備切換時發生未預期的錯誤。"},
  "local_cutover_stale_prepare": {
    "en": "The saved cutover targets a different local engine. To return to legacy setup and retry the cutover, run local-cutover --abort, then setup --local.",
    "zh": "先前準備的切換使用了不同的本機引擎。要回到舊版安裝流程並重試切換，請先執行 local-cutover --abort，再執行 setup --local。"
  },
  "local_cutover_paused_recovery": {
    "en": "Run local-cutover --abort to return to legacy setup.",
    "zh": "執行 local-cutover --abort 回到舊版安裝流程。"
  },
  "local_cutover_candidate_unverified": {"en": "Local cutover paused. The candidate engine could not be verified.", "zh": "本機切換已暫停。無法驗證候選引擎。"},
  "local_mcp_in_process": {"en": "MCP clients started with this environment are served in-process (daemon skipped: daemon_node_injection).", "zh": "用這個環境啟動的 MCP 工具會在自己的程序裡服務（略過背景服務：daemon_node_injection）。"},
  "local_cutover_finishing": {"en": "A local upgrade is already being confirmed. Run local-cutover --confirm to finish it.", "zh": "本機升級已開始確認。請執行 local-cutover --confirm 完成升級。"},
  "local_cutover_pending": {"en": "A local upgrade is waiting for confirmation. Run local-cutover --confirm to finish it, or local-cutover --abort to go back, then run this command again.", "zh": "本機升級正在等你確認。執行 local-cutover --confirm 完成升級，或執行 local-cutover --abort 回到原本的版本，然後再執行一次這個指令。"},
  "local_cutover_abort_before_confirm": {
    "en": "You can go back before confirming with this command.",
    "zh": "確認前可以執行以下指令回到原本的版本。",
  },
  "local_cutover_interrupted": {"en": "A local upgrade was interrupted. Run setup --local to continue it, or local-cutover --abort to go back, then run this command again.", "zh": "本機升級中途中斷了。執行 setup --local 繼續升級，或執行 local-cutover --abort 回到原本的版本，然後再執行一次這個指令。"},
  "local_cutover_reprepare": {"en": "The waiting local upgrade was prepared by an older version of Cairn. Preparing it again with this version.", "zh": "等待確認的本機升級是用舊版 Cairn 準備的，現在用這一版重新準備。"},
  "local_cutover_candidate_changed": {"en": "The waiting local upgrade was prepared by an older version of Cairn. Run npx @cairn-ink/memory@latest setup --local to prepare it again.", "zh": "等待確認的本機升級是用舊版 Cairn 準備的。請執行 npx @cairn-ink/memory@latest setup --local 重新準備。"},
  "local_cutover_not_prepared": {"en": "Nothing to confirm yet. Run npx @cairn-ink/memory setup --local; it prints local-cutover --confirm when the upgrade is ready.", "zh": "目前還沒有可以確認的升級。請先執行 npx @cairn-ink/memory setup --local，準備好時它會印出 local-cutover --confirm。"},
  "local_next_finish_upgrade": {"en": "Next: run setup --local again. It starts the upgrade, or says why it cannot.", "zh": "接下來：再執行一次 setup --local。它會開始升級，或說明為什麼不能升級。"},
  "local_provider_consent_v2": {"en": "If you agree, Cairn may send card text and the queries you enter in find_memory_candidates and read_memory_context to OpenAI to create embeddings. A query is usually your whole message, because Cairn asks your assistant to pass it on. Your assistant also searches before it starts work in a project, so the message in which you give it work is sent too. Turning off conversation saving does not stop these queries. Cairn sends card text in the background, a few cards at a time. This includes cards built before you agree, and a card is sent again after it changes. A card's text is one message from your saved conversations, yours or the assistant's. Cairn sends its beginning, up to about 8 KB, to text-embedding-3-small. Keys, tokens and passwords in a format Cairn recognizes are replaced with [REDACTED] first; everything else is sent as written. Queries are sent when your memories or cards have stored vectors, once per search and once more for each further page of results. Keyless installs and installs that have not agreed to v2 send neither. Forgetting or deleting a card, or forgetting its source, removes its vector in the same transaction. If embedding fails, a new search returns word matches without an error. If OpenAI does not answer, the search first waits for it, by default about 1.5 seconds at most. This setup step backs up an existing v9 store before upgrading it to v10 and prints the verified backup location.", "zh": "如果你同意，Cairn 會將卡片文字，以及你在 find_memory_candidates 和 read_memory_context 輸入的查詢，傳給 OpenAI 產生 embeddings。查詢通常就是你那則訊息的全文，因為 Cairn 會請 AI 直接帶過去。AI 開始做專案的工作以前也會先找一次，所以你交代工作的那則訊息也會送去。關掉對話保存，不會停止傳送查詢。Cairn 會在背景分批傳送卡片文字，每次幾張。同意之前就建好的卡片也會送；卡片改過之後會再送一次。卡片文字是你存下的對話裡的某一則訊息，可能是你說的，也可能是助理回的。Cairn 會把它的開頭一段，最多約 8 KB，傳給 text-embedding-3-small。認得出格式的金鑰、token、密碼會先換成 [REDACTED]，其他內容照原文。記憶或卡片有已存的向量時就會傳送查詢，每次搜尋一次，往下翻頁時每頁再傳一次。沒有金鑰或尚未同意 v2 的安裝，這兩種內容都不會傳送。忘掉或刪掉卡片，或忘掉卡片的來源時，卡片向量會在同一個交易裡刪掉。如果產生 embeddings 失敗，新的搜尋會回傳字詞比對的結果，不報錯。如果 OpenAI 一直不回應，會先等一下，預設最多約 1.5 秒。這一步會先備份既有的 v9 記憶庫，再升級到 v10，並印出已驗證的備份位置。"},
  "local_provider_restart": {"en": "Restart your MCP clients.", "zh": "請重新開啟你的 MCP 用戶端。"},
  "local_provider_agree_prompt": {"en": "Agree? (y/N) ", "zh": "同意嗎？(y/N) "},
  "local_provider_withdraw_absent": {"en": "No card-embedding consent is recorded.", "zh": "沒有卡片 embedding 的同意紀錄。"},
  "local_provider_withdraw_unconfirmed": {"en": "Cairn cannot confirm whether card-embedding consent is recorded. Repair the local installation first.", "zh": "Cairn 無法確認是否有卡片 embedding 的同意紀錄。請先修復本機安裝。"},
  "local_provider_withdraw_failed": {"en": "Cairn could not safely remove the card-embedding consent record. The record may still be in place. To stop requests, remove OPENAI_API_KEY from your tools' environment and restart them.", "zh": "Cairn 無法安全移除卡片 embedding 的同意紀錄。同意紀錄可能還在。要停止傳送請求，請從工具的環境變數移除 OPENAI_API_KEY，再重新啟動工具。"},
  "local_provider_withdraw_deleted": {"en": "Card-embedding consent deleted. Cairn no longer sends text from this store to OpenAI.", "zh": "已刪除卡片 embedding 的同意紀錄。Cairn 不再把這個儲存庫的文字傳給 OpenAI。"},
  "local_provider_withdraw_key": {"en": "While OPENAI_API_KEY is set, the next setup --local asks again, and even pressing Enter records consent for memory text. To stop completely, also remove OPENAI_API_KEY from your tools' environment and restart them.", "zh": "只要還有設定 OPENAI_API_KEY，下次執行 setup --local 時就會再詢問同意。直接按 Enter 也會記錄你同意傳送記憶文字。要完全停止傳送，請從工具的環境變數移除 OPENAI_API_KEY，再重新啟動工具。"},
  "local_provider_withdraw_pending_deleted": {"en": "Card-embedding consent deleted. After you confirm the upgrade, Cairn will not send text from this store to OpenAI.", "zh": "已刪除卡片 embedding 的同意紀錄。確認升級之後，Cairn 不會把這個儲存庫的文字傳給 OpenAI。"},
  "local_provider_withdraw_pending_engine": {"en": "Until then, your tools still use the previous engine, which ignores this setting: while your tools can see OPENAI_API_KEY, it sends memories and search text to OpenAI. The same applies if you run local-cutover --abort. To stop these requests, remove OPENAI_API_KEY from your tools' environment and restart them.", "zh": "在那之前，你的工具用的仍是舊引擎，舊引擎不看這項設定：只要工具看得到 OPENAI_API_KEY，它就會把記憶和搜尋文字傳給 OpenAI。執行 local-cutover --abort 回到舊引擎也一樣。要停止這些傳送，請從工具的環境變數移除 OPENAI_API_KEY，再重新啟動工具。"},
  "local_provider_withdraw_in_flight": {"en": "A request Cairn had already started sending when you ran this command may still finish.", "zh": "執行這個指令時已經開始傳送的請求，仍可能傳送完成。"},
  "local_purge_withdraw_consent": {"en": "Cairn keeps the configuration for upgraded local stores. To delete only the card-embedding consent, run\nnpx @cairn-ink/memory setup --local --withdraw-card-embeddings", "zh": "Cairn 會保留已升級的本機儲存庫設定。若只要刪除卡片 embedding 的同意紀錄，請執行\nnpx @cairn-ink/memory setup --local --withdraw-card-embeddings"},
  "local_provider_agree_hint": {"en": "To agree, rerun setup --local with --agree-card-embeddings.", "zh": "要同意，請加上 --agree-card-embeddings 再執行一次 setup --local。"},
  "local_provider_agree_needs_key": {"en": "--agree-card-embeddings needs OPENAI_API_KEY.", "zh": "使用 --agree-card-embeddings 需要設定 OPENAI_API_KEY。"},
  "local_provider_agree_after_upgrade": {"en": "The upgrade finished. To turn on card embeddings, rerun setup --local --agree-card-embeddings.", "zh": "升級已完成。要開啟卡片 embeddings，請再執行一次 setup --local --agree-card-embeddings。"},
  "local_privacy": {
    en: `${localPrivacyIntro.en}\n${localProviderDisclosure.en}`,
    zh: `${localPrivacyIntro.zh}\n${localProviderDisclosure.zh}`,
  },
  "local_cutover_attempt_changed": {
    en: "Setup stopped because the local upgrade changed while it was waiting.",
    zh: "等待期間，本機升級作業已變更，因此安裝程式已停止。",
  },
  "local_capture_conflict": {
    en: `Choose either ${LOCAL_CAPTURE_FLAG} or --no-capture.`,
    zh: `${LOCAL_CAPTURE_FLAG} 和 --no-capture 只能選一個。`,
  },
  "local_capture_engine_retry": {
    en: `Setup could not install or verify the local engine. To retry saving, run\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
    zh: `無法安裝或驗證本機引擎。若要再次嘗試開啟對話儲存，請執行\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
  },
  "local_capture_preview": {
    en: "A dry run cannot start saving. Run setup again without --dry-run.",
    zh: "預覽不會開啟對話儲存。請移除 --dry-run 後重新執行安裝。",
  },
  "local_capture_no_clients": {
    en: "No tools were selected. Run setup again and select a tool.",
    zh: "未選擇工具。請重新執行安裝並選擇工具。",
  },
  "local_capture_disabled_handoff": {
    en: "Setup cannot restart automatic saving after the prepared installation was disabled. Use remember_memory to save individual memories.",
    zh: "準備好的擷取安裝已停用，安裝程式無法重新開啟自動儲存。請用 remember_memory 逐筆儲存記憶。",
  },
  "local_saving_setup_failed": {
    en: "Conversation saving is off. The rest of setup did not finish.",
    zh: "對話儲存已關閉，但其餘的安裝步驟沒有完成。",
  },
  "local_saving_pending": {
    en: "Conversation saving for {client} could not be turned off yet. Your choice is saved. Run this again:",
    zh: "{client} 的對話儲存還沒關成。你的選擇已經記下來，請再執行一次：",
  },
  "local_saving_not_recorded": {
    en: "Your choice could not be saved, so nothing was changed. Run this again:",
    zh: "無法記錄你的選擇，因此沒有變更任何東西。請再執行一次：",
  },
  "local_saving_kept": {
    en: "Conversation saving stays off for {client} because you turned saving off earlier. To turn it on, run",
    zh: "你之前關閉過對話儲存，所以 {client} 維持關閉。要開啟請執行",
  },
  "local_saving_unreadable": {
    en: "Conversation saving is off for {client} because Cairn cannot read {path}. Restore or fix this file, then check the status again.",
    zh: "Cairn 讀不到 {path}，所以 {client} 的對話儲存是關閉的。請還原或修好這個檔案，再看一次狀態。",
  },
  "local_saving_wait": {
    en: "Waiting for {client} to finish saving the current message...",
    zh: "正在等 {client} 存完目前這一則…",
  },
  "local_saving_busy": {
    en: "Waited 45 seconds, but {client} was still busy, so its saving setting was not changed. Run the same command again in a moment.",
    zh: "等了 45 秒，{client} 還在忙，所以它的保存設定沒有改。請過一會再執行一次同一個指令。",
  },
  "local_disable_abort": {
    en: "An upgrade is waiting for confirmation, so saving cannot be turned off yet. Cancel the upgrade, then turn saving off:",
    zh: "升級正在等待確認，現在還不能關閉對話儲存。請先取消升級，再關閉：",
  },
  "local_disable_finish": {
    en: "The upgrade has already started, so saving cannot be turned off yet. Finish the upgrade, then turn saving off:",
    zh: "升級已經開始，現在還不能關閉對話儲存。請先完成升級，再關閉：",
  },
  "local_location_used": {
    en: "A previous installation used this location, so setup will not reuse it. Set CAIRN_MEMORY_HOME to a new folder and run setup again. Use the same setting for later cairn-memory commands.",
    zh: "先前的安裝用過這個位置，安裝程式不會重用。請把 CAIRN_MEMORY_HOME 設成新的資料夾，再執行一次 setup。之後的 cairn-memory 指令也要帶同一個設定。",
  },
  "local_capture_client_disabled": {
    en: "After the upgrade, saving cannot be turned back on for {client}. Use the memory tools to save individual memories.",
    zh: "升級後無法為 {client} 重新開啟對話儲存。請改用記憶工具逐筆儲存記憶。",
  },
  "local_cutover_left_out": {
    en: "{client} is not connected to local memory. After this upgrade, this version cannot save its conversations. To include it, run these commands instead of the next one:",
    zh: "{client} 還沒有連上本機記憶。升級以後，這個版本沒辦法保存它的對話。要一起用的話，先不要執行下一個指令，請改執行：",
  },
  "local_capture_folder_replaced": {
    en: "The folder where {client} keeps its conversations was deleted or replaced after setup, so new conversations are not saved:",
    zh: "設定完成以後，{client} 放對話的資料夾被刪掉或換掉了，所以新的對話沒有存下來：",
  },
  "local_capture_disk_number": {
    en: "New conversations of {client} are not saved. The disk has got another number since the computer started again, and the previous engine does not accept that. Memories that are already saved are kept. To continue saving, run this command and confirm the upgrade:",
    zh: "{client} 的新對話沒有存下來。電腦重新開機以後，硬碟換了編號，舊引擎不接受。已經存的記憶都還在。要繼續儲存的話，請執行這個指令，並確認升級：",
  },
  "local_capture_folder_back": {
    en: "This version cannot switch to a new folder. To continue saving, put the old one back, run setup --local again and follow what it says. To keep saving off, run config --local-capture off --client {client}. Memories that are already saved are kept.",
    zh: "這個版本還無法改用新的資料夾。要繼續儲存的話，請把舊資料夾放回原位，再執行一次 setup --local，照畫面做完。不想再存的話，請執行 config --local-capture off --client {client}。已經存的記憶都還在。",
  },
  "local_capture_entries_missing": {
    "en": "{client} conversations may not be saved, because all or some of Cairn's entries are missing from this file:",
    "zh": "{client} 的對話可能沒有存下來，因為這個檔案裡 Cairn 的項目不見了，或是少了幾個："
  },
  "local_cutover_entries_changed": {
    "en": "The upgrade cannot continue, because Cairn's {client} entries are missing from this file or were changed:",
    "zh": "升級沒辦法繼續，因為這個檔案裡 Cairn 給 {client} 的項目不見了，或是被改過："
  },
  "local_capture_entries_conflict": {
    "en": "First correct this file. The Cairn plugin must be off, and no other hook may have cairn-memory in its command. It must be valid JSON in an ordinary file, not a link, that only you can change:",
    "zh": "請先改好這個檔案：Cairn 外掛要關掉，其他項目的指令裡不能有 cairn-memory。內容要是正確的 JSON，檔案不能是捷徑（symbolic link），而且只有你能改它："
  },
  "local_capture_entries_back": {
    "en": "To repair this, run these commands in this order. The memories that you have stay.",
    "zh": "要修好的話，請依序執行下面的指令。已經存的記憶都會留著。"
  },
  "local_capture_client_added": {
    en: "This version cannot turn on saving for {client}. Use the memory tools to save individual memories.",
    zh: "這個版本還無法為 {client} 開啟對話儲存。請改用記憶工具逐筆儲存記憶。",
  },
  "local_capture_after_upgrade": {
    en: "Conversation saving cannot be turned back on after the upgrade. Use the memory tools to save individual memories.",
    zh: "升級後無法重新開啟對話儲存。請改用記憶工具逐筆儲存記憶。",
  },
  "local_capture_during_upgrade": {
    en: "Setup cannot turn on conversation saving during an upgrade. To check the upgrade before continuing, run\nnpx @cairn-ink/memory status",
    zh: "升級期間無法開啟對話儲存。請先查看升級進度再繼續，指令是\nnpx @cairn-ink/memory status",
  },
  "local_capture_unscoped": {
    en: `Turning saving back on requires upgrading all clients together. Run\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
    zh: `重新開啟對話儲存需要一起升級所有工具。請執行\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
  },
  "local_capture_prepared": {
    en: "Saving must wait for the upgrade. Run this command and follow the confirmation instructions:\nnpx @cairn-ink/memory setup --local",
    zh: "升級完成後才能儲存對話。請執行下面的指令，依照提示確認升級：\nnpx @cairn-ink/memory setup --local",
  },
  "local_capture_legacy_off": {
    en: "Setup kept your previous engine’s off setting. To enable saving, run\nnpx @cairn-ink/memory config --local-capture on",
    zh: "安裝程式保留了舊引擎的關閉設定。要開啟對話儲存，請執行\nnpx @cairn-ink/memory config --local-capture on",
  },
  "local_capture_retry": {
    en: `Setup could not start saving. Check the capture status above, then retry\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
    zh: `無法開始儲存對話。請查看上方的擷取狀態，再重新執行\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
  },
  "local_capture_resume": {
    en: "Turn conversation saving back on? (y/N) ",
    zh: "要重新開啟對話儲存嗎？ (y/N) ",
  },
  "local_capture_use_setup": {
    en: `To turn on conversation saving with the current engine, run\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
    zh: `要在新版引擎上開啟對話儲存，請執行\nnpx @cairn-ink/memory setup --local ${LOCAL_CAPTURE_FLAG}`,
  },
  "local_fresh_privacy": {
    en: `${localPrivacyIntro.en}\nSetup installs the previous local engine with an empty store, then upgrades it to the current engine in the same run. If the upgrade cannot finish, setup keeps the previous engine and says so.\nUntil the upgrade finishes: ${legacyProviderDisclosure.en}\nAfter the upgrade, the local engine ${upgradedProviderDisclosure.en}`,
    zh: `${localPrivacyIntro.zh}\n安裝會先裝舊版本機引擎和一個空的資料庫，再在同一次執行裡升級到新版引擎。升級沒辦法完成時，會先留在舊版引擎，並告訴你。\n升級完成前：${legacyProviderDisclosure.zh}\n升級後，新版的本機引擎${upgradedProviderDisclosure.zh}`,
  },
  "local_fresh_active": {
    en: "Local memory is ready on the current local engine. Restart your MCP clients.",
    zh: "本機記憶已經裝好，用的是新版本機引擎。請重新啟動你的 MCP 工具。",
  },
  "local_fresh_kept_legacy": {
    en: "Setup kept the previous local engine because the upgrade to the current engine could not finish. Your local memory works.",
    zh: "升級到新版引擎沒有完成，所以先留在舊版本機引擎，本機記憶照常可以用。",
  },
  "local_legacy_privacy": {
    en: `${localPrivacyIntro.en}\n${legacyCutoverDisclosure.en}`,
    zh: `${localPrivacyIntro.zh}\n${legacyCutoverDisclosure.zh}`,
  },
  "local_raw_arguments": {"en": "Use npx @cairn-ink/memory raw list [--client claude|codex] or raw delete <conversation-id> [--yes]. Give exactly one id, without wildcards. Delete previews unless --yes is given.", "zh": "請用 npx @cairn-ink/memory raw list [--client claude|codex] 或 raw delete <conversation-id> [--yes]。一次只能指定一個 id，不能用萬用字元；加上 --yes 才會刪除。"},
  "local_raw_unavailable": {"en": "Raw management requires an installed local client. It is unavailable in cloud mode or when local settings cannot be verified. Run setup --local for local storage.", "zh": "Raw 管理需要已安裝的本機工具。雲端模式或無法確認本機設定時不能使用；本機儲存請執行 setup --local。"},
  "local_capture_notice": {
    en: `${localCaptureSetupNotice.en}\n${legacyCutoverDisclosure.en}`,
    zh: `${localCaptureSetupNotice.zh}\n${legacyCutoverDisclosure.zh}`,
  },
  "local_capture_setup_notice": localCaptureSetupNotice,
  "local_capture_upgrade_on_unavailable": {
    "en": "This upgraded local installation cannot turn capture back on. To turn it off, run npx @cairn-ink/memory config --local-capture off.",
    "zh": "這個本機安裝已升級，無法重新開啟擷取。若要關閉擷取，請執行 npx @cairn-ink/memory config --local-capture off。"
  },
  "local_capture_setup_off": {"en": "{client}: conversation saving is OFF ({reason}).", "zh": "{client}：對話儲存已關閉（{reason}）。"},
  "local_capture_setup_waiting": {"en": "{client}: conversation saving is OFF ({reason}); saving starts automatically once background format qualification passes.", "zh": "{client}：對話儲存已關閉（{reason}）；背景格式驗證通過後會自動開始儲存。"},
  "local_capture_disable_interrupted": {"en": "{client} local capture: turning off was interrupted; run `npx @cairn-ink/memory config --local-capture off` again.", "zh": "{client} 本機擷取：關閉作業中斷；請再次執行 `npx @cairn-ink/memory config --local-capture off`。"},
  "local_capture_codex_changed": formatChanged,
  "local_capture_codex_unchecked": {"en": "This Codex version has not been checked yet. Conversations are saved as usual.", "zh": "這個 Codex 版本還沒檢查過，對話照常存。"},
  "local_capture_codex_skips": formatUnread,
  "local_capture_codex_format": {"en": "{count} conversations stopped where the format is unknown. They continue after an update of Cairn.", "zh": "{count} 段對話停在讀不懂的地方，更新 Cairn 後會接著存。"},
  "local_capture_codex_refused": {"en": "{count} conversations are not saved: Codex marked them as not to be kept.", "zh": "{count} 段對話不存：Codex 標了不要保存。"},
  "local_capture_claude_stopped": {"en": "{count} conversations stopped and do not continue. To go on, open a new conversation.", "zh": "{count} 段對話停住了，不會再接。要繼續的話，請開新的對話。"},
  "local_capture_codex_stopped": {"en": "{count} conversations stopped and do not continue. New conversations are saved as usual.", "zh": "{count} 段對話停住了，不會再接。新開的對話會正常存。"},
  "local_capture_status": {"en": "{client} local capture: {state} ({reason}).{cap}", "zh": "{client} 本機擷取：{state}（{reason}）。{cap}"},
  "local_capture_previous_cap": {"en": " Raw cap: 200,000,000 bytes.", "zh": "Raw 上限：200,000,000 bytes。"},
  "local_capture_skipped_over_limit_records": {"en": "Over-limit records skipped: {count}.", "zh": "超過大小上限而略過的紀錄：{count} 筆。"},
  "local_capture_codex_macos": {"en": "Codex: this Mac still has the engine of an earlier Cairn version, which doesn't save Codex conversations on macOS. The memory tools work. To turn automatic saving on, run `npx @cairn-ink/memory setup --local`.", "zh": "Codex：這台 Mac 上的 Cairn 引擎還是舊版，不會保存 Codex 的對話；記憶工具可以正常使用。要打開自動保存，請執行 `npx @cairn-ink/memory setup --local`。"},
  "local_capture_codex_approval": {"en": "Codex: approve the new entries in /hooks.", "zh": "Codex：請到 /hooks 核准新增的項目。"},
  "local_capture_qualification_status": {"en": "Codex format qualification: {state} ({reason}).", "zh": "Codex 格式驗證：{state}（{reason}）。"},
  "local_capture_last_qualified": {"en": "Last observed Codex format qualified. If capture stops after a Codex update, rerun setup.", "zh": "上次觀察到的 Codex 格式已通過驗證。若 Codex 更新後擷取停止，請重新執行 setup。"},
  "local_capture_qualification": {"en": "Codex capture waits for format qualification. After a Codex update, capture resumes once background qualification passes; rerun setup after a Codex update if it stays pending or failed.", "zh": "Codex 擷取正在等待格式驗證。Codex 更新後，背景驗證通過就會恢復擷取；若持續等待或驗證失敗，請重新執行 setup。"},
  "local_setup_unfinished": {"en": "The last setup did not finish. Until it does, local memory is stopped: new messages are not saved, and nothing is recalled. Run the same command again, usually:", "zh": "上次安裝或更新沒有做完。做完以前，本機記憶是停的：新的對話不會保存，也讀不到記憶。請把上次的指令再執行一次，通常是："},
  "local_capture_unsaved": {"en": "{clients} conversations are not saved until the upgrade is finished.", "zh": "升級完成前，{clients} 的對話不會保存。"},
  "local_root_invalid": {"zh": "本機記憶目錄不安全，請檢查路徑、擁有者和權限。", "en": "The local memory directory is unsafe. Check its path, owner and permissions."},
  "local_lock_stale": {"zh": "找到已停止的安裝鎖檔。請確認沒有 npm 安裝仍在執行，再刪除鎖檔重試。", "en": "A stopped setup left a lock file. Confirm no npm install is running before removing it and trying again."},
  "local_operation_pending": {"zh": "本機安裝尚未完成，請先解除所有本機連接，不能只選一個工具。", "en": "Local setup is unfinished. Uninstall all local connections without --client."},
  "codex_lock_empty": {"zh": "中斷的 Cairn 安裝留下一個空的 Codex 設定鎖檔。請先確認沒有其他 Cairn 安裝程式正在執行，再刪除它後重試。", "en": "An interrupted Cairn setup left an empty Codex lock file. If no other Cairn setup is running, remove it and try again."},
  "codex_lock_stale": {"zh": "找到已停止的 Codex 設定鎖檔，請先刪除它再試。", "en": "A stopped Codex setup left a lock file. Remove it before trying again."},
  "local_recovery_required": {"zh": "你的記憶仍在這台電腦上。請不要刪除 Cairn 的任何檔案，也先不要再執行 Cairn 的安裝或解除指令。請到下列網址開 issue。issue 是公開的，只要附下面這一行，不要貼記憶內容或檔案路徑。\nhttps://github.com/Cairn-ink/cairn-memory/issues\n{diagnostic}", "en": "Your memories are still on this computer. Don't delete any Cairn files or run other Cairn setup or uninstall commands. Open an issue at the link below. Issues are public: include only the line below, not your memories or file paths.\nhttps://github.com/Cairn-ink/cairn-memory/issues\n{diagnostic}"},
  "local_legacy_recovery_required": {"zh": "本機安裝紀錄無法安全讀取，請先解除連接並清除設定。", "en": "The local installation record cannot be read safely. Detach and purge it first."},
  "local_record_unreadable": {"zh": "本機安裝紀錄無法安全讀取。", "en": "The local installation record cannot be read safely."},
  "local_reattach_resume": {"zh": "本機記憶重新連接到一半。請執行下列指令，繼續連接原先選取的工具。", "en": "Local memory reattachment is unfinished. Run the command below to finish connecting the originally selected clients."},
  "local_sqlite_upgrade_backup_path": {"en": "Verified SQLite v9 backup: {path}", "zh": "已驗證的 SQLite v9 備份：{path}"},
  "local_sqlite_upgrade_resume": {"en": "A local SQLite upgrade is pending.", "zh": "本機 SQLite 升級尚未完成。"},
  "local_sqlite_upgrade_busy": {"en": "Close Cairn MCP sessions, capture jobs and other connections using this store, then rerun setup --local.", "zh": "請關閉使用這個資料庫的 Cairn MCP 工作階段、擷取工作和其他連線，再跑一次 setup --local。"},
  "local_sqlite_upgrade_foreign_fence": {"en": "This SQLite upgrade is blocked by an unrecognized repair file. It is safe to remove this file only when no Cairn MCP server is running. Then rerun setup --local.\n{fencePath}", "zh": "SQLite 升級因無法辨識的修復檔而停止。只有在沒有任何 Cairn MCP 伺服器執行時，才可以安全刪除這個檔案。刪除後請再執行一次 setup --local。\n{fencePath}"},
  "local_sqlite_upgrade_unsafe_path": {"en": "SQLite upgrade refused an unsafe database or backup path. Check the path, permissions and hard links.", "zh": "SQLite 升級拒絕了不安全的資料庫或備份路徑。請檢查路徑、權限與硬連結。"},
  "local_sqlite_upgrade_store_refused": {"en": "SQLite store identity or schema does not match this installation.", "zh": "SQLite 資料庫的身分或版本與這套安裝不符。"},
  "local_sqlite_upgrade_store_newer": {"en": "This store was upgraded by a newer version of Cairn. Run the latest setup:", "zh": "這個資料庫已經被較新版的 Cairn 升級過。請執行最新版的 setup："},
  "local_sqlite_upgrade_backup_refused": {"en": "SQLite upgrade could not verify the backup ({code}): {path}", "zh": "SQLite 升級無法驗證備份（{code}）：{path}"},
  "local_sqlite_upgrade_io": {"en": "SQLite upgrade could not finish. Check storage and permissions, then rerun setup --local.", "zh": "SQLite 升級未能完成。請檢查儲存空間與權限，再跑一次 setup --local。"},
  "local_orphan": {"zh": "找到本機記憶，但沒有有效的安裝紀錄，請先解除連接。", "en": "Local memory has no valid installation record. Detach it first."},
  "local_client_home_changed": {"zh": "{client} 的設定目錄變了，請使用原本的環境重新執行。", "en": "The {client} configuration home changed. Rerun with the original environment."},
  "claude_mcp_required": {"zh": "Claude Code 尚不支援所需的 MCP 指令，請手動加入。", "en": "Claude Code lacks the required MCP commands. Add the entry manually."},
  "claude_mcp_drifted": {"zh": "Claude Code 的本機記憶項目被改過，請先檢查，這次沒有移除它。", "en": "The Claude Code local entry changed. Check it before replacing it."},
  "local_registration_environment": {"en": "The {client} cairn-local entry has its own launch settings ({names}). Setup would remove them, so it stopped before changing the entry. In that entry, set the values shown above and keep its other settings. Then run setup again.", "zh": "{client} 的 cairn-local 項目有自己的啟動設定（{names}）。繼續會把它們刪掉，所以 setup 在改動項目前先停下來。請在這個項目裡設定上面列出的值，其他設定保留，再跑一次 setup。"},
  "local_registration_environment_terminal": {"en": "The {client} cairn-local entry has its own environment settings ({names}). Setup can keep them only when it runs from a terminal outside Claude Code, with Claude Code 2.1.327 or later, so it stopped before changing the entry. Run setup again from such a terminal.", "zh": "{client} 的 cairn-local 項目有自己的環境設定（{names}）。只有在 Claude Code 外面的終端機執行、而且 Claude Code 是 2.1.327 以後的版本，setup 才能保留它們，所以這次在改動項目前先停下來。請在這樣的終端機再跑一次 setup。"},
  "local_registration_environment_restored": {"en": "Setup could not update the {client} cairn-local entry, so it put the entry back as it was, with its own launch settings ({names}). In that entry, set the values shown above and keep its other settings. Then run setup again.", "zh": "setup 沒辦法更新 {client} 的 cairn-local 項目，所以把項目放回原本的樣子，連同它自己的啟動設定（{names}）。請在這個項目裡設定上面列出的值，其他設定保留，再跑一次 setup。"},
  "local_registration_environment_lost": {"en": "Check these environment settings in the {client} cairn-local entry and add back any that are missing or changed: {names}.", "zh": "請檢查 {client} 的 cairn-local 項目裡的這些環境設定，少了或被改掉的請加回去：{names}。"},
  "claude_mcp_restore_failed": {"zh": "Claude Code 的原本項目還原失敗，請執行還原指令。", "en": "Restoring the previous Claude Code entry failed. Run the restore command."},
  "claude_mcp_unverified": {"zh": "無法確認 Claude Code 的本機記憶項目，請檢查設定後再試。", "en": "The Claude Code local entry could not be verified. Check it and retry."},
  "codex_mcp_required": {"zh": "Codex 尚不支援所需的 MCP 指令，請手動加入。", "en": "Codex lacks the required MCP commands. Add the entry manually."},
  "codex_mcp_unverified": {"zh": "無法確認 Codex 的本機記憶項目，請檢查手動設定後再試。", "en": "The Codex local entry could not be verified. Check the manual settings."},
  "local_manual_claude": {"zh": "手動加入 Claude Code：", "en": "Add to Claude Code manually:"},
  "local_manual_codex": {"zh": "把這段加入 Codex 的 config.toml：", "en": "Add this to the Codex config.toml:"},
  "local_registered": {"zh": "✓ {client} 已連接本機記憶（cairn-local）", "en": "✓ {client} connected to local memory (cairn-local)"},
  "local_done": {"zh": "✓ 本機記憶設定完成。", "en": "✓ Local memory setup complete."},
  "local_status_client": {"zh": "{client}：本機記憶（cairn-local）", "en": "{client}: local memory (cairn-local)"},
  "local_status_engine": {"zh": "  引擎：已安裝 {version}", "en": "  Engine: installed {version}"},
  "local_status_node_ok": {"zh": "  Node：可用", "en": "  Node: available"},
  "local_status_node_missing": {"zh": "  Node：找不到，請重跑 setup --local", "en": "  Node: missing, rerun setup --local"},
  "local_status_registration": {"zh": "  連接：{state}", "en": "  Registration: {state}"},
  "local_registration_registered": {"zh": "已註冊", "en": "registered"},
  "local_registration_missing": {"zh": "找不到，請重跑 setup --local", "en": "missing, rerun setup --local"},
  "local_registration_unknown": {"zh": "無法確認", "en": "unknown"},
  "local_status_unverified": {"zh": "  尚未啟動引擎檢查連線。", "en": "  The engine was not started to test the connection."},
  "local_status_detached": {"zh": "  本機記憶已解除連接，資料目錄保留。", "en": "  Local memory is detached; the data directory is kept."},
  "local_status_stale_registration": {"zh": "  本機紀錄為已解除安裝：setup --local 接管；uninstall --local 解除連接。", "en": "  Local record uninstalled: setup --local re-adopts; uninstall --local detaches."},
  "local_status_data": {"zh": "  資料：~/.cairn-memory/data", "en": "  Data: ~/.cairn-memory/data"},
  "local_status_data_private": {"zh": "  資料：自訂目錄（完整路徑請用 --verbose）", "en": "  Data: custom directory (use --verbose for the full path)"},
  "local_status_failed_dirs": {"zh": "  保留的失敗安裝：", "en": "  Retained failed installations:"},
  "local_provider_calls_started_at": {"en": "Process started at (UTC)", "zh": "程序啟動時間（UTC）"},
  "local_provider_calls_counts": {"en": "Provider calls since start", "zh": "程序啟動後的供應商呼叫次數"},
  "local_dry_run": {"zh": "預覽：將安裝或驗證本機引擎、註冊所選工具，並依偏好設定 Raw 擷取；不會寫入設定。", "en": "Preview: install or verify the local engine, register the selected tools and configure Raw capture according to the saved preference."},
  "local_uninstall_plan": {"zh": "將先關閉擷取並移除 hooks，再解除所選工具的 cairn-local 連接；保留資料、擷取身分與綁定引擎。", "en": "Disable capture and remove its hooks, then detach cairn-local from the selected tools. Keep data, capture identity and its pinned runtime."},
  "local_uninstall_confirm": {"zh": "? 確定移除本機記憶設定嗎？(y/N) ", "en": "? Remove local memory setup? (y/N) "},
  "local_uninstall_done": {"zh": "✓ 已解除本機記憶連接。", "en": "✓ Local memory detached."},
  "local_removed_marker": {"en": "  Removed: retired marker", "zh": "  已移除停用標記："},
  "local_purge_remaining": {"en": "Remaining files and directories from the previous installation", "zh": "先前安裝留下的檔案與目錄"},
  "local_purge_changed": {"en": "Cairn could not verify the previous installation’s files. Open an issue at the link below. Issues are public. Include only the diagnostic line below. Omit memories and file paths.\nhttps://github.com/Cairn-ink/cairn-memory/issues\n{diagnostic}", "zh": "Cairn 無法核對先前安裝的檔案。請到下列網址開 issue。issue 是公開的，只要附下面這一行診斷資訊，不要貼記憶內容或檔案路徑。\nhttps://github.com/Cairn-ink/cairn-memory/issues\n{diagnostic}"},
  "local_purged": {"en": "Local memory is not installed.", "zh": "尚未安裝本機記憶。"},
  "local_purge_detaching": {"en": "Local uninstall was interrupted. Run the following command to finish.", "zh": "本機解除安裝已中斷。請執行下列指令完成作業。"},
  "local_purge_interrupted": {"en": "Local tools are detached. Run the following command to finish removing configuration.", "zh": "本機工具已解除連接。請執行下列指令，完成設定清除。"},
  "local_uninstall_receipt": {"zh": "  已移除：", "en": "  Removed:"},
  "local_uninstall_retained": {"zh": "無法證明所有工具都已解除連接，引擎保留。\n請檢查你使用的每個 Claude Code、Codex 設定目錄後，再手動移除。", "en": "The engine is retained because not every client home is proven detached.\nCheck every Claude Code and Codex home you use before removing it manually."},
  "local_data_kept": {"zh": "記憶資料會保留，確定不需要時可自行刪除。", "en": "Memory data is kept. You may delete it when you no longer need it."},
  "local_resume_hint": {"zh": "要繼續本機設定，請執行：", "en": "To continue setup, run:"},
  "progress_local_engine": {"zh": "本機引擎已安裝", "en": "local engine installed"},
  "progress_local_claude": {"zh": "Claude Code 已連接本機記憶", "en": "Claude Code connected to local memory"},
  "progress_local_codex": {"zh": "Codex 已連接本機記憶", "en": "Codex connected to local memory"},
  "local_setup_repeat": {"zh": "設定尚未完成。請把同樣的指令再執行一次。", "en": "Setup is incomplete. Run the same command again to continue."},
  "recovery_local_setup": {"zh": "設定尚未完成，重新執行可從中斷處繼續：", "en": "Setup is incomplete. Rerun to continue:"},
});
export function detectLanguage(env = process.env, locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  const selected = env.LC_ALL || env.LC_MESSAGES || env.LANG || locale;
  return /^zh/iu.test(selected) ? 'zh' : 'en';
}

export function message(lang, key, params = {}) {
  const template = messages[key]?.[lang] ?? messages.setup_failed?.[lang] ?? key;
  return template.replace(/\{(\w+)\}/gu, (_, name) => {
    if (name === 'endpointArg') return shellArgument(params.endpoint ?? DEFAULT_ENDPOINT);
    return String(params[name] ?? (name === 'defaultEndpoint' ? DEFAULT_ENDPOINT : ''));
  });
}

export function translator(lang) {
  const t = (key, params) => message(lang, key, params);
  t.locale = lang === 'zh' ? 'zh-TW' : 'en-US';
  return t;
}

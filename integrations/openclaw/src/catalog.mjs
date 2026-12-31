// OpenClaw 2026.12.7 to 2026.12.25, docs/plugins/plugin-inventory.md (core npm package).
// llmman, a model provider, is bundled and on by default since 2026.12.9.
export const allowedPlugins = Object.freeze([
  "cairn-memory", "active-memory", "advisor", "agent-guidance", "agentsapi", "alibaba", "anthropic",
  "apple-fm", "autoreview", "azure-speech", "bifrost", "bonjour", "browser", "canvas", "clawrouter",
  "cloudflare", "code-mode-quickjs", "copilot-proxy", "crabbox", "cua-computer", "deep-research",
  "deepgram", "device-pair", "document-extract", "elevenlabs", "fal", "file-transfer", "geolocation",
  "github", "github-copilot", "google", "huggingface", "kie", "knowledge", "linux-node", "litellm",
  "llama-cpp", "llm-task", "llmman", "lmstudio", "logbook", "memory-core", "memory-wiki", "microsoft",
  "microsoft-foundry", "migrate-claude", "migrate-hermes", "minimax", "nvidia", "oc-path", "ollama",
  "omlx", "onepassword", "openai", "opencode-go", "openrouter", "policy", "requesty", "rerank", "runway",
  "senseaudio", "sglang", "skill-workshop", "talk-voice", "together", "tts-local-cli", "vault", "vllm",
  "web-readability", "xai",
]);

// 2026.12.7 dist/extensions channel manifests and dist/channel-catalog.json,
// including setup envVars and both anyOf and allOf presence signals.
const bundled = ["a2a", "reef", "telegram", "x"];
const catalog = {
  "agentmail": ["AGENTMAIL_API_KEY"],
  "buzz": ["BUZZ_RELAY_URL", "BUZZ_PRIVATE_KEY"],
  "clickclack": ["CLICKCLACK_BOT_TOKEN"],
  "discord": ["DISCORD_BOT_TOKEN"],
  "feishu": ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_VERIFICATION_TOKEN", "FEISHU_ENCRYPT_KEY"],
  "googlechat": ["GOOGLE_CHAT_SERVICE_ACCOUNT", "GOOGLE_CHAT_SERVICE_ACCOUNT_FILE"],
  "imessage": [],
  "irc": ["IRC_HOST", "IRC_NICK"],
  "line": ["LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET"],
  "matrix": [
    "MATRIX_HOMESERVER", "MATRIX_USER_ID", "MATRIX_ACCESS_TOKEN", "MATRIX_PASSWORD", "MATRIX_DEVICE_ID",
    "MATRIX_DEVICE_NAME", "MATRIX_OPS_HOMESERVER", "MATRIX_OPS_ACCESS_TOKEN", "MATRIX_OPS_DEVICE_ID",
    "MATRIX_OPS_DEVICE_NAME",
  ],
  "mattermost": ["MATTERMOST_BOT_TOKEN", "MATTERMOST_URL"],
  "msteams": [
    "MSTEAMS_APP_ID", "MSTEAMS_APP_PASSWORD", "MSTEAMS_TENANT_ID", "MSTEAMS_AUTH_TYPE",
    "MSTEAMS_CERTIFICATE_PATH", "MSTEAMS_USE_MANAGED_IDENTITY",
  ],
  "nextcloud-talk": ["NEXTCLOUD_TALK_BOT_SECRET", "NEXTCLOUD_TALK_API_PASSWORD"],
  "nostr": ["NOSTR_PRIVATE_KEY"],
  "openclaw-weixin": [],
  "openclaw-zaloclawbot": [],
  "qqbot": ["QQBOT_APP_ID", "QQBOT_CLIENT_SECRET"],
  "raft": ["RAFT_PROFILE"],
  "signal": [],
  "slack": ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_USER_TOKEN"],
  "sms": [
    "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "TWILIO_SMS_FROM",
    "TWILIO_MESSAGING_SERVICE_SID",
  ],
  "synology-chat": ["SYNOLOGY_CHAT_TOKEN", "SYNOLOGY_CHAT_INCOMING_URL"],
  "tlon": [],
  "twitch": ["OPENCLAW_TWITCH_ACCESS_TOKEN"],
  "wecom": [],
  "whatsapp": [],
  "yuanbao": [],
  "zalo": ["ZALO_BOT_TOKEN"],
  "zalouser": ["ZALOUSER_PROFILE", "ZCA_PROFILE"],
};
export const channelIds = Object.freeze([...bundled, ...Object.keys(catalog)]);
const variables = new Set(Object.values(catalog).flat());
const prefixes = bundled.map((id) => id.toUpperCase() + "_");
export function channelVariable(name) {
  return variables.has(name) || prefixes.some((prefix) => name.startsWith(prefix));
}

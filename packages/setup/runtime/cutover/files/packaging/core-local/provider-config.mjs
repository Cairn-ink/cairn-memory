export const documentCardsReady = true;
export const CAPTURE_EXTRACT_MODEL = 'gpt-5.6-luna';
export const CAPTURE_EXTRACT_REASONING_EFFORT = 'low';
export const CAPTURE_EXTRACT_OUTPUT_RESERVE = 4096;
export const TOPICS_CLASSIFY_MODEL = 'gpt-5.4-mini-2026-03-17';
export const ENGINE_DEFAULT_MODEL = 'gpt-5.4-mini-2026-03-17';
export const CAPTURE_EXTRACT_CONTEXT_WINDOW = 1_050_000;
export const TOPICS_CLASSIFY_CONTEXT_WINDOW = 400_000;
export const ENGINE_DEFAULT_CONTEXT_WINDOW = 400_000;
export const recallModel = ENGINE_DEFAULT_MODEL;
// The installed setup consent selects the OpenAI baseline, with no URL override.
export const localProviderProfile = Object.freeze({
  providerApiKeyEnv: 'OPENAI_API_KEY',
  endpoint: 'https://api.openai.com/v1/',
});

export const localProviderConsentFile = 'provider-consent.json';

export function localProviderConsentText(owner, project, version = 1) {
  if (version !== 1 && version !== 2) throw new Error('provider_consent_version');
  return JSON.stringify({ version, owner, project, profile: 'openai-baseline-v' + version }) + '\n';
}

export function localProviderConsentVersion(text, owner, project) {
  if (text === undefined) return 0;
  if (text === localProviderConsentText(owner, project, 1)) return 1;
  if (text === localProviderConsentText(owner, project, 2)) return 2;
  return null;
}

// The value is available only to callers that checked the installation's consent.
export function localModelKey(environment, mode = 'value') {
  const name = localProviderProfile.providerApiKeyEnv;
  if (mode === 'presence') return Object.hasOwn(environment, name);
  const key = environment[name];
  if (!key) return null;
  if (typeof key !== 'string' || !key.trim() || /[\r\n\0]/u.test(key)) throw new Error('invalid_mcp_configuration');
  return key;
}

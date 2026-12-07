// Per-agent provider renderers: turn a provider (+ key + model) into env/args for one agent CLI.
// Secrets only ever go into env. Behaviour and limitations: docs/api.md, section "Provider-Renderer".

import { CHATGPT_CODEX_BASE } from '../../chatgpt/auth.js';
import {
  anthropicRoot,
  CHATGPT_TOKEN_HELPER,
  empty,
  keyOr,
  ollamaRoot,
  openaiBase,
  prefixed,
  type ProviderRender,
  type ProviderRenderer,
} from './common.js';

const isOpenAiLike = (k: string) => k === 'openai' || k === 'openai_compat' || k === 'openrouter' || k === 'ollama';
const isAnthropicLike = (k: string) => k === 'anthropic' || k === 'anthropic_compat';

// ---- Claude Code ------------------------------------------------------------------------------

export const renderClaude: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  switch (p.kind) {
    case 'anthropic':
      r.env.ANTHROPIC_API_KEY = apiKey;
      if (p.baseUrl) r.env.ANTHROPIC_BASE_URL = anthropicRoot(p);
      break;
    case 'anthropic_compat':
    case 'openrouter':
      r.env.ANTHROPIC_BASE_URL = anthropicRoot(p);
      r.env.ANTHROPIC_AUTH_TOKEN = apiKey;
      r.env.ANTHROPIC_API_KEY = '';
      // Start on the provider's model; otherwise the session opens on Claude Code's default model name,
      // which a gateway or local server does not serve (and whose 1M window is not the model's).
      if (model && p.kind === 'anthropic_compat') r.env.ANTHROPIC_MODEL = model;
      break;
    case 'ollama':
      // Ollama ≥ 0.14 serves the Anthropic Messages API at its root URL.
      r.env.ANTHROPIC_BASE_URL = ollamaRoot(p);
      r.env.ANTHROPIC_AUTH_TOKEN = keyOr(apiKey, 'ollama');
      r.env.ANTHROPIC_API_KEY = '';
      // Background/sub-agent requests would otherwise ask for Claude model names Ollama does not have.
      if (model) {
        r.env.ANTHROPIC_MODEL = model;
        r.env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
        r.env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
        r.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
      }
      break;
  }
  // Window of models Claude Code does not know (it assumes 200k); ignored for Claude models.
  if (contextWindow) r.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextWindow);
  return r;
};

// ---- Codex ------------------------------------------------------------------------------------

/** Codex falls back to a ~258k window and no auto-compaction for models without a catalog entry. */
const codexWindowArgs = (w: number | null | undefined): string[] =>
  w ? ['-c', `model_context_window=${w}`, '-c', `model_auto_compact_token_limit=${Math.floor(w * 0.9)}`] : [];

/** The Codex app-server has no effort field — the effort rides as a config override; the CLI clamps to what the model accepts. */
const codexEffortArgs = (e: string | null | undefined): string[] => (e ? ['-c', `model_reasoning_effort=${JSON.stringify(e)}`] : []);

export const renderCodex: ProviderRenderer = ({ provider: p, apiKey, chatgpt, contextWindow, reasoningEffort }) => {
  const r = empty();
  if (p.kind === 'openai_chatgpt') {
    // ChatGPT subscription: Codex asks Agentforge for the current access token (`auth.command`, re-run every
    // 5 min and after a 401), so long sessions survive token rotation. The account id travels as a header.
    r.env.VIBE_CHATGPT_ACCOUNT_ID = chatgpt?.accountId ?? '';
    const args = [
      '-c', `model_provider="vibe"`,
      '-c', `model_providers.vibe.name=${JSON.stringify(p.name)}`,
      '-c', `model_providers.vibe.base_url=${JSON.stringify(CHATGPT_CODEX_BASE)}`,
      '-c', `model_providers.vibe.wire_api="responses"`,
      '-c', `model_providers.vibe.auth.command=${JSON.stringify(CHATGPT_TOKEN_HELPER)}`,
      '-c', `model_providers.vibe.auth.args=[${JSON.stringify(p.id)}]`,
      '-c', `model_providers.vibe.env_http_headers={"ChatGPT-Account-ID"="VIBE_CHATGPT_ACCOUNT_ID"}`,
      ...codexEffortArgs(reasoningEffort),
    ];
    r.args = args;
    r.structuredArgs = [...args];
    return r;
  }
  if (p.kind === 'openai' && !p.baseUrl) {
    r.env.OPENAI_API_KEY = apiKey;
    r.args = [...codexEffortArgs(reasoningEffort)];
    r.structuredArgs = [...r.args];
    return r;
  }
  // Custom provider via config overrides; the user's config.toml stays untouched. Codex ≥ 0.1xx only speaks
  // the Responses API (`wire_api = "chat"` was removed) — Ollama ≥ 0.13 and OpenRouter serve /v1/responses.
  r.env.VIBE_PROVIDER_KEY = keyOr(apiKey);
  const args = [
    '-c', `model_provider="vibe"`,
    '-c', `model_providers.vibe.name=${JSON.stringify(p.name)}`,
    '-c', `model_providers.vibe.base_url=${JSON.stringify(openaiBase(p))}`,
    '-c', `model_providers.vibe.env_key="VIBE_PROVIDER_KEY"`,
    '-c', `model_providers.vibe.wire_api="responses"`,
    ...codexWindowArgs(contextWindow),
    ...codexEffortArgs(reasoningEffort),
  ];
  r.args = args;
  r.structuredArgs = [...args];
  return r;
};

// ---- OpenCode / Kilo (same config schema) -----------------------------------------------------

const NATIVE_OPENCODE: Partial<Record<string, string>> = { anthropic: 'anthropic', openai: 'openai', gemini: 'google' };
const KEY_REF = '{env:VIBE_PROVIDER_KEY}';

/** Inline config (OPENCODE_CONFIG_CONTENT / KILO_CONFIG_CONTENT); the key is referenced, never embedded. */
export function openCodeConfig(input: Parameters<ProviderRenderer>[0]): { config: Record<string, unknown>; model: string | null } {
  const { provider: p, model, contextWindow } = input;
  // ChatGPT subscription: OpenCode's built-in `openai` OAuth login (tokens via OPENCODE_AUTH_CONTENT).
  if (p.kind === 'openai_chatgpt') {
    const fullModel = model ? `openai/${model}` : null;
    return { config: fullModel ? { model: fullModel } : {}, model: fullModel };
  }
  const native = NATIVE_OPENCODE[p.kind];
  let providerId: string;
  let providerCfg: Record<string, unknown>;
  if (native) {
    providerId = native;
    const options: Record<string, unknown> = { apiKey: KEY_REF };
    if (p.baseUrl) options.baseURL = native === 'anthropic' ? `${anthropicRoot(p)}/v1` : p.baseUrl.replace(/\/+$/, '');
    providerCfg = { options };
  } else {
    providerId = 'vibe';
    const models = [...new Set([...(p.models ?? []), ...(p.defaultModel ? [p.defaultModel] : []), ...(model ? [model] : [])])];
    const anthropic = p.kind === 'anthropic_compat';
    providerCfg = {
      npm: anthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
      name: p.name,
      options: { baseURL: anthropic ? `${anthropicRoot(p)}/v1` : openaiBase(p), apiKey: KEY_REF },
      // With a known window OpenCode also reports the context usage (ACP usage_update) and compacts in time.
      models: Object.fromEntries(
        models.map((m) => [m, m === model && contextWindow ? { name: m, limit: { context: contextWindow, output: Math.min(32_000, Math.floor(contextWindow / 4)) } } : { name: m }]),
      ),
    };
  }
  const fullModel = model ? `${providerId}/${model}` : null;
  const config: Record<string, unknown> = { provider: { [providerId]: providerCfg } };
  if (fullModel) config.model = fullModel;
  return { config, model: fullModel };
}

const openCodeLike =
  (prefix: 'OPENCODE' | 'KILO'): ProviderRenderer =>
  (input) => {
    const r = empty();
    const { config, model } = openCodeConfig(input);
    r.env[`${prefix}_CONFIG_CONTENT`] = JSON.stringify(config);
    if (input.provider.kind === 'openai_chatgpt') {
      // Replaces auth.json for this process. No refresh token: it rotates and only Agentforge may use it,
      // so the session works until the access token expires (a restart of the session gets a fresh one).
      const t = input.chatgpt;
      r.env[`${prefix}_AUTH_CONTENT`] = JSON.stringify({
        openai: { type: 'oauth', access: t?.accessToken ?? '', refresh: '', expires: t?.expiresAt ?? 0, accountId: t?.accountId ?? '' },
      });
    } else {
      r.env.VIBE_PROVIDER_KEY = keyOr(input.apiKey);
    }
    r.model = model;
    return r;
  };

export const renderOpenCode = openCodeLike('OPENCODE');
export const renderKilo = openCodeLike('KILO');

// ---- Gemini CLI -------------------------------------------------------------------------------

export const renderGemini: ProviderRenderer = ({ provider: p, apiKey }) => {
  const r = empty();
  if (p.kind !== 'gemini') return r;
  r.env.GEMINI_API_KEY = apiKey;
  r.env.GEMINI_DEFAULT_AUTH_TYPE = 'gemini-api-key';
  if (p.baseUrl) r.env.GOOGLE_GEMINI_BASE_URL = p.baseUrl;
  return r;
};

// ---- Qwen Code --------------------------------------------------------------------------------

/** Qwen's `modelProviders` protocol per provider kind (gemini models are in Qwen's own catalog → env path). */
const QWEN_PROTOCOL: Record<string, string> = {
  openai: 'openai',
  openai_compat: 'openai',
  openrouter: 'openai',
  ollama: 'openai',
  anthropic: 'anthropic',
  anthropic_compat: 'anthropic',
};

/**
 * Writes Qwen's per-session system settings (keyless — only the env var names holding the key) from env before
 * exec, so the user's ~/.qwen/settings.json stays untouched. Same pattern as CLINE_SETTINGS_WRAP.
 */
export const QWEN_SETTINGS_WRAP = [
  'sh',
  '-c',
  'd=$(dirname "$QWEN_CODE_SYSTEM_SETTINGS_PATH") && mkdir -p "$d" && printf "%s" "$VIBE_QWEN_SETTINGS" > "$QWEN_CODE_SYSTEM_SETTINGS_PATH" && exec "$@"',
  'sh',
];

/**
 * Qwen guesses the context window of unknown models from the model name (e.g. /^qwen4/ → 1M) and only
 * auto-compresses at 85% of that — a local server overflows long before. When the provider reports the window,
 * it rides in a per-session system settings file (`modelProviders` entry with `generationConfig.contextWindowSize`);
 * `--model` then pins the selection above any stored setting. The model/base-URL env vars would win over the
 * settings entry, so they stay unset on this path. Without a known window the old env behaviour applies.
 */
export const renderQwen: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  let authType: string;
  let keyEnv: string;
  let baseUrl = '';
  if (isOpenAiLike(p.kind)) {
    authType = 'openai';
    keyEnv = 'OPENAI_API_KEY';
    baseUrl = openaiBase(p);
    r.env.OPENAI_API_KEY = keyOr(apiKey, 'ollama');
  } else if (isAnthropicLike(p.kind)) {
    authType = 'anthropic';
    keyEnv = 'ANTHROPIC_API_KEY';
    baseUrl = anthropicRoot(p);
    r.env.ANTHROPIC_API_KEY = apiKey;
  } else if (p.kind === 'gemini') {
    authType = 'gemini';
    r.env.GEMINI_API_KEY = apiKey;
    if (model) r.env.GEMINI_MODEL = model;
  } else {
    return r;
  }
  const protocol = model && contextWindow ? QWEN_PROTOCOL[p.kind] : undefined;
  if (protocol && model && contextWindow) {
    const ids = [...new Set([...(p.models ?? []), ...(p.defaultModel ? [p.defaultModel] : []), model])];
    r.env.VIBE_QWEN_SETTINGS = JSON.stringify({
      model: { name: model, baseUrl },
      modelProviders: {
        [protocol]: ids.map((m) => ({
          id: m,
          name: m,
          baseUrl,
          envKey: keyEnv,
          ...(m === model && contextWindow ? { generationConfig: { contextWindowSize: contextWindow }, advancedConfig: { contextWindowSize: contextWindow } } : {}),
        })),
      },
      security: { auth: { selectedType: authType } },
    });
    // One directory per provider + model; /tmp is per workspace container and holds no secret.
    const dir = `${p.id}-${model}`.replace(/[^A-Za-z0-9_.-]/g, '_');
    r.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = `/tmp/agentforge-qwen/${dir}/settings.json`;
    r.wrap = [...QWEN_SETTINGS_WRAP];
    r.structuredArgs = ['--auth-type', authType, '--model', model];
  } else {
    if (authType === 'openai') {
      r.env.OPENAI_BASE_URL = baseUrl;
      if (model) r.env.OPENAI_MODEL = model;
    } else if (authType === 'anthropic') {
      r.env.ANTHROPIC_BASE_URL = baseUrl;
      if (model) r.env.ANTHROPIC_MODEL = model;
    }
    r.structuredArgs = ['--auth-type', authType];
  }
  // The env default only applies without a stored choice; the flag wins over ~/.qwen/settings.json.
  r.env.QWEN_DEFAULT_AUTH_TYPE = authType;
  r.args = ['--auth-type', authType];
  // The settings entry (or the env) picks the model; Qwen's ACP model ids look like `<model>(openai)`.
  r.structuredModel = null;
  return r;
};

// ---- GitHub Copilot CLI (BYOK) ----------------------------------------------------------------

export const renderCopilot: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  if (isOpenAiLike(p.kind)) {
    r.env.COPILOT_PROVIDER_TYPE = 'openai';
    r.env.COPILOT_PROVIDER_BASE_URL = openaiBase(p);
    // GPT-5 class models on api.openai.com need the Responses API.
    if (p.kind === 'openai') r.env.COPILOT_PROVIDER_WIRE_API = 'responses';
  } else if (isAnthropicLike(p.kind)) {
    r.env.COPILOT_PROVIDER_TYPE = 'anthropic';
    r.env.COPILOT_PROVIDER_BASE_URL = anthropicRoot(p);
  } else {
    return r;
  }
  if (apiKey) r.env.COPILOT_PROVIDER_API_KEY = apiKey;
  if (model) r.env.COPILOT_MODEL = model;
  if (contextWindow) r.env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS = String(contextWindow);
  // BYOK: COPILOT_MODEL selects the model; the ACP side lists no models to switch to.
  r.structuredModel = null;
  return r;
};

// ---- Cline ------------------------------------------------------------------------------------

const CLINE_PROVIDER: Record<string, string> = {
  anthropic: 'anthropic',
  anthropic_compat: 'anthropic',
  openai: 'openai-native',
  openai_compat: 'openai-compatible',
  openrouter: 'openrouter',
  ollama: 'ollama',
  gemini: 'gemini',
};

/** Base URL Cline needs in its provider settings (null = the provider's default). */
function clineBaseUrl(p: Parameters<ProviderRenderer>[0]['provider']): string | null {
  switch (p.kind) {
    case 'anthropic_compat':
      return anthropicRoot(p);
    case 'openai_compat':
      return openaiBase(p);
    case 'ollama':
      return ollamaRoot(p);
    case 'anthropic':
      return p.baseUrl ? anthropicRoot(p) : null;
    case 'openai':
      return p.baseUrl ? openaiBase(p) : null;
    default:
      return null;
  }
}

/**
 * Keyless provider settings file Cline reads from CLINE_PROVIDER_SETTINGS_PATH, plus the model registry next to
 * it (`models.json`, context window of OpenAI-compatible models) when VIBE_CLINE_MODELS is set (written by `wrap`).
 */
export const CLINE_SETTINGS_WRAP = [
  'sh',
  '-c',
  'd=$(dirname "$CLINE_PROVIDER_SETTINGS_PATH") && mkdir -p "$d" && printf "%s" "$VIBE_CLINE_SETTINGS" > "$CLINE_PROVIDER_SETTINGS_PATH" && { [ -z "$VIBE_CLINE_MODELS" ] || printf "%s" "$VIBE_CLINE_MODELS" > "$d/models.json"; } && exec "$@"',
  'sh',
];

/**
 * Cline's ACP mode ignores CLI flags and only starts a session without an account login when CLINE_API_KEY
 * is set — which it then also uses as the provider's key. Provider and model come from CLINE_PROVIDER /
 * CLINE_MODEL, the base URL from a provider settings file without the key (/tmp, rewritten on every launch,
 * so the user's ~/.cline stays untouched). The chat picks the model via the ACP `model` option.
 */
export const renderCline: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  const id = CLINE_PROVIDER[p.kind];
  if (!id) return r;
  r.env.CLINE_PROVIDER = id;
  if (model) r.env.CLINE_MODEL = model;
  r.env.CLINE_API_KEY = keyOr(apiKey, p.kind === 'ollama' ? 'ollama' : 'none');
  const baseUrl = clineBaseUrl(p);
  r.env.VIBE_CLINE_SETTINGS = JSON.stringify({
    version: 1,
    lastUsedProvider: id,
    modes: {},
    providers: {
      [id]: {
        settings: { provider: id, ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}) },
        updatedAt: '2026-01-01T00:00:00.000Z',
        tokenSource: 'manual',
      },
    },
  });
  // One directory per provider + model: the models.json next to the settings carries the model's window.
  const dir = `${p.id}-${model ?? ''}`.replace(/[^A-Za-z0-9_.-]/g, '_');
  r.env.CLINE_PROVIDER_SETTINGS_PATH = `/tmp/agentforge-cline/${dir}/providers.json`;
  if (id === 'openai-compatible' && model && baseUrl && contextWindow) {
    r.env.VIBE_CLINE_MODELS = JSON.stringify({
      version: 1,
      providers: {
        [id]: {
          provider: { name: 'OpenAI Compatible', baseUrl, defaultModelId: model },
          models: { [model]: { id: model, name: model, contextWindow, maxInputTokens: contextWindow, capabilities: ['streaming', 'tools', 'images'] } },
        },
      },
    });
  }
  r.wrap = [...CLINE_SETTINGS_WRAP];
  switch (p.kind) {
    case 'anthropic':
      r.env.ANTHROPIC_API_KEY = apiKey;
      break;
    case 'anthropic_compat':
      r.env.ANTHROPIC_API_KEY = apiKey;
      r.env.ANTHROPIC_BASE_URL = anthropicRoot(p);
      break;
    case 'openai':
      r.env.OPENAI_API_KEY = apiKey;
      if (p.baseUrl) r.env.OPENAI_BASE_URL = openaiBase(p);
      break;
    case 'openai_compat':
      r.env.OPENAI_API_KEY = keyOr(apiKey);
      r.env.OPENAI_BASE_URL = openaiBase(p);
      break;
    case 'openrouter':
      r.env.OPENROUTER_API_KEY = apiKey;
      break;
    case 'ollama':
      r.env.OLLAMA_HOST = ollamaRoot(p);
      if (apiKey) r.env.OLLAMA_API_KEY = apiKey;
      break;
    case 'gemini':
      r.env.GEMINI_API_KEY = apiKey;
      break;
  }
  // The TUI prefers the last used provider over the env; the flag makes the profile win.
  r.args = ['--provider', id];
  return r;
};

// ---- Aider (litellm) --------------------------------------------------------------------------

/** Writes aider's model metadata file (context window of models litellm does not know) before exec. */
export const AIDER_METADATA_WRAP = [
  'sh',
  '-c',
  'd=$(dirname "$AIDER_MODEL_METADATA_FILE") && mkdir -p "$d" && printf "%s" "$VIBE_AIDER_MODEL_METADATA" > "$AIDER_MODEL_METADATA_FILE" && exec "$@"',
  'sh',
];

export const renderAider: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  switch (p.kind) {
    case 'anthropic':
      r.env.ANTHROPIC_API_KEY = apiKey;
      break;
    case 'anthropic_compat':
      r.env.ANTHROPIC_API_KEY = apiKey;
      r.env.ANTHROPIC_API_BASE = anthropicRoot(p);
      r.model = prefixed('anthropic', model);
      break;
    case 'openai':
      r.env.OPENAI_API_KEY = apiKey;
      if (p.baseUrl) r.env.OPENAI_API_BASE = openaiBase(p);
      break;
    case 'openai_compat':
      r.env.OPENAI_API_KEY = keyOr(apiKey);
      r.env.OPENAI_API_BASE = openaiBase(p);
      r.model = prefixed('openai', model);
      break;
    case 'openrouter':
      r.env.OPENROUTER_API_KEY = apiKey;
      r.model = prefixed('openrouter', model);
      break;
    case 'ollama':
      r.env.OLLAMA_API_BASE = ollamaRoot(p);
      r.model = prefixed('ollama_chat', model);
      break;
    case 'gemini':
      r.env.GEMINI_API_KEY = apiKey;
      r.model = prefixed('gemini', model);
      break;
  }
  // Litellm only knows catalog windows; for unknown/local models aider guesses, so repo map and history
  // pruning overflow the real window. The metadata file (keyed by the exact model string aider passes)
  // tells it the provider-reported window — same convention as aider's own OpenRouter lookup.
  if (model && contextWindow) {
    const name = r.model ?? model;
    r.env.VIBE_AIDER_MODEL_METADATA = JSON.stringify({
      [name]: { max_input_tokens: contextWindow, max_tokens: contextWindow, max_output_tokens: contextWindow },
    });
    const dir = `${p.id}-${model}`.replace(/[^A-Za-z0-9_.-]/g, '_');
    r.env.AIDER_MODEL_METADATA_FILE = `/tmp/agentforge-aider/${dir}/model-info.json`;
    r.wrap = [...AIDER_METADATA_WRAP];
  }
  return r;
};

// ---- Goose ------------------------------------------------------------------------------------

export const renderGoose: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  switch (p.kind) {
    case 'anthropic':
    case 'anthropic_compat':
      r.env.GOOSE_PROVIDER = 'anthropic';
      r.env.ANTHROPIC_API_KEY = apiKey;
      if (p.baseUrl) r.env.ANTHROPIC_HOST = anthropicRoot(p);
      break;
    case 'openai':
    case 'openai_compat': {
      r.env.GOOSE_PROVIDER = 'openai';
      r.env.OPENAI_API_KEY = keyOr(apiKey);
      if (p.baseUrl) {
        const u = new URL(openaiBase(p));
        r.env.OPENAI_HOST = u.origin;
        r.env.OPENAI_BASE_PATH = `${u.pathname.replace(/^\/+|\/+$/g, '')}/chat/completions`.replace(/^\//, '');
      }
      break;
    }
    case 'openrouter':
      r.env.GOOSE_PROVIDER = 'openrouter';
      r.env.OPENROUTER_API_KEY = apiKey;
      if (p.baseUrl) r.env.OPENROUTER_HOST = new URL(p.baseUrl).origin;
      break;
    case 'ollama':
      r.env.GOOSE_PROVIDER = 'ollama';
      r.env.OLLAMA_HOST = ollamaRoot(p);
      break;
    case 'gemini':
      r.env.GOOSE_PROVIDER = 'google';
      r.env.GOOGLE_API_KEY = apiKey;
      break;
  }
  // Goose has no model flag; GOOSE_MODEL is required together with GOOSE_PROVIDER.
  if (model && r.env.GOOSE_PROVIDER) r.env.GOOSE_MODEL = model;
  if (contextWindow && r.env.GOOSE_PROVIDER) r.env.GOOSE_CONTEXT_LIMIT = String(contextWindow);
  return r;
};

// ---- Kimi Code --------------------------------------------------------------------------------

/** Moonshot's own API speaks the `kimi` provider type (thinking/tool extensions); anything else is plain OpenAI. */
const isMoonshot = (url: string) => /(^|\.)(moonshot\.(ai|cn)|kimi\.com)$/i.test(new URL(url).hostname);

/**
 * Kimi Code builds an in-memory provider + model from the KIMI_MODEL_* env (the user's ~/.kimi-code/config.toml
 * stays untouched). KIMI_MODEL_NAME is the switch; the model alias it creates is selected by default, so no
 * `--model` flag (that expects a config alias and would override the env).
 */
export const renderKimi: ProviderRenderer = ({ provider: p, apiKey, model, contextWindow }) => {
  const r = empty();
  if (!model) return r;
  let type: string;
  let baseUrl: string;
  if (isOpenAiLike(p.kind)) {
    baseUrl = openaiBase(p);
    type = isMoonshot(baseUrl) ? 'kimi' : 'openai';
  } else if (isAnthropicLike(p.kind)) {
    baseUrl = anthropicRoot(p);
    type = 'anthropic';
  } else {
    return r;
  }
  r.env.KIMI_MODEL_NAME = model;
  r.env.KIMI_MODEL_API_KEY = keyOr(apiKey, p.kind === 'ollama' ? 'ollama' : 'none');
  r.env.KIMI_MODEL_BASE_URL = baseUrl;
  r.env.KIMI_MODEL_PROVIDER_TYPE = type;
  if (contextWindow) r.env.KIMI_MODEL_MAX_CONTEXT_SIZE = String(contextWindow);
  r.model = null;
  r.structuredModel = null;
  return r;
};

// ---- Fallback for agents without a dedicated renderer ----------------------------------------

export const renderGeneric: ProviderRenderer = ({ provider: p, apiKey }) => {
  const r: ProviderRender = empty();
  switch (p.kind) {
    case 'anthropic':
    case 'anthropic_compat':
      r.env.ANTHROPIC_API_KEY = apiKey;
      if (p.baseUrl) r.env.ANTHROPIC_BASE_URL = anthropicRoot(p);
      break;
    case 'openai':
    case 'openai_compat':
      r.env.OPENAI_API_KEY = keyOr(apiKey);
      if (p.baseUrl) r.env.OPENAI_BASE_URL = openaiBase(p);
      break;
    case 'openrouter':
      r.env.OPENROUTER_API_KEY = apiKey;
      break;
    case 'ollama':
      r.env.OLLAMA_HOST = ollamaRoot(p);
      break;
    case 'gemini':
      r.env.GEMINI_API_KEY = apiKey;
      break;
  }
  return r;
};

export const RENDERERS: Record<string, ProviderRenderer> = {
  claude: renderClaude,
  codex: renderCodex,
  opencode: renderOpenCode,
  kilo: renderKilo,
  gemini: renderGemini,
  qwen: renderQwen,
  copilot: renderCopilot,
  cline: renderCline,
  aider: renderAider,
  goose: renderGoose,
  kimi: renderKimi,
};

export function renderProvider(agentId: string, input: Parameters<ProviderRenderer>[0]): ProviderRender {
  return (RENDERERS[agentId] ?? renderGeneric)(input);
}

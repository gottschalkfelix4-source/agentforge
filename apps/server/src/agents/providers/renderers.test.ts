import { describe, expect, it } from 'vitest';
import { AGENT_MANIFESTS, type AgentProfile, type ProviderKind } from '@vibe/shared';
import type { ProviderRecord } from '../../routes/providers.js';
import { buildAgentLaunch, buildStructuredLaunch } from '../launch.js';
import { AIDER_METADATA_WRAP, CLINE_SETTINGS_WRAP, QWEN_SETTINGS_WRAP, renderProvider } from './renderers.js';

const KEY = 'sk-super-secret-123';

const provider = (kind: ProviderKind, p: Partial<ProviderRecord> = {}): ProviderRecord => ({
  id: 'prov',
  kind,
  name: 'Prov',
  baseUrl: null,
  hasKey: true,
  secretId: 's',
  models: [],
  defaultModel: null,
  createdAt: '',
  ...p,
});

const profile = (agentKind: string, p: Partial<AgentProfile> = {}): AgentProfile => ({
  id: 'pf',
  agentKind,
  name: 'Test',
  authMode: 'provider',
  providerId: 'prov',
  model: 'm1',
  extraArgs: [],
  env: {},
  createdAt: '',
  ...p,
});

const render = (agent: string, kind: ProviderKind, p: Partial<ProviderRecord> = {}, model: string | null = 'm1') =>
  renderProvider(agent, { provider: provider(kind, p), apiKey: KEY, model });

describe('provider renderers: no secrets in args', () => {
  for (const m of AGENT_MANIFESTS) {
    for (const kind of m.providerKinds) {
      it(`${m.id} × ${kind}`, () => {
        const chatgpt = kind === 'openai_chatgpt' ? { accessToken: KEY, accountId: 'acc-1', expiresAt: 1 } : null;
        const ctx = { profile: profile(m.id), provider: provider(kind, { baseUrl: kind.endsWith('compat') ? 'https://x.example/v1' : null }), apiKey: chatgpt ? null : KEY, chatgpt };
        // Codex fetches the ChatGPT token itself (auth.command), so it is in neither args nor env.
        const keyInEnv = kind !== 'ollama' && !(kind === 'openai_chatgpt' && m.id === 'codex');
        const tui = buildAgentLaunch(m.id, 'run', ctx);
        expect(JSON.stringify(tui.args)).not.toContain(KEY);
        if (keyInEnv) expect(JSON.stringify(tui.env)).toContain(KEY);
        if (m.structured) {
          const s = buildStructuredLaunch(m.id, ctx);
          expect(JSON.stringify(s.args)).not.toContain(KEY);
          if (keyInEnv) expect(JSON.stringify(s.env)).toContain(KEY);
        }
      });
    }
  }

  it('rejects provider kinds an agent does not support', () => {
    expect(() => buildAgentLaunch('gemini', 'run', { profile: profile('gemini'), provider: provider('openai'), apiKey: KEY })).toThrow(/unterstützt/);
  });
});

describe('claude', () => {
  it('openrouter → Anthropic-compatible endpoint with auth token', () => {
    const r = render('claude', 'openrouter');
    expect(r.env).toEqual({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_API_KEY: '' });
  });
  it('ollama → ANTHROPIC_BASE_URL at the Ollama root and all default models mapped', () => {
    const r = render('claude', 'ollama', { baseUrl: 'http://host.docker.internal:11434/v1' }, 'qwen3-coder');
    expect(r.env.ANTHROPIC_BASE_URL).toBe('http://host.docker.internal:11434');
    expect(r.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('qwen3-coder');
  });
});

describe('codex', () => {
  it('ollama → custom provider on /v1 with the responses wire API', () => {
    const r = render('codex', 'ollama');
    expect(r.args).toContain('model_providers.vibe.base_url="http://host.docker.internal:11434/v1"');
    expect(r.args).toContain('model_providers.vibe.wire_api="responses"');
    expect(r.structuredArgs).toEqual(r.args);
    expect(r.env.VIBE_PROVIDER_KEY).toBe(KEY);
  });
  it('plain OpenAI only sets OPENAI_API_KEY', () => {
    expect(render('codex', 'openai')).toMatchObject({ env: { OPENAI_API_KEY: KEY }, args: [] });
  });
  it('reasoning effort rides as a -c model_reasoning_effort override in every branch', () => {
    // plain OpenAI (no baseUrl)
    const plain = renderProvider('codex', { provider: provider('openai'), apiKey: KEY, model: 'gpt-5.2', reasoningEffort: 'high' });
    expect(plain.args).toEqual(['-c', 'model_reasoning_effort="high"']);
    expect(plain.structuredArgs).toEqual(plain.args);
    // custom provider: alongside the other overrides
    const custom = renderProvider('codex', { provider: provider('openai_compat', { baseUrl: 'http://x/v1' }), apiKey: KEY, model: 'm1', reasoningEffort: 'minimal' });
    expect(custom.structuredArgs).toContain('model_reasoning_effort="minimal"');
    expect(custom.structuredArgs).toEqual(custom.args);
    // ChatGPT subscription
    const cg = renderProvider('codex', {
      provider: provider('openai_chatgpt', { id: 'prov-cg' }),
      apiKey: '',
      model: 'gpt-5.5',
      chatgpt: { accessToken: KEY, accountId: 'acc-1', expiresAt: 1 },
      reasoningEffort: 'low',
    });
    expect(cg.args).toContain('model_reasoning_effort="low"');
    // no effort → no override
    expect(render('codex', 'openai_compat', { baseUrl: 'http://x/v1' }).structuredArgs.join(' ')).not.toContain('model_reasoning_effort');
  });
  it('ChatGPT subscription → chatgpt backend, token via auth.command, account id header from env', () => {
    const r = renderProvider('codex', {
      provider: provider('openai_chatgpt', { id: 'prov-cg', secretId: 's' }),
      apiKey: '',
      model: 'gpt-5.5',
      chatgpt: { accessToken: KEY, accountId: 'acc-1', expiresAt: 1 },
    });
    expect(r.args).toContain('model_providers.vibe.base_url="https://chatgpt.com/backend-api/codex"');
    expect(r.args).toContain('model_providers.vibe.auth.command="/opt/wsd/agentforge-chatgpt-token"');
    expect(r.args).toContain('model_providers.vibe.auth.args=["prov-cg"]');
    expect(r.args).toContain('model_providers.vibe.env_http_headers={"ChatGPT-Account-ID"="VIBE_CHATGPT_ACCOUNT_ID"}');
    expect(r.structuredArgs).toEqual(r.args);
    expect(r.env).toEqual({ VIBE_CHATGPT_ACCOUNT_ID: 'acc-1' });
  });
});

describe('opencode / kilo with a ChatGPT subscription', () => {
  it('uses the built-in openai OAuth login without a refresh token', () => {
    for (const [agent, prefix] of [['opencode', 'OPENCODE'], ['kilo', 'KILO']] as const) {
      const r = renderProvider(agent, {
        provider: provider('openai_chatgpt'),
        apiKey: '',
        model: 'gpt-5.5',
        chatgpt: { accessToken: KEY, accountId: 'acc-1', expiresAt: 1234 },
      });
      expect(JSON.parse(r.env[`${prefix}_CONFIG_CONTENT`]!)).toEqual({ model: 'openai/gpt-5.5' });
      expect(JSON.parse(r.env[`${prefix}_AUTH_CONTENT`]!)).toEqual({ openai: { type: 'oauth', access: KEY, refresh: '', expires: 1234, accountId: 'acc-1' } });
      expect(r.env.VIBE_PROVIDER_KEY).toBeUndefined();
      expect(r.model).toBe('openai/gpt-5.5');
    }
  });
});

describe('opencode / kilo', () => {
  it('openai_compat → inline config with openai-compatible provider and key reference', () => {
    const r = render('opencode', 'openai_compat', { baseUrl: 'http://litellm:4000/v1/', models: ['a', 'b'] }, 'b');
    const cfg = JSON.parse(r.env.OPENCODE_CONFIG_CONTENT!);
    expect(cfg.model).toBe('vibe/b');
    expect(cfg.provider.vibe).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'http://litellm:4000/v1', apiKey: '{env:VIBE_PROVIDER_KEY}' },
      models: { a: { name: 'a' }, b: { name: 'b' } },
    });
    expect(r.env.OPENCODE_CONFIG_CONTENT).not.toContain(KEY);
    expect(r.env.VIBE_PROVIDER_KEY).toBe(KEY);
    expect(r.model).toBe('vibe/b');
  });
  it('anthropic → native provider; kilo uses KILO_CONFIG_CONTENT', () => {
    const r = render('kilo', 'anthropic', {}, 'claude-sonnet-4-5');
    const cfg = JSON.parse(r.env.KILO_CONFIG_CONTENT!);
    expect(cfg.provider.anthropic.options.apiKey).toBe('{env:VIBE_PROVIDER_KEY}');
    expect(r.model).toBe('anthropic/claude-sonnet-4-5');
    expect(r.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });
  it('ollama → /v1 base, anthropic_compat → @ai-sdk/anthropic with /v1', () => {
    expect(JSON.parse(render('opencode', 'ollama').env.OPENCODE_CONFIG_CONTENT!).provider.vibe.options.baseURL).toBe('http://host.docker.internal:11434/v1');
    const a = JSON.parse(render('opencode', 'anthropic_compat', { baseUrl: 'https://proxy.example' }).env.OPENCODE_CONFIG_CONTENT!);
    expect(a.provider.vibe).toMatchObject({ npm: '@ai-sdk/anthropic', options: { baseURL: 'https://proxy.example/v1' } });
  });
  it('TUI passes the prefixed model via --model', () => {
    const l = buildAgentLaunch('opencode', 'run', { profile: profile('opencode'), provider: provider('openrouter'), apiKey: KEY });
    expect(l.args).toEqual(['--model', 'vibe/m1']);
    const s = buildStructuredLaunch('opencode', { profile: profile('opencode'), provider: provider('openrouter'), apiKey: KEY });
    expect(s).toMatchObject({ args: ['acp'], model: 'vibe/m1' });
  });
});

describe('gemini / qwen / copilot / cline / aider / goose', () => {
  it('gemini → GEMINI_API_KEY + default auth type', () => {
    expect(render('gemini', 'gemini').env).toEqual({ GEMINI_API_KEY: KEY, GEMINI_DEFAULT_AUTH_TYPE: 'gemini-api-key' });
  });
  it('qwen → OpenAI env + --auth-type for TUI and ACP (no reported window)', () => {
    const r = render('qwen', 'ollama', {}, 'qwen3-coder');
    expect(r.env).toMatchObject({ OPENAI_BASE_URL: 'http://host.docker.internal:11434/v1', OPENAI_MODEL: 'qwen3-coder', QWEN_DEFAULT_AUTH_TYPE: 'openai' });
    expect(r.env.VIBE_QWEN_SETTINGS).toBeUndefined();
    const s = buildStructuredLaunch('qwen', { profile: profile('qwen'), provider: provider('anthropic'), apiKey: KEY });
    expect(s.args).toEqual(['--acp', '--auth-type', 'anthropic']);
    expect(s.model).toBeNull(); // env selects it; ACP ids differ
    expect(s.env).toMatchObject({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_MODEL: 'm1' });
  });
  it('qwen + known window → keyless modelProviders settings file, model env unset, --model pins it', () => {
    const ctx = {
      profile: profile('qwen'),
      provider: provider('openai_compat', { id: 'prov-q', baseUrl: 'http://x/v1', models: ['a', 'b'] }),
      apiKey: KEY,
      modelOverride: 'a',
      contextWindow: 60_000,
    };
    const s = buildStructuredLaunch('qwen', ctx);
    expect(s.command).toBe('sh');
    expect(s.args).toEqual([...QWEN_SETTINGS_WRAP.slice(1), 'qwen', '--acp', '--auth-type', 'openai', '--model', 'a']);
    expect(s.model).toBeNull();
    expect(s.contextWindow).toBe(60_000);
    expect(s.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBe('/tmp/agentforge-qwen/prov-q-a/settings.json');
    // The env model/base URL would win over the settings entry — they must stay unset on this path.
    expect(s.env.OPENAI_MODEL).toBeUndefined();
    expect(s.env.OPENAI_BASE_URL).toBeUndefined();
    expect(s.env.OPENAI_API_KEY).toBe(KEY);
    expect(s.env.VIBE_QWEN_SETTINGS).not.toContain(KEY);
    const settings = JSON.parse(s.env.VIBE_QWEN_SETTINGS!);
    expect(settings.model).toEqual({ name: 'a', baseUrl: 'http://x/v1' });
    expect(settings.modelProviders.openai).toHaveLength(2);
    expect(settings.modelProviders.openai[0]).toMatchObject({ id: 'a', baseUrl: 'http://x/v1', envKey: 'OPENAI_API_KEY', generationConfig: { contextWindowSize: 60_000 } });
    expect(settings.modelProviders.openai[1].generationConfig).toBeUndefined();
    expect(settings.security.auth.selectedType).toBe('openai');
    const tui = buildAgentLaunch('qwen', 'run', ctx);
    expect(tui).toMatchObject({ command: 'sh', args: [...QWEN_SETTINGS_WRAP.slice(1), 'qwen', '--auth-type', 'openai', '--model', 'a'] });
  });
  it('qwen anthropic_compat + known window → anthropic protocol entry, no anthropic env', () => {
    const r = renderProvider('qwen', { provider: provider('anthropic_compat', { baseUrl: 'https://y/v1' }), apiKey: KEY, model: 'm1', contextWindow: 32_000 });
    expect(r.wrap).toEqual(QWEN_SETTINGS_WRAP);
    expect(r.env.ANTHROPIC_MODEL).toBeUndefined();
    expect(r.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(r.env.ANTHROPIC_API_KEY).toBe(KEY);
    const settings = JSON.parse(r.env.VIBE_QWEN_SETTINGS!);
    expect(settings.modelProviders.anthropic[0]).toMatchObject({ id: 'm1', baseUrl: 'https://y', envKey: 'ANTHROPIC_API_KEY', advancedConfig: { contextWindowSize: 32_000 } });
    expect(r.structuredArgs).toEqual(['--auth-type', 'anthropic', '--model', 'm1']);
  });
  it('qwen gemini stays on the env path even with a known window', () => {
    const r = renderProvider('qwen', { provider: provider('gemini'), apiKey: KEY, model: 'gemini-2.5-pro', contextWindow: 1_000_000 });
    expect(r.env.VIBE_QWEN_SETTINGS).toBeUndefined();
    expect(r.wrap).toBeUndefined();
    expect(r.env).toMatchObject({ GEMINI_API_KEY: KEY, GEMINI_MODEL: 'gemini-2.5-pro' });
  });
  it('copilot → BYOK env', () => {
    expect(render('copilot', 'openai').env).toEqual({
      COPILOT_PROVIDER_TYPE: 'openai',
      COPILOT_PROVIDER_BASE_URL: 'https://api.openai.com/v1',
      COPILOT_PROVIDER_WIRE_API: 'responses',
      COPILOT_PROVIDER_API_KEY: KEY,
      COPILOT_MODEL: 'm1',
    });
    const o = renderProvider('copilot', { provider: provider('ollama'), apiKey: '', model: 'llama' });
    expect(o.env.COPILOT_PROVIDER_API_KEY).toBeUndefined();
    expect(o.env.COPILOT_PROVIDER_BASE_URL).toBe('http://host.docker.internal:11434/v1');
  });
  it('cline → CLINE_PROVIDER/CLINE_MODEL, --provider only for the TUI', () => {
    const r = render('cline', 'openai_compat', { baseUrl: 'http://x/v1' });
    expect(r.env).toMatchObject({ CLINE_PROVIDER: 'openai-compatible', CLINE_MODEL: 'm1', OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'http://x/v1' });
    expect(r.args).toEqual(['--provider', 'openai-compatible']);
    expect(r.structuredArgs).toEqual([]);
  });
  it('cline → key via CLINE_API_KEY, base URL via a keyless settings file written by the wrapper', () => {
    const ctx = { profile: profile('cline'), provider: provider('openai_compat', { id: 'prov-1', baseUrl: 'https://yolo.example/v1' }), apiKey: KEY };
    const s = buildStructuredLaunch('cline', ctx);
    expect(s.command).toBe('sh');
    expect(s.args).toEqual([...CLINE_SETTINGS_WRAP.slice(1), 'cline', '--acp']);
    expect(s.env).toMatchObject({ CLINE_API_KEY: KEY, CLINE_PROVIDER: 'openai-compatible', CLINE_PROVIDER_SETTINGS_PATH: '/tmp/agentforge-cline/prov-1-m1/providers.json' });
    expect(s.env.VIBE_CLINE_MODELS).toBeUndefined();
    const settings = JSON.parse(s.env.VIBE_CLINE_SETTINGS!);
    expect(settings.providers['openai-compatible'].settings).toEqual({ provider: 'openai-compatible', model: 'm1', baseUrl: 'https://yolo.example/v1' });
    expect(s.env.VIBE_CLINE_SETTINGS).not.toContain(KEY);
    expect(s.model).toBe('m1');
    const tui = buildAgentLaunch('cline', 'run', ctx);
    expect(tui).toMatchObject({ command: 'sh', args: [...CLINE_SETTINGS_WRAP.slice(1), 'cline', '--provider', 'openai-compatible', '--model', 'm1'] });
    // Ollama needs no key, but CLINE_API_KEY must not be empty.
    expect(renderProvider('cline', { provider: provider('ollama'), apiKey: '', model: null }).env.CLINE_API_KEY).toBe('ollama');
  });
  it('aider → litellm prefixes', () => {
    expect(render('aider', 'openrouter', {}, 'anthropic/claude-sonnet-4').model).toBe('openrouter/anthropic/claude-sonnet-4');
    expect(render('aider', 'ollama', {}, 'qwen3').model).toBe('ollama_chat/qwen3');
    expect(render('aider', 'openai_compat', { baseUrl: 'http://x/v1' }, 'openai/foo').model).toBe('openai/foo');
    const l = buildAgentLaunch('aider', 'run', { profile: profile('aider', { model: 'gemini-2.5-pro' }), provider: provider('gemini'), apiKey: KEY });
    expect(l).toMatchObject({ command: 'aider', args: ['--model', 'gemini/gemini-2.5-pro'], env: { GEMINI_API_KEY: KEY } });
  });
  it('aider + known window → keyless model metadata file via wrapper; without window → no wrap', () => {
    const r = renderProvider('aider', { provider: provider('openai_compat', { id: 'prov-a', baseUrl: 'http://x/v1' }), apiKey: KEY, model: 'm1', contextWindow: 60_000 });
    expect(r.wrap).toEqual(AIDER_METADATA_WRAP);
    expect(r.env.AIDER_MODEL_METADATA_FILE).toBe('/tmp/agentforge-aider/prov-a-m1/model-info.json');
    expect(JSON.parse(r.env.VIBE_AIDER_MODEL_METADATA!)).toEqual({
      'openai/m1': { max_input_tokens: 60_000, max_tokens: 60_000, max_output_tokens: 60_000 },
    });
    expect(r.env.VIBE_AIDER_MODEL_METADATA).not.toContain(KEY);
    const tui = buildAgentLaunch('aider', 'run', { profile: profile('aider'), provider: provider('openai_compat', { id: 'prov-a', baseUrl: 'http://x/v1' }), apiKey: KEY, contextWindow: 60_000 });
    expect(tui.command).toBe('sh');
    expect(tui.args).toEqual([...AIDER_METADATA_WRAP.slice(1), 'aider', '--model', 'openai/m1']);
    const none = renderProvider('aider', { provider: provider('openai_compat', { baseUrl: 'http://x/v1' }), apiKey: KEY, model: 'm1' });
    expect(none.wrap).toBeUndefined();
    expect(none.env.AIDER_MODEL_METADATA_FILE).toBeUndefined();
  });
  it('goose → GOOSE_PROVIDER/GOOSE_MODEL, OpenAI host split', () => {
    const r = render('goose', 'openai_compat', { baseUrl: 'http://litellm:4000/v1' });
    expect(r.env).toMatchObject({ GOOSE_PROVIDER: 'openai', GOOSE_MODEL: 'm1', OPENAI_HOST: 'http://litellm:4000', OPENAI_BASE_PATH: 'v1/chat/completions' });
    const l = buildAgentLaunch('goose', 'run', { profile: profile('goose'), provider: provider('ollama'), apiKey: '' });
    expect(l.args).toEqual(['session']);
    expect(l.env).toMatchObject({ GOOSE_PROVIDER: 'ollama', OLLAMA_HOST: 'http://host.docker.internal:11434', GOOSE_DISABLE_KEYRING: '1' });
  });
});

describe('context window from the provider', () => {
  const W = 132_096;
  const withWindow = (agent: string, kind: ProviderKind, p: Partial<ProviderRecord> = {}, model: string | null = 'm1') =>
    renderProvider(agent, { provider: provider(kind, p), apiKey: KEY, model, contextWindow: W });

  it('claude → CLAUDE_CODE_MAX_CONTEXT_TOKENS; Anthropic-compatible endpoints start on the provider model', () => {
    const r = withWindow('claude', 'anthropic_compat', { baseUrl: 'http://lmstudio:1234' });
    expect(r.env).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(W), ANTHROPIC_MODEL: 'm1', ANTHROPIC_BASE_URL: 'http://lmstudio:1234' });
    expect(render('claude', 'anthropic_compat', { baseUrl: 'http://x' }).env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
  });
  it('codex → model_context_window + auto-compaction at 90 %', () => {
    const r = withWindow('codex', 'openai_compat', { baseUrl: 'http://lmstudio:1234/v1' });
    expect(r.structuredArgs.join(' ')).toContain(`model_context_window=${W} -c model_auto_compact_token_limit=${Math.floor(W * 0.9)}`);
    expect(r.args).toEqual(r.structuredArgs);
    expect(render('codex', 'openai_compat', { baseUrl: 'http://x/v1' }).structuredArgs.join(' ')).not.toContain('model_context_window');
  });
  it('opencode / kilo → limit on the selected model only', () => {
    const r = renderProvider('opencode', { provider: provider('openai_compat', { baseUrl: 'http://x/v1', models: ['m1', 'm2'] }), apiKey: KEY, model: 'm1', contextWindow: W });
    const cfg = JSON.parse(r.env.OPENCODE_CONFIG_CONTENT!);
    expect(cfg.provider.vibe.models).toEqual({ m1: { name: 'm1', limit: { context: W, output: 32_000 } }, m2: { name: 'm2' } });
    const small = renderProvider('kilo', { provider: provider('ollama'), apiKey: '', model: 'q', contextWindow: 8192 });
    expect(JSON.parse(small.env.KILO_CONFIG_CONTENT!).provider.vibe.models.q.limit).toEqual({ context: 8192, output: 2048 });
  });
  it('copilot / goose → their context env', () => {
    expect(withWindow('copilot', 'openai_compat', { baseUrl: 'http://x/v1' }).env.COPILOT_PROVIDER_MAX_PROMPT_TOKENS).toBe(String(W));
    expect(withWindow('goose', 'openai_compat', { baseUrl: 'http://x/v1' }).env.GOOSE_CONTEXT_LIMIT).toBe(String(W));
  });
  it('cline → models.json entry for OpenAI-compatible models next to the provider settings', () => {
    const r = withWindow('cline', 'openai_compat', { id: 'p/1', baseUrl: 'http://lmstudio:1234/v1' }, 'org/model:q4');
    expect(r.env.CLINE_PROVIDER_SETTINGS_PATH).toBe('/tmp/agentforge-cline/p_1-org_model_q4/providers.json');
    const reg = JSON.parse(r.env.VIBE_CLINE_MODELS!);
    expect(reg.providers['openai-compatible']).toEqual({
      provider: { name: 'OpenAI Compatible', baseUrl: 'http://lmstudio:1234/v1', defaultModelId: 'org/model:q4' },
      models: { 'org/model:q4': { id: 'org/model:q4', name: 'org/model:q4', contextWindow: W, maxInputTokens: W, capabilities: ['streaming', 'tools', 'images'] } },
    });
    expect(r.env.VIBE_CLINE_MODELS).not.toContain(KEY);
    // Built-in providers know their models.
    expect(withWindow('cline', 'anthropic').env.VIBE_CLINE_MODELS).toBeUndefined();
  });
  it('the structured launch carries the window in provider mode only', () => {
    const ctx = { profile: profile('opencode'), provider: provider('openai_compat', { baseUrl: 'http://x/v1' }), apiKey: KEY, contextWindow: W };
    expect(buildStructuredLaunch('opencode', ctx).contextWindow).toBe(W);
    expect(buildStructuredLaunch('opencode', { ...ctx, profile: profile('opencode', { authMode: 'subscription' }) }).contextWindow).toBeNull();
  });
});

describe('kimi code', () => {
  it('openai_compat → KIMI_MODEL_* env with openai type and the window, no --model flag', () => {
    const r = renderProvider('kimi', { provider: provider('openai_compat', { baseUrl: 'http://lmstudio:1234/v1' }), apiKey: KEY, model: 'm1', contextWindow: 132_096 });
    expect(r.env).toEqual({
      KIMI_MODEL_NAME: 'm1',
      KIMI_MODEL_API_KEY: KEY,
      KIMI_MODEL_BASE_URL: 'http://lmstudio:1234/v1',
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_MAX_CONTEXT_SIZE: '132096',
    });
    const tui = buildAgentLaunch('kimi', 'run', { profile: profile('kimi'), provider: provider('openai_compat', { baseUrl: 'http://x/v1' }), apiKey: KEY });
    expect(tui).toMatchObject({ command: 'kimi', args: [] });
    expect(tui.env).toMatchObject({ KIMI_MODEL_NAME: 'm1', KIMI_CODE_HOME: '/home/coder/.kimi-code' });
    const s = buildStructuredLaunch('kimi', { profile: profile('kimi'), provider: provider('ollama'), apiKey: '' });
    expect(s).toMatchObject({ command: 'kimi', args: ['acp'], model: null });
    expect(s.env).toMatchObject({ KIMI_MODEL_BASE_URL: 'http://host.docker.internal:11434/v1', KIMI_MODEL_API_KEY: 'ollama' });
  });
  it('Moonshot API → kimi type; Anthropic-compatible → anthropic type at the root', () => {
    expect(render('kimi', 'openai_compat', { baseUrl: 'https://api.moonshot.ai/v1' }, 'kimi-k2').env.KIMI_MODEL_PROVIDER_TYPE).toBe('kimi');
    expect(render('kimi', 'anthropic_compat', { baseUrl: 'https://api.example.com/v1' }).env).toMatchObject({
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_BASE_URL: 'https://api.example.com',
    });
  });
  it('without a model the user\'s own Kimi login/config applies', () => {
    expect(render('kimi', 'openai_compat', { baseUrl: 'http://x/v1' }, null).env).toEqual({});
  });
});

describe('chat model override', () => {
  it('uses the model picked in the chat instead of the profile/provider default', () => {
    const base = { profile: profile('opencode'), provider: provider('openrouter'), apiKey: KEY };
    expect(buildStructuredLaunch('opencode', base).model).toBe('vibe/m1');
    expect(buildStructuredLaunch('opencode', { ...base, modelOverride: 'm2' }).model).toBe('vibe/m2');
  });

  it('bakes the override into env-configured agents (Claude via an Anthropic-compatible endpoint)', () => {
    const s = buildStructuredLaunch('claude', {
      profile: profile('claude'),
      provider: provider('ollama'),
      apiKey: KEY,
      modelOverride: 'qwen3-coder',
    });
    expect(s.env.ANTHROPIC_MODEL).toBe('qwen3-coder');
    expect(JSON.stringify(s.args)).not.toContain(KEY);
  });
});

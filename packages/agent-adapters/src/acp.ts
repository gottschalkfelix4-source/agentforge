// Agent Client Protocol (https://agentclientprotocol.com) client side.
// Types come from the official SDK (`@agentclientprotocol/sdk`, type-only import); the wire
// handling is our own small JSON-RPC peer so that unknown/legacy fields from the many ACP
// agents (claude-agent-acp, opencode, cline, kilo, gemini) never fail schema validation.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as acp from '@agentclientprotocol/sdk';
import type { AgentEvent, ApprovalOption, FileDiff, ImageInput, PlanEntry, QuestionAnswers, QuestionField, SpentTokens, ToolKind } from '@vibe/shared';
import { BaseSession, newId } from './base.js';
import { answersToContent, schemaToFields, type ElicitationResponse, type FormElicitation } from './elicitation.js';
import { RpcError } from './jsonrpc.js';
import type { AgentAdapter, AgentSessionHandle, AgentStartOptions } from './types.js';
import { hasSessionFileUsage, sessionFileContext } from './usage-files.js';

const PROTOCOL_VERSION = 1;

/** Legacy (pre-1.0, "unstable") model state some agents still return from session/new. */
interface LegacyModelState {
  currentModelId?: string;
  availableModels?: { modelId: string; name?: string; description?: string | null }[];
}

function mapToolKind(kind: acp.ToolKind | null | undefined): ToolKind {
  switch (kind) {
    case 'execute':
      return 'exec';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    case 'fetch':
      return 'fetch';
    case 'think':
      return 'think';
    default:
      return 'other';
  }
}

function contentText(block: acp.ContentBlock | undefined): string {
  if (!block) return '';
  switch (block.type) {
    case 'text':
      return block.text;
    case 'resource_link':
      return block.uri;
    case 'resource':
      return 'text' in block.resource ? block.resource.text : '';
    default:
      return '';
  }
}

function flattenSelect(opts: acp.SessionConfigSelectOptions): acp.SessionConfigSelectOption[] {
  const out: acp.SessionConfigSelectOption[] = [];
  for (const o of opts as (acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup)[]) {
    if ('group' in o) out.push(...o.options);
    else out.push(o);
  }
  return out;
}

interface ToolState {
  output: string;
  kind: ToolKind;
  done: boolean;
  lastUpdate?: string;
  /** Sub-agent tool this call belongs to. */
  parentId?: string;
}

/** Streaming message of a sub-agent (kept apart from the main answer's open messages). */
interface ChildMessage {
  id: string;
  role: 'assistant' | 'thought';
  text: string;
  startedAt: number;
}

interface PendingApproval {
  resolve: (r: acp.RequestPermissionResponse) => void;
  options: acp.PermissionOption[];
}

interface ClaudeCodeMeta {
  parentToolUseId?: unknown;
  toolName?: unknown;
  subagent?: unknown;
}

/** Per-request token usage some agents attach to message chunks (Qwen Code: `_meta.usage`). */
function metaUsage(u: { _meta?: unknown }): { inputTokens: number; outputTokens?: number; totalTokens?: number } | null {
  const usage = (u._meta as { usage?: unknown } | null | undefined)?.usage as Record<string, unknown> | undefined;
  return usage && typeof usage.inputTokens === 'number' ? (usage as { inputTokens: number; outputTokens?: number; totalTokens?: number }) : null;
}

/**
 * Turn totals from a PromptResponse: ACP `usage`, or Gemini CLI's `_meta.quota.token_count`. `spent` is what the
 * turn billed: claude-agent-acp reports per turn with Anthropic semantics (input without cache reads/writes).
 */
export function turnTokens(res: acp.PromptResponse | null | undefined): { inputTokens: number; outputTokens: number; spent?: SpentTokens } | null {
  if (res?.usage) {
    const u = res.usage;
    const spent = { input: u.inputTokens, cachedInput: u.cachedReadTokens ?? 0, cacheWrite: u.cachedWriteTokens ?? 0, output: u.outputTokens };
    const any = spent.input + spent.cachedInput + spent.cacheWrite + spent.output > 0;
    return { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(any ? { spent } : {}) };
  }
  const tc = (res?._meta as { quota?: { token_count?: { input_tokens?: unknown; output_tokens?: unknown } } } | null | undefined)?.quota?.token_count;
  if (tc && typeof tc.input_tokens === 'number' && typeof tc.output_tokens === 'number' && tc.input_tokens + tc.output_tokens > 0) {
    return { inputTokens: tc.input_tokens, outputTokens: tc.output_tokens };
  }
  return null;
}

function claudeMeta(u: { _meta?: unknown }): ClaudeCodeMeta | undefined {
  return (u._meta as { claudeCode?: ClaudeCodeMeta } | null | undefined)?.claudeCode ?? undefined;
}

/** `_meta.claudeCode.parentToolUseId` of an update (set by claude-agent-acp for sub-agent / side-query output). */
function parentToolUseId(u: { _meta?: unknown }): string | null {
  const id = claudeMeta(u)?.parentToolUseId;
  return typeof id === 'string' ? id : null;
}

/** Tool call that runs a sub-agent: Claude Code's Task/Agent tool, OpenCode's task tool (`subagent_type` + `prompt`). */
function isSubagentCall(u: { _meta?: unknown; rawInput?: unknown }): boolean {
  const meta = claudeMeta(u);
  if (meta?.subagent === true || meta?.toolName === 'Task' || meta?.toolName === 'Agent') return true;
  const raw = u.rawInput as Record<string, unknown> | null | undefined;
  return !!raw && typeof raw === 'object' && typeof raw.prompt === 'string' && (typeof raw.subagent_type === 'string' || typeof raw.subagentType === 'string');
}

export class AcpSession extends BaseSession {
  private sessionId: string | null = null;
  private caps: acp.AgentCapabilities = {};
  private configOptions: acp.SessionConfigOption[] = [];
  private legacyModels: LegacyModelState | null = null;
  private readonly tools = new Map<string, ToolState>();
  /** Open streamed message per sub-agent (parent tool id). */
  private readonly childMessages = new Map<string, ChildMessage>();
  private readonly approvals = new Map<string, PendingApproval>();
  /** Open questions (form elicitations) waiting for the user's answer. */
  private readonly questions = new Map<string, { fields: QuestionField[]; resolve: (r: ElicitationResponse) => void }>();
  private turnActive = false;
  /** Updates are suppressed while session/load replays the history (we already have it). */
  private replaying = false;
  /** The agent reports its context itself (`usage_update`); session-file fallbacks are skipped then. */
  private agentContext = false;
  private lastContext = '';
  private contextProbe: NodeJS.Timeout | null = null;

  constructor(opts: AgentStartOptions) {
    super(opts);
    this.rpc.onNotification = (method, params) => {
      if (method === 'session/update') this.onUpdate(params as acp.SessionNotification);
    };
    this.rpc.onRequest = (method, params) => this.onAgentRequest(method, params);
  }

  protected async handshake(): Promise<void> {
    const init = await this.rpc.request<acp.InitializeResponse>('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      // `elicitation.form`: we render agent questions (Claude Code only enables AskUserQuestion with it).
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false, elicitation: { form: {} }, session: { notices: {} },
        // claude-agent-acp: also forward sub-agent text/thinking (tagged with parentToolUseId) for the sub-agent card.
        _meta: { 'subagent-transcript': true } } as acp.ClientCapabilities,
      clientInfo: { name: this.opts.clientName ?? 'agentforge', title: 'Agentforge', version: this.opts.clientVersion ?? '0.1.0' },
    } satisfies acp.InitializeRequest);
    this.caps = init.agentCapabilities ?? {};

    const mcpServers: acp.McpServerStdio[] = (this.opts.mcpServers ?? []).map((m) => ({
      name: m.name,
      command: m.command,
      args: m.args,
      env: Object.entries(m.env).map(([name, value]) => ({ name, value })),
    }));
    const cwd = this.opts.cwd;
    let resp: { sessionId?: string; modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null; models?: LegacyModelState | null } | null = null;
    const resumeId = this.opts.resumeExternalId;
    if (resumeId) {
      try {
        if (this.caps.sessionCapabilities?.resume) {
          resp = await this.rpc.request('session/resume', { sessionId: resumeId, cwd, mcpServers } satisfies acp.ResumeSessionRequest);
          this.sessionId = resumeId;
        } else if (this.caps.loadSession) {
          this.replaying = true;
          try {
            resp = await this.rpc.request('session/load', { sessionId: resumeId, cwd, mcpServers } satisfies acp.LoadSessionRequest);
          } finally {
            this.replaying = false;
          }
          this.sessionId = resumeId;
        } else {
          this.emit({ type: 'error', message: 'Der Agent unterstützt kein Fortsetzen – es wurde eine neue Sitzung gestartet (bisheriger Verlauf ist dem Agent nicht bekannt).' });
        }
      } catch (err) {
        this.emit({ type: 'error', message: `Fortsetzen fehlgeschlagen (${(err as Error).message}) – neue Sitzung gestartet.` });
        resp = null;
      }
    }
    if (!this.sessionId) {
      resp = await this.rpc.request<acp.NewSessionResponse>('session/new', { cwd, mcpServers } satisfies acp.NewSessionRequest);
      if (!resp?.sessionId) throw new Error('Agent hat keine Session-ID geliefert');
      this.sessionId = resp.sessionId;
    }
    this.applySessionState(resp);

    if (this.opts.model && this.opts.model !== this.info.currentModel) {
      await this.setModel(this.opts.model).catch((e: Error) => this.emit({ type: 'error', message: `Modell konnte nicht gesetzt werden: ${e.message}` }));
    }
    if (this.opts.mode && this.opts.mode !== this.info.currentMode) {
      await this.setMode(this.opts.mode).catch((e: Error) => this.emit({ type: 'error', message: `Modus konnte nicht gesetzt werden: ${e.message}` }));
    }
    // Only when the agent offers the option at all — agents without it ignore a stored effort silently.
    if (this.opts.reasoningEffort && this.opts.reasoningEffort !== this.info.currentReasoningEffort && this.reasoningOption()) {
      await this.setReasoningEffort(this.opts.reasoningEffort).catch((e: Error) =>
        this.emit({ type: 'error', message: `Reasoning-Stärke konnte nicht gesetzt werden: ${e.message}` }),
      );
    }
    // externalId last: session.info is only emitted from here on (one snapshot for the handshake).
    this.externalId = this.sessionId;
    this.updateInfo({});
    // A resumed conversation already fills part of the context.
    if (resumeId) this.scheduleContextProbe(0);
  }

  private applySessionState(resp: { modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null; models?: LegacyModelState | null } | null) {
    if (!resp) return;
    if (resp.configOptions) this.configOptions = resp.configOptions;
    if (resp.models) this.legacyModels = resp.models;
    const patch: Parameters<BaseSession['updateInfo']>[0] = {};
    if (resp.modes) {
      patch.modes = resp.modes.availableModes.map((m) => ({ id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) }));
      patch.currentMode = resp.modes.currentModeId;
    }
    Object.assign(patch, this.infoFromConfig());
    if (!patch.models && this.legacyModels?.availableModels) {
      patch.models = this.legacyModels.availableModels.map((m) => ({ id: m.modelId, name: m.name ?? m.modelId }));
      patch.currentModel = this.legacyModels.currentModelId ?? null;
    }
    this.info = { ...this.info, ...patch };
  }

  /**
   * The model select among the config options. Some agents have several in the model category
   * (Cline: `provider` and `model`); the one named "model" wins.
   */
  private modelOption() {
    const models = this.configOptions.filter((o) => o.category === 'model' && o.type === 'select');
    return models.find((o) => o.id === 'model') ?? models.find((o) => o.id !== 'provider') ?? models[0];
  }

  /**
   * The reasoning effort select among the config options. Qwen Code reports it as `reasoning_effort`
   * in category `thought_level`; the match accepts either so other agents can name it differently.
   */
  private reasoningOption() {
    return this.configOptions.find((o) => o.type === 'select' && (o.id === 'reasoning_effort' || o.category === 'thought_level'));
  }

  /** Models/modes/reasoning efforts from the (1.x) session config options. */
  private infoFromConfig(): Parameters<BaseSession['updateInfo']>[0] {
    const patch: Parameters<BaseSession['updateInfo']>[0] = {};
    const model = this.modelOption();
    const reasoning = this.reasoningOption();
    for (const o of this.configOptions) {
      if (o.type !== 'select') continue;
      const opts = flattenSelect(o.options);
      if (o === model) {
        patch.models = opts.map((v) => ({ id: v.value, name: v.name }));
        patch.currentModel = o.currentValue;
      } else if (o === reasoning) {
        patch.reasoningEfforts = opts.map((v) => ({ id: v.value, name: v.name, ...(v.description ? { description: v.description } : {}) }));
        patch.currentReasoningEffort = o.currentValue;
      } else if (o.category === 'mode' && !this.info.modes) {
        patch.modes = opts.map((v) => ({ id: v.value, name: v.name, ...(v.description ? { description: v.description } : {}) }));
        patch.currentMode = o.currentValue;
      }
    }
    return patch;
  }

  // ---- agent → client requests ---------------------------------------------

  private async onAgentRequest(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'session/request_permission':
        return this.requestPermission(params as acp.RequestPermissionRequest);
      case 'elicitation/create':
        return this.askQuestion(params as FormElicitation);
      case 'fs/read_text_file': {
        const p = params as acp.ReadTextFileRequest;
        const abs = path.resolve(this.opts.cwd, p.path);
        let content = await fs.readFile(abs, 'utf8');
        if (p.line || p.limit) {
          const lines = content.split('\n');
          const start = Math.max((p.line ?? 1) - 1, 0);
          content = lines.slice(start, p.limit ? start + p.limit : undefined).join('\n');
        }
        return { content } satisfies acp.ReadTextFileResponse;
      }
      case 'fs/write_text_file': {
        const p = params as acp.WriteTextFileRequest;
        const abs = path.resolve(this.opts.cwd, p.path);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, p.content, 'utf8');
        return {};
      }
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  }

  private requestPermission(p: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    this.closeMessages();
    const id = newId();
    const tc = p.toolCall;
    const kind = mapToolKind(tc.kind ?? this.tools.get(tc.toolCallId)?.kind as acp.ToolKind | undefined);
    const diffs = this.diffsOf(tc.content);
    const raw = tc.rawInput as Record<string, unknown> | undefined;
    const detail =
      typeof raw?.command === 'string'
        ? raw.command
        : Array.isArray(raw?.command)
          ? (raw.command as string[]).join(' ')
          : (tc.content ?? []).map((c) => (c.type === 'content' ? contentText(c.content) : '')).filter(Boolean).join('\n') || undefined;
    const options: ApprovalOption[] = p.options.map((o) => ({ id: o.optionId, label: o.name, kind: o.kind }));
    const toolKind = this.tools.get(tc.toolCallId)?.kind;
    const approvalKind = kind === 'exec' || toolKind === 'exec' ? 'exec' : kind === 'edit' || toolKind === 'edit' || diffs.length ? 'edit' : 'other';
    return new Promise((resolve) => {
      this.approvals.set(id, { resolve, options: p.options });
      this.emit({
        type: 'approval.request',
        id,
        toolId: tc.toolCallId,
        kind: approvalKind,
        title: tc.title ?? 'Berechtigung erforderlich',
        ...(detail ? { detail } : {}),
        ...(diffs.length ? { diffs } : {}),
        options,
      });
    });
  }

  private askQuestion(p: FormElicitation): Promise<ElicitationResponse> {
    // URL-mode elicitations (MCP OAuth) are not supported; the agent handles the decline.
    if (p.mode && p.mode !== 'form') return Promise.resolve({ action: 'decline' });
    const fields = schemaToFields(p);
    if (!fields.length) return Promise.resolve({ action: 'decline' });
    this.closeMessages();
    const id = newId();
    return new Promise((resolve) => {
      this.questions.set(id, { fields, resolve });
      this.emit({
        type: 'question.request',
        id,
        ...(p.toolCallId ? { toolId: p.toolCallId } : {}),
        message: p.message ?? 'Der Agent hat eine Frage',
        fields,
      });
    });
  }

  respondQuestion(requestId: string, action: 'accept' | 'decline' | 'cancel', answers?: QuestionAnswers): void {
    const q = this.questions.get(requestId);
    if (!q) throw new Error('Unbekannte oder bereits beantwortete Frage');
    this.questions.delete(requestId);
    if (action === 'accept') {
      const content = answersToContent(q.fields, answers);
      q.resolve({ action: 'accept', content });
      this.emit({ type: 'question.resolved', id: requestId, action, answers: content });
    } else {
      q.resolve({ action });
      this.emit({ type: 'question.resolved', id: requestId, action });
    }
  }

  private cancelQuestions() {
    for (const [id, q] of this.questions) {
      q.resolve({ action: 'cancel' });
      this.emit({ type: 'question.resolved', id, action: 'cancel' });
    }
    this.questions.clear();
  }

  respondApproval(requestId: string, optionId: string): void {
    const a = this.approvals.get(requestId);
    if (!a) throw new Error('Unbekannte oder bereits beantwortete Anfrage');
    this.approvals.delete(requestId);
    if (optionId === 'cancelled' || !a.options.some((o) => o.optionId === optionId)) {
      a.resolve({ outcome: { outcome: 'cancelled' } });
      this.emit({ type: 'approval.resolved', id: requestId, optionId: 'cancelled' });
      return;
    }
    a.resolve({ outcome: { outcome: 'selected', optionId } });
    this.emit({ type: 'approval.resolved', id: requestId, optionId });
  }

  private cancelApprovals() {
    for (const [id, a] of this.approvals) {
      a.resolve({ outcome: { outcome: 'cancelled' } });
      this.emit({ type: 'approval.resolved', id, optionId: 'cancelled' });
    }
    this.approvals.clear();
  }

  protected override onProcessExit(): void {
    if (this.contextProbe) clearTimeout(this.contextProbe);
    this.approvals.clear();
    this.questions.clear();
    if (this.turnActive) {
      this.turnActive = false;
      this.closeChildMessages();
      this.closeMessages();
      this.emit({ type: 'turn.done', stopReason: 'exited' });
    }
  }

  // ---- session/update --------------------------------------------------------

  private diffsOf(content: acp.ToolCallContent[] | null | undefined): FileDiff[] {
    const out: FileDiff[] = [];
    for (const c of content ?? []) {
      if (c.type === 'diff') out.push({ path: this.rel(c.path), oldText: c.oldText ?? null, newText: c.newText ?? null });
    }
    return out;
  }

  private textOf(content: acp.ToolCallContent[] | null | undefined): string | undefined {
    const parts = (content ?? []).filter((c) => c.type === 'content').map((c) => contentText((c as { content: acp.ContentBlock }).content));
    return parts.length ? parts.join('\n') : undefined;
  }

  /** Text tagged with a parent tool: a sub-agent's message, or side output (web search, classifier) of a normal tool. */
  private childText(parentId: string, role: 'assistant' | 'thought', text: string, messageId?: string | null) {
    const t = this.tools.get(parentId);
    if (!t || !text || t.done) return;
    if (t.kind !== 'agent') {
      if (role === 'thought') return; // side-query thinking is noise in the tool card
      t.output += text;
      this.emit({ type: 'tool.update', id: parentId, output: text });
      return;
    }
    let open = this.childMessages.get(parentId);
    if (open && (open.role !== role || (messageId && open.id !== messageId))) {
      this.closeChildMessage(parentId);
      open = undefined;
    }
    if (!open) {
      open = { id: messageId || newId(), role, text: '', startedAt: Date.now() };
      this.childMessages.set(parentId, open);
    }
    open.text += text;
    this.emit({ type: 'message.delta', id: open.id, role, text, parentId });
  }

  private closeChildMessage(parentId: string) {
    const open = this.childMessages.get(parentId);
    if (!open) return;
    this.childMessages.delete(parentId);
    this.emit({ type: 'message.done', id: open.id, role: open.role, text: open.text, durationMs: Date.now() - open.startedAt, parentId });
  }

  private closeChildMessages() {
    for (const parentId of [...this.childMessages.keys()]) this.closeChildMessage(parentId);
  }

  private onUpdate(n: acp.SessionNotification) {
    if (this.replaying) return;
    if (this.sessionId && n.sessionId && n.sessionId !== this.sessionId) return;
    const u = n.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        // Text of sub-agents / side queries (Claude Code: Task tool, web search, auto-mode classifier) carries
        // _meta.claudeCode.parentToolUseId. It is not the answer — attach it to that tool card instead.
        const parent = parentToolUseId(u);
        if (parent) {
          this.childText(parent, u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'thought', contentText(u.content), u.messageId);
          break;
        }
        const mu = !this.agentContext ? metaUsage(u) : null;
        if (mu) this.emitContext(mu.totalTokens ?? mu.inputTokens + (mu.outputTokens ?? 0));
        this.delta(u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'thought', contentText(u.content), u.messageId);
        break;
      }
      case 'user_message_chunk':
        break;
      case 'tool_call':
        this.onToolCall(u);
        break;
      case 'tool_call_update':
        this.onToolUpdate(u);
        break;
      case 'plan':
        // A sub-agent's own todo list must not replace the main agent's.
        if (parentToolUseId(u)) break;
        this.emit({
          type: 'plan',
          entries: u.entries.map((e): PlanEntry => ({ text: e.content, status: e.status })),
        });
        break;
      case 'available_commands_update':
        this.updateInfo({ commands: u.availableCommands.map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) })) });
        break;
      case 'current_mode_update':
        this.updateInfo({ currentMode: u.currentModeId });
        break;
      case 'config_option_update':
        this.configOptions = u.configOptions;
        this.updateInfo(this.infoFromConfig());
        break;
      case 'usage_update':
        this.agentContext = true;
        this.lastContext = '';
        this.emit({
          ...this.contextUsage(u.used, u.size),
          ...(u.cost && u.cost.currency.toUpperCase() === 'USD' ? { costUsd: u.cost.amount } : {}),
        });
        break;
      case 'notice':
        // Runtime notices (`session.notices` capability): advisories that are not part of the answer.
        if (u.severity === 'error') this.emit({ type: 'error', message: u.description ? `${u.title}: ${u.description}` : u.title });
        else {
          this.closeMessages();
          this.emit({
            type: 'notice',
            severity: u.severity === 'warning' ? 'warning' : 'info',
            title: u.title,
            ...(u.description ? { description: u.description } : {}),
          });
        }
        break;
      default:
        break;
    }
  }

  private onToolCall(u: acp.ToolCall) {
    const parent = parentToolUseId(u);
    const parentId = parent && parent !== u.toolCallId && this.tools.get(parent)?.kind === 'agent' ? parent : undefined;
    // A sub-agent's step only interrupts that sub-agent's message, not the main answer.
    if (parentId) this.closeChildMessage(parentId);
    else this.closeMessages();
    const kind: ToolKind = isSubagentCall(u) ? 'agent' : mapToolKind(u.kind);
    const existing = this.tools.get(u.toolCallId);
    if (existing) {
      // Some agents re-send tool_call for the same id (e.g. once the input is complete); treat as update.
      if (kind === 'agent') existing.kind = 'agent';
      if (u.rawInput !== undefined) {
        this.emit({
          type: 'tool.start',
          id: u.toolCallId,
          kind: existing.kind,
          title: u.title,
          input: u.rawInput,
          ...(existing.parentId ? { parentId: existing.parentId } : {}),
        });
      }
      this.onToolUpdate(u);
      return;
    }
    this.tools.set(u.toolCallId, { output: '', kind, done: false, ...(parentId ? { parentId } : {}) });
    const locations = u.locations?.map((l) => this.rel(l.path));
    this.emit({
      type: 'tool.start',
      id: u.toolCallId,
      kind,
      title: u.title,
      ...(u.rawInput !== undefined ? { input: u.rawInput } : {}),
      ...(locations?.length ? { locations } : {}),
      ...(parentId ? { parentId } : {}),
    });
    if (u.content?.length || (u.status && u.status !== 'pending')) this.onToolUpdate(u);
  }

  private onToolUpdate(u: acp.ToolCallUpdate) {
    let t = this.tools.get(u.toolCallId);
    if (!t) {
      // Update for an unknown tool (e.g. announced before a resume) — synthesize a start.
      t = { output: '', kind: mapToolKind(u.kind ?? undefined), done: false };
      this.tools.set(u.toolCallId, t);
      this.emit({ type: 'tool.start', id: u.toolCallId, kind: t.kind, title: u.title ?? 'Werkzeug' });
    }
    if (t.done) return;
    const diffs = u.content ? this.diffsOf(u.content) : [];
    // A running sub-agent's content is its prompt (already in the input); once it completes, it is the report.
    const agentRunning = t.kind === 'agent' && u.status !== 'completed' && u.status !== 'failed';
    const text = u.content && !agentRunning ? this.textOf(u.content) : undefined;
    const rawOut = typeof u.rawOutput === 'string' && !agentRunning ? u.rawOutput : undefined;
    const full = text ?? rawOut;

    if (u.status === 'completed' || u.status === 'failed') {
      if (t.kind === 'agent') this.closeChildMessage(u.toolCallId);
      t.done = true;
      this.scheduleContextProbe();
      this.emit({
        type: 'tool.done',
        id: u.toolCallId,
        status: u.status,
        ...(full !== undefined ? { output: full } : t.output ? { output: t.output } : {}),
        ...(diffs.length ? { diffs } : {}),
      });
      return;
    }
    // ACP replaces the content collection on each update; our tool.update.output is
    // append-only, so only forward the grown suffix (the rest arrives with tool.done).
    let append: string | undefined;
    if (full !== undefined && full.length > t.output.length && full.startsWith(t.output)) {
      append = full.slice(t.output.length);
      t.output = full;
    }
    const locations = u.locations?.map((l) => this.rel(l.path));
    const ev: Extract<AgentEvent, { type: 'tool.update' }> = { type: 'tool.update', id: u.toolCallId };
    if (u.status) ev.status = u.status === 'in_progress' ? 'running' : 'pending';
    if (u.title) ev.title = u.title;
    if (append) ev.output = append;
    if (diffs.length) ev.diffs = diffs;
    if (locations?.length) ev.locations = locations;
    if (Object.keys(ev).length <= 2) return;
    // Agents often repeat identical updates (e.g. status pings); only forward changes.
    const key = JSON.stringify({ ...ev, output: undefined });
    if (!ev.output && key === t.lastUpdate) return;
    t.lastUpdate = key;
    this.emit(ev);
  }

  // ---- client → agent ----------------------------------------------------------

  async prompt(text: string, images?: ImageInput[]): Promise<void> {
    await this.ready;
    if (!this.sessionId) throw new Error('Keine Sitzung');
    const blocks: acp.ContentBlock[] = [];
    if (images?.length) {
      if (this.caps.promptCapabilities?.image) {
        for (const img of images) blocks.push({ type: 'image', data: img.data, mimeType: img.mime });
      } else {
        this.emit({ type: 'error', message: 'Dieser Agent unterstützt keine Bilder – Bilder wurden nicht gesendet.' });
      }
    }
    blocks.push({ type: 'text', text });
    this.turnActive = true;
    this.tools.clear();
    this.childMessages.clear();
    this.rpc
      .request<acp.PromptResponse>('session/prompt', { sessionId: this.sessionId, prompt: blocks } satisfies acp.PromptRequest)
      .then(
        (res) => {
          this.closeMessages();
          const tokens = turnTokens(res);
          if (tokens) this.emit({ type: 'usage', ...tokens });
          this.finishTurn(res?.stopReason ?? 'end_turn');
          // The agent writes its session file around the end of the turn.
          this.scheduleContextProbe(300);
        },
        (err: Error) => {
          this.closeMessages();
          if (!this.rpc.alive) return; // onProcessExit emits turn.done
          this.emit({ type: 'error', message: err.message });
          this.finishTurn('error');
        },
      );
  }

  /** Context usage event, skipped when unchanged (per-chunk sources repeat the same numbers). */
  private emitContext(used: number) {
    const ev = this.contextUsage(used);
    const key = `${ev.contextUsed}/${ev.contextWindow ?? ''}`;
    if (key === this.lastContext) return;
    this.lastContext = key;
    this.emit(ev);
  }

  /** Reads the context from the agent's session files (agents without own reporting), debounced. */
  private scheduleContextProbe(delayMs = 1000) {
    if (this.agentContext || !hasSessionFileUsage(this.opts.agentId) || !this.sessionId) return;
    if (this.contextProbe) clearTimeout(this.contextProbe);
    this.contextProbe = setTimeout(() => {
      this.contextProbe = null;
      const home = this.opts.env.HOME || os.homedir();
      void sessionFileContext(this.opts.agentId!, this.sessionId!, home).then((used) => {
        if (used !== null && !this.agentContext) this.emitContext(used);
      });
    }, delayMs);
    this.contextProbe.unref?.();
  }

  private finishTurn(stopReason: string) {
    if (!this.turnActive) return;
    this.turnActive = false;
    this.closeChildMessages();
    this.cancelApprovals();
    this.cancelQuestions();
    // Tools the agent never finished (e.g. on cancel) are closed so the UI stops spinning.
    for (const [id, t] of this.tools) {
      if (!t.done) {
        t.done = true;
        this.emit({ type: 'tool.done', id, status: 'failed' });
      }
    }
    this.emit({ type: 'turn.done', stopReason });
  }

  async cancel(): Promise<void> {
    if (!this.sessionId) return;
    this.cancelApprovals();
    this.cancelQuestions();
    this.rpc.notify('session/cancel', { sessionId: this.sessionId } satisfies acp.CancelNotification);
  }

  async setMode(mode: string): Promise<void> {
    if (!this.sessionId) throw new Error('Keine Sitzung');
    const cfg = this.configOptions.find((o) => o.category === 'mode' && o.type === 'select');
    if (!this.info.modes && cfg) {
      const res = await this.rpc.request<acp.SetSessionConfigOptionResponse>('session/set_config_option', { sessionId: this.sessionId, configId: cfg.id, value: mode });
      if (res?.configOptions) this.configOptions = res.configOptions;
      this.updateInfo({ ...this.infoFromConfig(), currentMode: mode });
      return;
    }
    await this.rpc.request('session/set_mode', { sessionId: this.sessionId, modeId: mode } satisfies acp.SetSessionModeRequest);
    this.updateInfo({ currentMode: mode });
  }

  async setModel(model: string): Promise<void> {
    if (!this.sessionId) throw new Error('Keine Sitzung');
    const cfg = this.modelOption();
    if (cfg) {
      const res = await this.rpc.request<acp.SetSessionConfigOptionResponse>('session/set_config_option', { sessionId: this.sessionId, configId: cfg.id, value: model });
      if (res?.configOptions) this.configOptions = res.configOptions;
      this.updateInfo({ ...this.infoFromConfig(), currentModel: model });
      return;
    }
    // Pre-1.0 agents: unstable `session/set_model`.
    await this.rpc.request('session/set_model', { sessionId: this.sessionId, modelId: model });
    this.updateInfo({ currentModel: model });
  }

  async setReasoningEffort(effort: string): Promise<void> {
    if (!this.sessionId) throw new Error('Keine Sitzung');
    const cfg = this.reasoningOption();
    if (!cfg) throw new Error('Der Agent bietet keine Reasoning-Stärke an');
    const res = await this.rpc.request<acp.SetSessionConfigOptionResponse>('session/set_config_option', {
      sessionId: this.sessionId,
      configId: cfg.id,
      value: effort,
    });
    if (res?.configOptions) this.configOptions = res.configOptions;
    this.updateInfo({ ...this.infoFromConfig(), currentReasoningEffort: effort });
  }
}

export const AcpAdapter: AgentAdapter = {
  start(opts: AgentStartOptions): AgentSessionHandle {
    return new AcpSession(opts);
  },
};

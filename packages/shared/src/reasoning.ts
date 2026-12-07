// Reasoning effort levels of model families whose agent reports no options of its own (e.g. the Codex
// app-server protocol carries no effort at all). No provider API enumerates the levels — these are the
// conventions of the respective provider APIs; the agent/CLI clamps to what the model actually accepts.
// Agents that do report options (Qwen Code via the ACP config option `reasoning_effort`) win over this table.

/** Model ids (after any provider prefix) of OpenAI reasoning models. */
const OPENAI_REASONING_FAMILY = /^(?:o[1-9]|gpt-5)/i;

/**
 * Reasoning effort levels of `model` in ascending effort, or [] when the model family offers none that
 * Agentforge knows. Provider prefixes ("openai/gpt-5") are ignored.
 */
export function reasoningEffortsForModel(model: string | null | undefined): string[] {
  if (!model) return [];
  const id = model.slice(model.lastIndexOf('/') + 1);
  if (OPENAI_REASONING_FAMILY.test(id)) return ['minimal', 'low', 'medium', 'high'];
  return [];
}
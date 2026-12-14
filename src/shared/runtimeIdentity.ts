// Host-owned identity for custom inference endpoints. The SDK executable and
// worker preset names describe the tool runtime, not the model doing inference.
const IDENTITY = /\n*<evani_runtime_identity>[\s\S]*?<\/evani_runtime_identity>\n*/g

export function providerPromptIdentity(context: string, model: string): string {
  const original = context.replace(IDENTITY, '').trim()
  return `${original || 'You are an AI assistant working inside Evani.App. Use the configured tools and follow the project instructions and permission decisions.'}\n\n<evani_runtime_identity>\nThe Evani host has selected the inference model ID: ${model}. This is authoritative metadata for this session. When asked which model you are, report ${model}; do not say the model ID is unavailable or defer to an old conversation's identity claims. Claude Code is the tool runtime, not evidence that the inference model is Claude. Worker preset names such as haiku, sonnet and opus do not override this model ID. The assistant's product role (EVANI AI, orchestrator or worker) is separate from its inference model.\n</evani_runtime_identity>`
}

export function providerSystemPrompt(prompt: unknown, model: string): { type: 'custom'; prompt: string; snapshot: false } {
  const p = prompt as { type?: string; append?: string; prompt?: string | string[] } | undefined
  const content = typeof prompt === 'string' || Array.isArray(prompt) ? prompt : p?.type === 'preset' ? p.append : p?.prompt
  return { type: 'custom', prompt: providerPromptIdentity(Array.isArray(content) ? content.join('\n\n') : typeof content === 'string' ? content : '', model), snapshot: false }
}

export const DEFAULT_API_STARTER_PROMPTS: readonly string[] = [
  'Explain your purpose and how you can help.',
  'Explain your available tools and what each one can do.',
  'Suggest three concrete things you can help me with right now.',
]

export const STARTER_PROMPTS_LABEL = 'Starter prompts'
export const STARTER_PROMPTS_TOOLTIP =
  'Shown on new empty chats for this API agent. Clicking inserts into the composer for review without sending or overwriting a draft.'

export function parseStarterPrompts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

export function resolveEffectiveStarterPrompts(
  prompts: readonly string[] | null | undefined,
  isSet: boolean,
): string[] {
  if (isSet) return parseStarterPrompts(prompts)
  return [...DEFAULT_API_STARTER_PROMPTS]
}

export function applyStarterPromptToDraft(
  currentDraft: string,
  prompt: string,
): { draft: string; inserted: boolean } {
  if (currentDraft.trim().length > 0) {
    return { draft: currentDraft, inserted: false }
  }
  return { draft: prompt, inserted: true }
}

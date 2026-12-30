/**
 * #2558 — short task names for one-shot subagents.
 *
 * The spawning LLM supplies a 2–3 word label. When it does not, derive one
 * from the prompt. Persona / role labels are never a fallback.
 */

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'carefully',
  'complete',
  'draft',
  'for',
  'from',
  'if',
  'implement',
  'in',
  'inspect',
  'into',
  'is',
  'its',
  'no',
  'not',
  'of',
  'on',
  'or',
  'our',
  'please',
  'review',
  'that',
  'the',
  'their',
  'then',
  'this',
  'to',
  'was',
  'were',
  'with',
  'write',
  'yes',
  'your',
])

const PERSONA_NAMES = new Set([
  'admin',
  'advisor',
  'analyst',
  'bee',
  'bot',
  'codey',
  'critic',
  'engineer',
  'fiona',
  'os',
  'primary',
  'sammy',
  'skeptic',
  'stewie',
  'support',
])

export interface ResolveSubagentNameInput {
  name?: string | null
  prompt?: string | null
  task?: string | null
  id?: string | null
  role?: string | null
}

function titleCaseWord(word: string): string {
  return word
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('-')
}

function tokenize(text: string): string[] {
  return text
    .replace(/['’]/g, '')
    .split(/[^A-Za-z0-9+-]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
}

export function isUsableSubagentName(name: string, id?: string | null): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  if (id && trimmed.toLowerCase() === id.trim().toLowerCase()) return false
  const words = trimmed.split(/\s+/).filter(Boolean)
  if (words.length === 1 && PERSONA_NAMES.has(words[0].toLowerCase())) return false
  return true
}

export function deriveSubagentNameFromPrompt(prompt: string): string {
  const tokens = tokenize(prompt)
  const content = tokens.filter((token) => !STOP_WORDS.has(token.toLowerCase()))
  const picked = (content.length >= 2 ? content : tokens).slice(0, 2)
  const words = picked.length >= 2 ? picked : picked
  if (words.length === 0) return 'Task Run'
  if (words.length === 1) return `${titleCaseWord(words[0])} Task`
  return words.map(titleCaseWord).join(' ')
}

export function resolveSubagentName(input: ResolveSubagentNameInput): string {
  const given = String(input.name || '').trim()
  if (isUsableSubagentName(given, input.id)) return given
  const prompt = String(input.prompt || input.task || '').trim()
  if (prompt) return deriveSubagentNameFromPrompt(prompt)
  if (given) return given
  return 'Task Run'
}

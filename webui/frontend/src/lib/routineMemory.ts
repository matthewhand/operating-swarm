/**
 * The Memories tool's document, as the routine editor sees it.
 *
 * The tool reads one markdown file per run: a filename and the content the
 * operator wrote. Both live on the routine row, so the editor's job is to
 * collect them and hand them to the PATCH — the server validates the filename
 * (no traversal) and rejects credential-shaped content, and this module mirrors
 * the filename rule so an obvious mistake never costs a round trip.
 */

import { TOOL_MEMORIES } from './routines'
import type { Routine, RoutineMemoriesAttachment } from './routines'

export { TOOL_MEMORIES }

export const DEFAULT_MEMORY_FILENAME = 'MEMORIES.md'

export const DEFAULT_MEMORY_TEMPLATE =
  '# Memories\n\nNotes this routine should remember. Do not paste credentials or personal data.\n'

/**
 * A simple relative name. Matches the server's rule, which is stricter than a
 * path check: a leading dot or a slash is refused rather than resolved.
 */
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/

export function emptyMemoryAttachment(): RoutineMemoriesAttachment {
  return { filename: DEFAULT_MEMORY_FILENAME, content: DEFAULT_MEMORY_TEMPLATE }
}

export function hasMemoriesTool(tools: string[] | undefined | null): boolean {
  return (tools || []).includes(TOOL_MEMORIES)
}

export function toggleMemoriesTool(
  tools: string[] | undefined | null,
  enabled: boolean,
): string[] {
  const next = (tools || []).filter((id) => id !== TOOL_MEMORIES)
  if (enabled) next.push(TOOL_MEMORIES)
  return next
}

/** Read the attachment off a row, or an empty editor state when there is none. */
export function memoryFromRoutine(
  routine: Pick<Routine, 'memories'> | null | undefined,
): RoutineMemoriesAttachment {
  const raw = routine?.memories
  if (!raw || typeof raw !== 'object') return emptyMemoryAttachment()
  const filename = String(raw.filename || '').trim()
  const content = typeof raw.content === 'string' ? raw.content : ''
  if (!filename && !content) return emptyMemoryAttachment()
  return { ...raw, filename: filename || DEFAULT_MEMORY_FILENAME, content }
}

/**
 * Normalize an operator-typed filename, or refuse it.
 *
 * The refusal matters: a blank name is a common typo, and silently coercing it
 * would make the run read a different file than the editor showed.
 */
export function normalizeMemoryFilename(value: string): string {
  const text = value.trim()
  if (!text) return DEFAULT_MEMORY_FILENAME
  if (text.includes('/') || text.includes('\\') || !FILENAME_RE.test(text)) {
    throw new Error(`Filename must be a simple name such as ${DEFAULT_MEMORY_FILENAME}.`)
  }
  return text
}

/** The `{memories}` body for a save, or a throw the editor can show inline. */
export function attachmentForSave(
  filename: string,
  content: string,
): { filename: string; content: string } {
  return { filename: normalizeMemoryFilename(filename), content }
}

/** One-line state for the collapsed row, so "attached" is visible when closed. */
export function memorySummary(attachment: RoutineMemoriesAttachment | null | undefined): string {
  if (!attachment) return 'No document yet.'
  const chars = (attachment.content || '').trim().length
  if (!chars) return `${attachment.filename} is empty.`
  return `${attachment.filename} — ${chars} character${chars === 1 ? '' : 's'}.`
}

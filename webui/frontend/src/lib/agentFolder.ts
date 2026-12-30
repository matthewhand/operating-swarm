/**
 * REQ-167 — CLI agent Folder (working directory).
 *
 * Persist lives on the agent edit record (and server settings). Session
 * start / attach send the value as `folder` so the process cwd is explicit.
 */

import { loadAgentEdit } from './agentEdits'
import { loadRailSections, sectionFolder, sectionIdForAgent } from './railSections'

export const FOLDER_FORMAT_ERROR =
  'Please enter a valid directory path (e.g. /path/to/dir or ./dir)'

export function isValidFolderPath(path: string): boolean {
  if (!path.trim()) return true
  if (/[\0*?"<>|\r\n]/.test(path)) return false
  return true
}

/** Ceiling mirrored from the server's `MAX_SECTION_FOLDER_LEN` (#2364). */
export const MAX_FOLDER_PATH_LEN = 4096

/**
 * #2364: the stored form of a Folder string — trimmed, and rejected (as `''`)
 * when it could never be a path. The same character class and the same length
 * ceiling the server enforces, so what the rail renders is what the server will
 * accept rather than a value that comes back empty after a round trip.
 */
export function sanitizeFolderPath(path: string): string {
  const text = (path ?? '').trim()
  if (!text || text.length > MAX_FOLDER_PATH_LEN) return ''
  if (!isValidFolderPath(text)) return ''
  return text
}

/**
 * The agent's OWN Folder only. Request builders use this so a section's folder
 * is never sent as `params.folder`: that field outranks the server's
 * agent_settings, so sending an inherited value would clobber a Folder the
 * server holds for the agent. The server resolves section inheritance itself,
 * behind the agent's explicit settings.
 */
export function loadAgentFolder(agentId: string): string {
  const aid = (agentId || '').trim()
  if (!aid) return ''
  return (loadAgentEdit(aid).folder || '').trim()
}

/** Folder inherited from the agent's section, or '' (display only). */
export function loadInheritedSectionFolder(agentId: string): string {
  const aid = (agentId || '').trim()
  if (!aid) return ''
  try {
    const sectionsState = loadRailSections()
    const sectionId = sectionIdForAgent(aid, sectionsState)
    return sectionFolder(sectionsState, sectionId)?.trim() || ''
  } catch {
    return ''
  }
}

/** Query/body value for session list + select. Undefined when unset. */
export function folderRequestValue(agentId: string): string | undefined {
  const folder = loadAgentFolder(agentId)
  return folder || undefined
}

/** Chat WS params so cli_agent uses Folder as cwd. */
export function chatFolderParams(agentId: string): { folder: string } | undefined {
  const folder = folderRequestValue(agentId)
  return folder ? { folder } : undefined
}

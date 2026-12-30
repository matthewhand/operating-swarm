import { sessionLabel } from './selectedSessionLabel'

type Row = {
  id: string
  title: string
  snippet?: string
  folder?: string
  cwd?: string
  workspace?: { state: string; path?: string }
}

// Provider metadata is for display only. It must never become a launch override.
export function sessionPath(row: Row): string {
  const path = row.workspace
    ? (row.workspace.state === 'ready' ? row.workspace.path : '')
    : row.cwd || row.folder
  return path && /^(?:\/|[A-Za-z]:[\\/])/.test(path) && !/[\r\n\0]/.test(path) ? path : ''
}

export function sessionGroup(row: Row, folder: string): number {
  const path = sessionPath(row)
  return !path ? 2 : path === folder ? 0 : 1
}

export function sessionDisplay(row: Row) {
  const label = sessionLabel(row)
  const title = label.length > 88 ? label.slice(0, 87).trimEnd() + '…' : label || 'Untitled session'
  const snippet = row.snippet?.trim().replace(/\s+/g, ' ') || ''
  const duplicate = label.startsWith(snippet) || snippet.startsWith(label)
  return { title, snippet: duplicate ? '' : snippet, path: sessionPath(row) }
}

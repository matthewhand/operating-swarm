import { useSyncExternalStore } from 'react'

export const isOpaqueLabel = (label: string) =>
  /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|w[A-Za-z0-9]+:p[A-Za-z0-9]+|run_\S+|[0-9A-HJKMNP-TV-Z]{26})$/i.test(label.trim())

type Metadata = { title?: unknown; description?: unknown; snippet?: unknown; memberId?: string; id?: string }
type Thread = { session_title?: string; session_missing?: boolean; messages: readonly unknown[] }

export const apiSessionKey = (agent: string, session: string) =>
  agent && session ? JSON.stringify(['api', agent, session]) : ''
export const remoteKey = (remote: string, session: string) =>
  remote && session ? JSON.stringify(['remote', remote, session]) : ''
export const cliKey = (agent: string, provider: string, session: string) =>
  agent && provider && session ? JSON.stringify(['cli', agent, provider, session]) : ''

// Routing identities stay opaque. Never borrow another thread's activity.
export function sessionLabel(row: Metadata): string {
  for (const value of [row.title, row.description, row.snippet]) {
    if (typeof value !== 'string') continue
    const label = value.trim().replace(/\s+/g, ' ')
    if (!label || label === row.memberId || label === row.id ||
        /^(?:New session|Session \d+|Empty session(?: .*)?)$/i.test(label) || isOpaqueLabel(label)) continue
    return label.slice(0, 120)
  }
  return ''
}

const labels = new Map<string, { text:string; titled:boolean }>()
const listeners = new Set<() => void>()
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function readSessionLabel(key: string): string {
  return labels.get(key)?.text ?? ''
}

export function useSessionLabel(key: string) {
  return useSyncExternalStore(subscribe, () => readSessionLabel(key), () => '')
}

export function rememberSession(key: string, row: Metadata) {
  if (!key) return
  const label = sessionLabel(row)
  const titled = Boolean(sessionLabel({ ...row, snippet: undefined }))
  if (labels.get(key)?.text === label && labels.get(key)?.titled === titled) return
  labels.delete(key)
  if (label) labels.set(key, {text:label, titled})
  if (labels.size > 64) labels.delete(labels.keys().next().value!)
  listeners.forEach(notify => notify())
}

export function hydrateSessionLabel(key: string, session: string, thread: Thread) {
  if (!key) return
  if (thread.session_missing) return rememberSession(key, {})
  // A picker title is authoritative over a later hydrate's generic preview.
  if (labels.get(key)?.titled) return
  const last = [...thread.messages].reverse().find((item): item is {content:string} =>
    !!item && typeof item === 'object' && 'content' in item && 'role' in item && ['user','assistant'].includes(String(item.role)) &&
    typeof item.content === 'string' && !!item.content.trim())
  rememberSession(key, { id: session, title: thread.session_title, snippet: last?.content })
}

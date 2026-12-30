/** Account-bound rail preview cache. An unverified owner gets no cache. */
import { AUTH_ERROR_EVENT, fetchAsOwner, API_TOKEN_STORAGE_KEY } from './api/client'

export const AGENT_CHAT_SESSIONS_KEY = 'swarm_agent_chat_sessions'
export const AGENT_CHAT_SESSIONS_EVENT = 'swarm:agent-chat-sessions'
const OWNER_MARKER = 'swarm:rail-preview-owner-v2'
// Keep transcript previews in this verified document only. Legacy entries are ignored.
let preview: string | null = null
let scope: string | null = null
let documentOwner: string | null = null
let revoked = false
let checking: Promise<void> | null = null
let generation = 0
let listening = false
const listeners = new Set<() => void>()

export function getRailPreviewScope(): string | null { return scope }
export function isRailPreviewOwnerRevoked(): boolean { return revoked }
export function subscribeRailPreviewScope(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(next: string | null, changedOwner = false): void {
  if (scope === next && !changedOwner) return
  scope = next
  for (const listener of listeners) listener()
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AGENT_CHAT_SESSIONS_EVENT))
}
function invalidate(permanently = false): void {
  generation++
  checking = null
  if (permanently) {
    revoked = true
    preview = null
  }
  publish(null, permanently)
}
function verifiedOwner(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const row = value as {guest?: unknown; rail_cache_scope?: unknown}
  return row.guest === false && typeof row.rail_cache_scope === 'string'
    && /^[a-f0-9]{40,64}$/.test(row.rail_cache_scope) ? row.rail_cache_scope : null
}

/** Fresh session proof; don't reuse the cached preferences GET or trust disk.
 * A document that changes owner cannot be repurposed to write the new cache:
 * its in-memory conversation state may still belong to the previous owner.
 */
export function refreshRailPreviewScope(): Promise<void> {
  if (revoked) return Promise.resolve()
  if (checking) return checking
  publish(null)
  const attempt = ++generation
  const request = (async () => {
    let next: string | null = null
    let signedOut = false
    try {
      const response = await fetchAsOwner('/v1/preferences/', { cache: 'no-store' })
      if (response.ok) {
        const prefs = await response.json()
        next = verifiedOwner(prefs)
        signedOut = prefs?.guest === true
      } else {
        signedOut = response.status === 401
      }
    } catch { /* offline or signed out: authoritative server rail only */ }
    if (attempt !== generation || revoked) return
    if (!next || (documentOwner && documentOwner !== next)) {
      if (documentOwner && (signedOut || (next && next !== documentOwner))) invalidate(true)
      publish(null)
      return
    }
    documentOwner = next
    try {
      // Cross-tab revocation hint only; never proof of identity.
      localStorage.setItem(OWNER_MARKER, next)
    } catch { /* storage unavailable */ }
    publish(next)
  })()
  checking = request
  void request.finally(() => { if (checking === request) checking = null })
  return request
}
export function ensureRailPreviewScope(): void {
  if (typeof window === 'undefined') return
  if (!listening) {
    listening = true
    window.addEventListener(AUTH_ERROR_EVENT, event => {
      if ((event as CustomEvent<{ status?: number }>).detail?.status === 401) invalidate(true)
    })
    window.addEventListener('storage', event => {
      if (event.key === null || event.key === API_TOKEN_STORAGE_KEY) {
        invalidate(true)
      } else if (event.key === OWNER_MARKER && event.newValue !== documentOwner) {
        if (documentOwner !== null) invalidate(true)
        else {
          // Even before the first successful proof, an earlier request can be stale.
          invalidate()
          void refreshRailPreviewScope()
        }
      }
    })
    window.addEventListener('focus', () => { void refreshRailPreviewScope() })
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') invalidate()
      else void refreshRailPreviewScope()
    })
  }
  if (!scope) void refreshRailPreviewScope()
}
export function ownsRailPreview(owner: unknown): boolean {
  return typeof owner === 'string' && scope !== null && owner === scope && !revoked
}

export function readRailPreviewCache(expected = scope): string | null {
  return ownsRailPreview(expected) ? preview : null
}
export function writeRailPreviewCache(raw: string, expected = scope): boolean {
  if (!ownsRailPreview(expected)) return false
  preview = raw
  return true
}
/** Test fixture: a new document with independent owner proof. */
export function __resetRailPreviewScopeForTests(verified: string | null = null): void {
  generation++
  checking = null
  revoked = false
  preview = null
  scope = verified
  documentOwner = verified
}

/**
 * #1331 + #2475 — durable chat composer drafts.
 *
 * A draft typed into a chat message box survives browser refresh, navigation,
 * and switching agents or threads. The authoritative copy is this browser's
 * localStorage. Unsent text is not written to server preferences, logs, or
 * telemetry unless the operator has opted in (`os.syncDraftsToServer`, or
 * `values.sync_message_drafts` on the preferences row).
 *
 * Stored value is the composer text only. Reply quotes and attachment ids
 * stay in component state, and file bytes are never written. The
 * summary-regeneration steer field is not a message composer.
 *
 * A legacy slot keyed only by agent id is claimed by the first chat
 * conversation that opens it. A room composer does not claim that slot.
 * Conversation id and agent id are joined with a unit separator because both
 * can contain colons (`room:<id>`, `remote:<id>`, `team:<id>`).
 *
 * An account change archives the previous principal's map under its own
 * localStorage key and shows the next principal's map. A shared browser
 * therefore does not display the previous account's unsent text, and the
 * same account gets its text back on return.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { DEFAULT_AGENT_ID } from '../../lib/agentChat'
import { fetchUserPrefs, saveUserPrefs } from '../../lib/userPrefs'

export const AGENT_DRAFTS_STORAGE_KEY = 'os.agentMessageDrafts'
export const AGENT_DRAFTS_INITIALIZED_KEY = 'os.agentMessageDraftsInitialized'
export const AGENT_DRAFTS_SYNC_ENABLED_KEY = 'os.syncDraftsToServer'
export const AGENT_DRAFTS_PRINCIPAL_KEY = 'os.agentMessageDraftsPrincipal'
export const AGENT_DRAFTS_SEEDED_KEY = 'os.agentMessageDraftsSeeded'
export const AGENT_DRAFTS_PREF_KEY = 'message_drafts'
/** Joins conversation id and agent id. Neither id is a safe colon delimiter. */
export const DRAFT_KEY_SEPARATOR = '\u001f'
const DRAFT_ARCHIVE_PREFIX = 'os.agentMessageDrafts.for.'
/** Debounce window for opt-in prefs-bag mirror (localStorage is written eagerly). */
export const AGENT_DRAFTS_PREFS_SYNC_MS = 800

export type AgentDraftMap = Record<string, string>

export function normalizeDraftAgentId(agentId: string | null | undefined): string {
  const id = (agentId ?? '').trim()
  return id || DEFAULT_AGENT_ID
}

export function buildDraftKey(
  agentId: string | null | undefined,
  conversationId?: string | null,
): string {
  const normAgent = normalizeDraftAgentId(agentId)
  const normConv = (conversationId ?? '').trim()
  return normConv ? `${normConv}${DRAFT_KEY_SEPARATOR}${normAgent}` : normAgent
}

export function isDraftsSyncEnabled(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(AGENT_DRAFTS_SYNC_ENABLED_KEY) === 'true'
  } catch {
    return false
  }
}

export function setDraftsSyncEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return
  try {
    if (enabled) {
      window.localStorage.setItem(AGENT_DRAFTS_SYNC_ENABLED_KEY, 'true')
    } else {
      window.localStorage.removeItem(AGENT_DRAFTS_SYNC_ENABLED_KEY)
    }
  } catch {
    /* storage error */
  }
}

export function isDraftsInitialized(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return (
      window.localStorage.getItem(AGENT_DRAFTS_INITIALIZED_KEY) === 'true' ||
      window.localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) !== null
    )
  } catch {
    return false
  }
}

function parseDraftMap(raw: unknown): AgentDraftMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: AgentDraftMap = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue
    const trimmed = (key ?? '').trim()
    if (!trimmed) continue
    out[trimmed] = value
  }
  return out
}

function parseStoredJson(raw: string | null): AgentDraftMap {
  if (!raw) return {}
  try {
    return parseDraftMap(JSON.parse(raw))
  } catch {
    return {}
  }
}

function sameDraftMap(a: AgentDraftMap, b: AgentDraftMap): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((key) => a[key] === b[key])
}

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* private mode / quota */
  }
}

function safeRemove(key: string): void {
  try {
    window.localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

function readStoredDrafts(): AgentDraftMap {
  if (typeof window === 'undefined') return {}
  return parseStoredJson(safeGet(AGENT_DRAFTS_STORAGE_KEY))
}

let _drafts: AgentDraftMap = readStoredDrafts()
// useSyncExternalStore requires a stable snapshot reference between writes.
let _snapshot: AgentDraftMap = _drafts
const _listeners = new Set<() => void>()

function emit(): void {
  for (const listener of _listeners) listener()
}

function writeLocal(map: AgentDraftMap): void {
  if (typeof window === 'undefined') return
  safeSet(AGENT_DRAFTS_STORAGE_KEY, JSON.stringify(map))
  safeSet(AGENT_DRAFTS_INITIALIZED_KEY, 'true')
}

let _prefsTimer: number | null = null

function schedulePrefsSync(): void {
  if (typeof window === 'undefined') return
  if (!isDraftsSyncEnabled()) return
  if (_prefsTimer !== null) window.clearTimeout(_prefsTimer)
  _prefsTimer = window.setTimeout(() => {
    _prefsTimer = null
    const payload = { ..._drafts }
    void saveUserPrefs({ values: { [AGENT_DRAFTS_PREF_KEY]: payload } }).catch(() => {
      /* best-effort: localStorage is the session source of truth */
    })
  }, AGENT_DRAFTS_PREFS_SYNC_MS)
}

function commit(next: AgentDraftMap, opts: { syncPrefs?: boolean } = {}): void {
  _drafts = next
  _snapshot = next
  writeLocal(next)
  emit()
  if (opts.syncPrefs !== false && isDraftsSyncEnabled()) schedulePrefsSync()
}

function replaceActiveDrafts(next: AgentDraftMap): void {
  _drafts = next
  _snapshot = next
  writeLocal(next)
  emit()
}

function archiveStorageKey(principal: string): string {
  return `${DRAFT_ARCHIVE_PREFIX}${encodeURIComponent(principal)}`
}

function readArchive(principal: string): AgentDraftMap {
  return parseStoredJson(safeGet(archiveStorageKey(principal)))
}

function writeArchive(principal: string, map: AgentDraftMap): void {
  safeSet(archiveStorageKey(principal), JSON.stringify(map))
}

function clearArchivedDrafts(): void {
  if (typeof window === 'undefined') return
  try {
    const keys: string[] = []
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i)
      if (key && key.startsWith(DRAFT_ARCHIVE_PREFIX)) keys.push(key)
    }
    for (const key of keys) window.localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
  safeRemove(AGENT_DRAFTS_SEEDED_KEY)
}

function readSeededPrincipals(): Set<string> {
  const raw = safeGet(AGENT_DRAFTS_SEEDED_KEY)
  if (!raw) return new Set()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Set()
    return new Set(Object.keys(parsed as Record<string, unknown>))
  } catch {
    return new Set()
  }
}

function markPrincipalSeeded(principal: string): void {
  const seeded = readSeededPrincipals()
  seeded.add(principal)
  const out: Record<string, true> = {}
  for (const id of seeded) out[id] = true
  safeSet(AGENT_DRAFTS_SEEDED_KEY, JSON.stringify(out))
}

// Another tab's full-map write is merged. A deletion of the same text is
// accepted, so a submitted draft cannot come back from a stale tab. Text this
// tab has changed since that snapshot is kept. The listener does not write
// back unless it kept a local key the other tab had dropped, and a second
// pass then sees the same map.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== AGENT_DRAFTS_STORAGE_KEY) return
    const incoming = parseStoredJson(event.newValue)
    const previous = parseStoredJson(event.oldValue)
    const next: AgentDraftMap = { ...incoming }
    for (const [key, value] of Object.entries(_drafts)) {
      if (key in incoming) continue
      const removed = previous[key]
      if (removed === undefined || value !== removed) next[key] = value
    }
    if (sameDraftMap(next, _drafts)) return
    _drafts = next
    _snapshot = next
    if (_seatHandoff && !sourceStillHoldsHandoff(_seatHandoff, _drafts)) {
      _seatHandoff = null
    }
    if (!sameDraftMap(next, incoming)) writeLocal(next)
    emit()
  })
}

function readCurrentPrincipal(): string {
  return (safeGet(AGENT_DRAFTS_PRINCIPAL_KEY) ?? '').trim()
}

function sourceStillHoldsHandoff(
  handoff: { fromAgent: string; fromConversationId: string; text: string },
  draftsMap: AgentDraftMap = _drafts,
): boolean {
  if (
    handoff.fromConversationId &&
    draftsMap[buildDraftKey(handoff.fromAgent, handoff.fromConversationId)] === handoff.text
  ) {
    return true
  }
  return draftsMap[handoff.fromAgent] === handoff.text
}

export function setDraftPrincipal(principal: string | null | undefined): void {
  if (typeof window === 'undefined') return
  const norm = (principal ?? '').trim()
  if (!norm) return
  try {
    const stored = window.localStorage.getItem(AGENT_DRAFTS_PRINCIPAL_KEY)
    if (stored && stored !== norm) {
      // Keep the previous account's unsent text out of the active map, and
      // put it back when that account is signed in again.
      _seatHandoff = null
      writeArchive(stored, _drafts)
      replaceActiveDrafts(readArchive(norm))
    }
    window.localStorage.setItem(AGENT_DRAFTS_PRINCIPAL_KEY, norm)
    if (stored !== norm) emit()
  } catch {
    /* ignore storage errors */
  }
}

export function useDraftPrincipal(): string {
  return useSyncExternalStore(subscribeAgentDrafts, readCurrentPrincipal, readCurrentPrincipal)
}

export function getAgentDraftMap(): AgentDraftMap {
  return _snapshot
}

export function getAgentDraft(
  agentId: string | null | undefined,
  conversationId?: string | null,
): string {
  return _snapshot[buildDraftKey(agentId, conversationId)] ?? ''
}

/** Persist one draft slot. An empty value deletes that slot's key. */
export function setAgentDraft(
  agentId: string | null | undefined,
  value: string,
  conversationId?: string | null,
): void {
  const key = buildDraftKey(agentId, conversationId)
  const current = _drafts[key] ?? ''
  if (current === value) return
  const next = { ..._drafts }
  if (value === '') delete next[key]
  else next[key] = value
  if (_seatHandoff && !sourceStillHoldsHandoff(_seatHandoff, next)) {
    _seatHandoff = null
  }
  commit(next)
}

/** Remove draft key on explicit discard. */
export function clearAgentDraft(
  agentId: string | null | undefined,
  conversationId?: string | null,
): void {
  setAgentDraft(agentId, '', conversationId)
}

/** Clear the active map and any principal archives. */
export function clearAllDrafts(): void {
  _seatHandoff = null
  clearArchivedDrafts()
  commit({}, { syncPrefs: false })
}

/**
 * Carry text from one agent slot to another in the same conversation when
 * the destination is still empty. Used when a room box was typed before a
 * member id existed. A destination that already has text is left alone.
 */
export function moveDraftIfEmpty(
  fromAgent: string | null | undefined,
  toAgent: string | null | undefined,
  conversationId?: string | null,
): void {
  const from = normalizeDraftAgentId(fromAgent)
  const to = normalizeDraftAgentId(toAgent)
  if (from === to) return
  if (getAgentDraft(to, conversationId)) return
  const source = getAgentDraft(from, conversationId)
  if (!source) return
  setAgentDraft(to, source, conversationId)
  clearAgentDraft(from, conversationId)
}

/**
 * Text carried between seats, waiting for the destination composer to know
 * which conversation it is on.
 *
 * The destination's conversation id is not known at the moment of the pick: for
 * a remote it is derived only after the seat resolves, and the first render
 * after navigation can still hold the SOURCE conversation's id. Writing the
 * carried text under that id is how it vanished — the destination then settled
 * on its own id and read an empty slot. So the text is held here, in memory,
 * and materialised into whichever conversation key the destination composer is
 * actually on, until the operator edits or sends it.
 */
let _seatHandoff: {
  fromAgent: string
  fromConversationId: string
  agentId: string
  text: string
  principal: string
} | null = null

/** Text waiting to be shown by this agent's composer, if any. */
export function getPendingSeatDraft(agentId: string | null | undefined): string {
  const id = normalizeDraftAgentId(agentId)
  if (!_seatHandoff || _seatHandoff.agentId !== id) return ''
  if (_seatHandoff.principal && _seatHandoff.principal !== readCurrentPrincipal()) return ''
  if (!sourceStillHoldsHandoff(_seatHandoff)) {
    _seatHandoff = null
    return ''
  }
  return _seatHandoff.text
}

/** Consume a pending seat handoff once settled, clearing source only if still unchanged. */
function consumeSeatHandoff(
  targetAgent: string | null | undefined,
  targetConversationId: string | null | undefined,
  options: { writeDestination: boolean },
): void {
  const to = normalizeDraftAgentId(targetAgent)
  if (!_seatHandoff || _seatHandoff.agentId !== to) return
  if (
    (_seatHandoff.principal && _seatHandoff.principal !== readCurrentPrincipal()) ||
    !sourceStillHoldsHandoff(_seatHandoff)
  ) {
    _seatHandoff = null
    emit()
    return
  }
  const normConv = (targetConversationId ?? '').trim()
  if (
    options.writeDestination &&
    _seatHandoff.fromConversationId &&
    normConv === _seatHandoff.fromConversationId
  ) {
    // Still rendering the source conversation id before the destination settles.
    return
  }
  const handoff = _seatHandoff
  _seatHandoff = null
  if (options.writeDestination && getAgentDraft(to, targetConversationId)) {
    emit()
    return
  }
  const next = { ..._drafts }
  let changed = false
  const clearSourceIfUnchanged = (conv?: string) => {
    const srcKey = buildDraftKey(handoff.fromAgent, conv)
    if (next[srcKey] === handoff.text) {
      delete next[srcKey]
      changed = true
    }
  }
  if (handoff.fromConversationId) clearSourceIfUnchanged(handoff.fromConversationId)
  clearSourceIfUnchanged()
  if (options.writeDestination) {
    const destKey = buildDraftKey(to, targetConversationId)
    next[destKey] = handoff.text
    changed = true
  }
  if (changed) commit(next)
  else emit()
}

/**
 * Carry unsent text from the seat being left to the seat being entered.
 *
 * Destination text always wins: if ANY slot for the destination agent already
 * holds text — the conversation it is about to open, or a bare draft typed
 * before a conversation existed — nothing is moved and the source is left where
 * it was. Source text stays persisted until the destination claims or edits.
 */
export function carryDraftToSeat(
  fromAgent: string | null | undefined,
  fromConversationId: string | null | undefined,
  toAgent: string | null | undefined,
): void {
  const from = normalizeDraftAgentId(fromAgent)
  const to = normalizeDraftAgentId(toAgent)
  if (from === to) return
  const source = getAgentDraft(from, fromConversationId) || getAgentDraft(from)
  if (!source) return
  const destinationHasText = Object.entries(_drafts).some(([key, value]) => {
    if (!value) return false
    const separator = key.lastIndexOf(DRAFT_KEY_SEPARATOR)
    const agentId = separator >= 0 ? key.slice(separator + 1) : key
    return agentId === to
  })
  if (destinationHasText) return
  _seatHandoff = {
    fromAgent: from,
    fromConversationId: (fromConversationId ?? '').trim(),
    agentId: to,
    text: source,
    principal: readCurrentPrincipal(),
  }
  emit()
}

/**
 * Remove only the submitted draft on an accepted send or queue handoff.
 * The current slot must still equal that exact text, so newer typing is kept.
 * An opted-in server mirror is updated too; otherwise a later empty browser
 * would seed the message that was already accepted.
 */
export function removeSubmittedDraft(
  agentId: string | null | undefined,
  submittedText: string,
  conversationId?: string | null,
): boolean {
  consumeSeatHandoff(agentId, conversationId, { writeDestination: false })
  const key = buildDraftKey(agentId, conversationId)
  const current = _drafts[key]
  if (current === undefined || current === '') return true
  if (current !== submittedText) return false
  const next = { ..._drafts }
  delete next[key]
  if (_seatHandoff && !sourceStillHoldsHandoff(_seatHandoff, next)) {
    _seatHandoff = null
  }
  commit(next)
  return true
}

export function subscribeAgentDrafts(listener: () => void): () => void {
  _listeners.add(listener)
  return () => {
    _listeners.delete(listener)
  }
}

let _hydrateStarted = false

function markInitialized(): void {
  safeSet(AGENT_DRAFTS_INITIALIZED_KEY, 'true')
}

/**
 * One-shot read of the signed-in principal and, when this principal has
 * never been seeded here, of historical `message_drafts`. Local text wins.
 * A browser that already has a draft store does not take the server bag
 * again for the same principal, so a submitted draft cannot return from a
 * stale preference row.
 */
function hydrateDraftsFromPrefs(): void {
  if (_hydrateStarted) return
  _hydrateStarted = true
  if (typeof window === 'undefined') return
  const wasInitialized = isDraftsInitialized()
  void fetchUserPrefs()
    .then((prefs) => {
      if (!prefs) {
        markInitialized()
        return
      }
      const nextPrincipal = (prefs.principal ?? '').trim()
      const storedPrincipal = (safeGet(AGENT_DRAFTS_PRINCIPAL_KEY) ?? '').trim()
      const principalChanged = Boolean(
        storedPrincipal && nextPrincipal && storedPrincipal !== nextPrincipal,
      )
      if (nextPrincipal) setDraftPrincipal(nextPrincipal)
      if (prefs.values?.sync_message_drafts === true) {
        setDraftsSyncEnabled(true)
      } else if (principalChanged) {
        setDraftsSyncEnabled(false)
      }
      const seeded = nextPrincipal ? readSeededPrincipals().has(nextPrincipal) : false
      const shouldSeed = Boolean(nextPrincipal) && !seeded && (!wasInitialized || principalChanged)
      if (shouldSeed) {
        const seed = parseDraftMap(prefs.values?.[AGENT_DRAFTS_PREF_KEY])
        if (Object.keys(seed).length > 0) {
          commit({ ...seed, ..._drafts }, { syncPrefs: false })
        }
      }
      if (nextPrincipal) markPrincipalSeeded(nextPrincipal)
      markInitialized()
    })
    .catch(() => {
      /* offline: localStorage remains authoritative */
    })
}

/** Subscribe to the whole per-agent map (used to keep one input per agent). */
export function useAllAgentDrafts(): AgentDraftMap {
  useEffect(() => {
    hydrateDraftsFromPrefs()
  }, [])
  return useSyncExternalStore(subscribeAgentDrafts, getAgentDraftMap, getAgentDraftMap)
}

export type PerAgentDraftSetter = (value: string | ((prev: string) => string)) => void

/**
 * Claim a pre-conversation agent slot into this conversation once.
 * Later conversations do not inherit it. Callers that pass
 * `adoptLegacy: false` (room boxes) leave the bare slot where it is.
 */
export function adoptLegacyBareDraft(
  agentId: string | null | undefined,
  conversationId?: string | null,
): void {
  const conv = (conversationId ?? '').trim()
  if (!conv) return
  const scoped = buildDraftKey(agentId, conv)
  const bare = normalizeDraftAgentId(agentId)
  if (!(bare in _drafts) || scoped in _drafts) return
  const next = { ..._drafts, [scoped]: _drafts[bare] }
  delete next[bare]
  commit(next, { syncPrefs: false })
}

/**
 * Read/write the active composer draft, optionally scoped by conversationId.
 * `adoptLegacy` defaults to true. Room composers turn it off so they do not
 * take a single-agent chat draft.
 */
export function usePerAgentDraft(
  agentId: string | null | undefined,
  conversationId?: string | null,
  options?: { adoptLegacy?: boolean },
): [string, PerAgentDraftSetter] {
  const adoptLegacy = options?.adoptLegacy !== false
  const key = buildDraftKey(agentId, conversationId)
  const drafts = useSyncExternalStore(subscribeAgentDrafts, getAgentDraftMap, getAgentDraftMap)
  const handoff = adoptLegacy ? getPendingSeatDraft(agentId) : ''
  useEffect(() => {
    hydrateDraftsFromPrefs()
  }, [])
  useLayoutEffect(() => {
    if (!adoptLegacy) return
    adoptLegacyBareDraft(agentId, conversationId)
  }, [adoptLegacy, agentId, conversationId])
  // Materialise carried text into the conversation this composer has actually
  // settled on and consume the handoff once. Source stays persisted until this
  // claim or an edit/submit occurs, so interrupted navigation never drops text.
  useLayoutEffect(() => {
    if (!adoptLegacy || !handoff) return
    consumeSeatHandoff(agentId, conversationId, { writeDestination: true })
  }, [adoptLegacy, handoff, agentId, conversationId])
  const keyRef = useRef({ agentId, conversationId })
  keyRef.current = { agentId, conversationId }
  const setValue = useCallback<PerAgentDraftSetter>((next) => {
    const { agentId: targetAgent, conversationId: targetConv } = keyRef.current
    const pendingText = getPendingSeatDraft(targetAgent)
    consumeSeatHandoff(targetAgent, targetConv, { writeDestination: false })
    const currentVal = getAgentDraft(targetAgent, targetConv) || pendingText
    const resolved = typeof next === 'function' ? next(currentVal) : next
    setAgentDraft(targetAgent, resolved, targetConv)
  }, [])
  return [drafts[key] ?? handoff, setValue]
}

/** Test isolation only: drop the module store back to a clean slate. */
export function __resetAgentDraftsForTests(): void {
  if (_prefsTimer !== null) {
    clearTimeout(_prefsTimer)
    _prefsTimer = null
  }
  _drafts = {}
  _snapshot = _drafts
  _seatHandoff = null
  _hydrateStarted = false
  if (typeof window !== 'undefined') {
    clearArchivedDrafts()
    safeRemove(AGENT_DRAFTS_STORAGE_KEY)
    safeRemove(AGENT_DRAFTS_INITIALIZED_KEY)
    safeRemove(AGENT_DRAFTS_SYNC_ENABLED_KEY)
    safeRemove(AGENT_DRAFTS_PRINCIPAL_KEY)
  }
  emit()
}

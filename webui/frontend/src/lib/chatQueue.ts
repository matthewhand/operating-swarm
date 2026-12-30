/**
 * REQ-90 / #447 — queued composer sends while a generation is in flight.
 *
 * Queued rows live in localStorage with the conversation id (not Neon, not
 * the model-turn store) so a refresh still shows them. Drain is oldest-first
 * and skips a row whose editor is focused or dirty.
 */

import { ALL_MEMBERS_TARGET, singleAddressedMember, splitMemberTarget, teamThreadId, type TeamRoster } from './teamRosters'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { trimOutboundChatText } from './voiceNotes'

export const QUEUED_SENDS_KEY = 'swarm_queued_sends'
export const SUGGESTION_CHIP_EVENT = 'swarm:suggestion-chip'

export const QUEUED_PANE_MAX_HEIGHT_CLASS = 'max-h-[33%]'
export const QUEUED_PANE_MAX_HEIGHT_STYLE = '33.333%'

export interface QueuedSendAttachment {
  id: string
  name: string
}

export interface RemoteModelSnapshot {
  scope: string
  id: string
}

import type { ReplyRequest } from './replyLinks'

export interface QueuedSendRow {
  replyTo?: ReplyRequest
  /** A refused first send stays on this device until explicitly promoted. */
  manualOnly?: boolean
  remoteModel?: RemoteModelSnapshot
  apiRoute?: string
  cliRoute?: string
  id: string
  text: string
  createdAt: number
  /** Team members share a conversation, but a queued send belongs to one selection. */
  teamTarget?: string
  attachments?: QueuedSendAttachment[]
}

// A missing roster, a stale deep link or an uninitialised picker must never
// turn a targeted message into a broadcast.
export function teamQueueTargetReady(
  team: TeamRoster | null,
  picker: string,
  route: string | undefined,
): boolean {
  if (!team?.members.length || picker !== route) return false
  if (picker === ALL_MEMBERS_TARGET) return true
  const ids = splitMemberTarget(picker)
  return ids.length > 0 && ids.join(',') === picker &&
    ids.every((id) => team.members.some((member) => member.id === id))
}

export type QueuedSendMap = Record<string, QueuedSendRow[]>

export function newQueuedSendId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `queued-${crypto.randomUUID()}`
  }
  return `queued-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function isQueuedSendRow(value: unknown): value is QueuedSendRow {
  if (!value || typeof value !== 'object') return false
  const row = value as QueuedSendRow
  return (
    typeof row.id === 'string' &&
    row.id.length > 0 &&
    typeof row.text === 'string' &&
    typeof row.createdAt === 'number' &&
    Number.isFinite(row.createdAt)
  )
}

export function loadQueuedSendsMap(): QueuedSendMap {
  try {
    const raw = localStorage.getItem(QUEUED_SENDS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: QueuedSendMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !Array.isArray(value)) continue
      const rows = value.filter(isQueuedSendRow).map((row) => {
        const attachments = Array.isArray(row.attachments) ? row.attachments.filter(
          (attachment) => Boolean(attachment) &&
            typeof attachment.id === 'string' && attachment.id.length > 0 &&
            typeof attachment.name === 'string',
        ) : []
        return { id: row.id, text: row.text, createdAt: row.createdAt,
          ...(row.replyTo !== undefined ? { replyTo: row.replyTo || { conversation: '', parent: '', version: '' } } : {}),
          ...(row.manualOnly === true ? { manualOnly: true } : {}),
          ...(typeof row.teamTarget === 'string' && row.teamTarget ? { teamTarget: row.teamTarget } : {}),
          // A corrupted selection stays held instead of becoming a default send.
          ...(row.apiRoute !== undefined ? { apiRoute: typeof row.apiRoute === 'string' ? row.apiRoute : '' } : {}),
          ...(typeof row.cliRoute === 'string' ? { cliRoute: row.cliRoute } : {}),
          ...(row.remoteModel !== undefined ? { remoteModel:
            typeof row.remoteModel?.scope === 'string' && typeof row.remoteModel?.id === 'string'
              ? row.remoteModel : { scope: '', id: '' } } : {}),
          ...(attachments.length ? { attachments } : {}) }
      })
      if (rows.length) out[key] = rows
    }
    return out
  } catch {
    return {}
  }
}

export function saveQueuedSendsMap(map: QueuedSendMap): void {
  try {
    localStorage.setItem(QUEUED_SENDS_KEY, JSON.stringify(map))
  } catch {
    /* persistence is best-effort */
  }
}

export function loadQueuedSends(conversationId: string): QueuedSendRow[] {
  const id = conversationId.trim()
  if (!id) return []
  return loadQueuedSendsMap()[id] ?? []
}

export function remoteQueueId(remoteId: string, sessionId: string): string {
  return `remote-queue:${JSON.stringify([remoteId.trim(), sessionId.trim()])}`
}

// Match the sender's team-first precedence even when an old deep link
// still names a remote. A local session id is otherwise opaque and may
// literally equal a reserved team or remote storage key.
export function queueStorageId(conversation: string, team: string, remote: string, session: string): string {
  if (team) return teamThreadId(team)
  if (remote) return remoteQueueId(remote, session)
  return /^(team-|remote-|local-queue:)/.test(conversation.trim())
    ? `local-queue:${JSON.stringify(conversation)}`
    : conversation
}

/** A shared team bookend cannot distinguish a subset from a broadcast.
 * Only a member lock identifies exactly which recipient can be stopped. */
export function canInterruptQueueTurn(team: string, target: string, agent: string): boolean {
  if (!team) return true
  const member = singleAddressedMember(target)
  // The server joins the blueprint and member with '#'. A second
  // separator makes the lock ambiguous (ops#alpha must not match alpha).
  const separator = agent.indexOf('#')
  return Boolean(member && !member.includes('#') && separator >= 0 && agent.slice(separator + 1) === member)
}

export interface SavedRemoteQueueEntry {
  sourceKey: string
  destinationConfirmed: false
  rows: QueuedSendRow[]
}

export function savedRemoteQueueEntries(
  remoteId: string,
  sessionId: string,
): SavedRemoteQueueEntry[] {
  const id = remoteId.trim()
  if (!id) return []
  const map = loadQueuedSendsMap()
  const visibleUnboundKey = remoteQueueId(id, '')
  const entries: SavedRemoteQueueEntry[] = []
  for (const [key, rows] of Object.entries(map)) {
    const isUnbound = key === visibleUnboundKey
    const isLegacy = key.startsWith('remote-') && !key.startsWith('remote-queue:')
    if (!rows.length || (!isUnbound && !isLegacy)) continue
    if (isUnbound && !sessionId.trim()) continue
    entries.push({ sourceKey: key, destinationConfirmed: false, rows })
  }
  return entries
}

export function clearAllQueuedSends(): void {
  try {
    localStorage.removeItem(QUEUED_SENDS_KEY)
  } catch {
    /* best-effort */
  }
}

export function saveQueuedSends(conversationId: string, rows: QueuedSendRow[]): void {
  const id = conversationId.trim()
  if (!id) return
  const all = loadQueuedSendsMap()
  if (rows.length === 0) delete all[id]
  else all[id] = rows
  saveQueuedSendsMap(all)
}

/** #223: drop every queued row for one conversation ("Clear all"). */
export function clearQueuedSends(conversationId: string): void {
  const id = conversationId.trim()
  if (!id) return
  const all = loadQueuedSendsMap()
  if (!all[id]) return
  delete all[id]
  saveQueuedSendsMap(all)
}

export function enqueueQueuedSend(
  rows: QueuedSendRow[],
  text: string,
  now = Date.now(),
  attachments?: QueuedSendAttachment[],
  teamTarget?: string,
  remoteModel?: RemoteModelSnapshot,
  replyTo?: ReplyRequest,
  apiRoute?: string,
  cliRoute?: string,
): QueuedSendRow[] {
  const trimmed = trimOutboundChatText(text)
  if (!trimmed) return rows
  return [
    ...rows,
    {
      id: newQueuedSendId(),
      text: trimmed,
      createdAt: now,
      ...(teamTarget ? { teamTarget } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(apiRoute ? { apiRoute } : {}),
      ...(cliRoute ? { cliRoute } : {}),
      ...(remoteModel ? { remoteModel } : {}),
      ...(attachments?.length ? { attachments } : {}),
    },
  ]
}

export function updateQueuedSend(
  rows: QueuedSendRow[],
  id: string,
  text: string,
): QueuedSendRow[] {
  return rows.map((row) => (row.id === id ? { ...row, text } : row))
}

export function removeQueuedSend(rows: QueuedSendRow[], id: string): QueuedSendRow[] {
  return rows.filter((row) => row.id !== id)
}

export function prependQueuedSend(rows: QueuedSendRow[], row: QueuedSendRow): QueuedSendRow[] {
  if (rows.some((existing) => existing.id === row.id)) return rows
  return [row, ...rows]
}

/** Oldest-first; skip ids whose editor is focused or dirty. */
export function nextDrainableQueuedSend(
  rows: QueuedSendRow[],
  holdIds: ReadonlySet<string> | readonly string[],
): QueuedSendRow | null {
  const held = holdIds instanceof Set ? holdIds : new Set(holdIds)
  for (const row of rows) {
    if (row.manualOnly || held.has(row.id)) continue
    if (!row.text.trim()) continue
    return row
  }
  return null
}

export function generationIsInFlight(
  messages: Array<{ streaming?: boolean }>,
  awaitingAssistant: boolean,
): boolean {
  return awaitingAssistant || messages.some((row) => row.streaming === true)
}

/**
 * #885: remote harnesses execute asynchronously — the #229 seat reset clears
 * `awaitingAssistant` before the first assistant frame starts streaming, and
 * the drain effect would fire in that gap, removing a queued row before its
 * pane ever renders. Remote seats therefore hold the drain gate from the
 * moment a turn is awaited until an actual streaming row appears. API and CLI
 * seats stream (or run locally) immediately and never need the hold.
 */
export function drainHoldUntilStreamStarts(seatKind: string): boolean {
  return seatKind === 'remote'
}

export function queuedPaneMaxHeightPx(transcriptHeight: number): number {
  if (!Number.isFinite(transcriptHeight) || transcriptHeight <= 0) return 0
  return Math.max(1, Math.round(transcriptHeight / 3))
}

/** #198: previews cap at this many chars; hover (title) reveals the full text. */
export const QUEUED_PREVIEW_MAX_CHARS = 80

/**
 * #198: single-line preview for a queued row — whitespace collapsed, capped
 * at 80 chars with an ellipsis. The pane styles the truncation with a fade;
 * the full text stays available via the row's hover title and the editor.
 */
export function queuedPreviewText(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= QUEUED_PREVIEW_MAX_CHARS) return singleLine
  return `${singleLine.slice(0, QUEUED_PREVIEW_MAX_CHARS)}…`
}

export function queuedPreviewIsTruncated(text: string): boolean {
  return text.replace(/\s+/g, ' ').trim().length > QUEUED_PREVIEW_MAX_CHARS
}

export function suggestionChipText(event: Event): string {
  const detail = (event as CustomEvent<{ text?: unknown }>).detail
  return typeof detail?.text === 'string' ? detail.text : ''
}

export function useQueuedSends(conversationId: string): {
  rows: QueuedSendRow[]
  enqueue: (text: string, attachments?: QueuedSendAttachment[], teamTarget?: string, remoteModel?: RemoteModelSnapshot, replyTo?: ReplyRequest, apiRoute?: string, cliRoute?: string) => void
  update: (id: string, text: string) => void
  remove: (id: string) => void
  /** #223: drop every queued row for this conversation. */
  clearAll: () => void
  restore: (row: QueuedSendRow) => void
  /** #1232: pull a row to the top of the queue so the drain sends it next. */
  moveToTop: (id: string) => void
  holdForManualRetry: () => void
} {
  const queueId = conversationId.trim()
  const [rows, setRows] = useState<QueuedSendRow[]>(() => loadQueuedSends(queueId))
  const [loadedQueueId, setLoadedQueueId] = useState(queueId)

  // Switch rows in the same render as their owner. A post-render load would
  // briefly expose the previous conversation's rows to persistence and drain.
  if (loadedQueueId !== queueId) {
    setLoadedQueueId(queueId)
    setRows(loadQueuedSends(queueId))
  }

  useEffect(() => {
    saveQueuedSends(queueId, rows)
  }, [queueId, rows])

  const enqueue = useCallback((text: string, attachments?: QueuedSendAttachment[], teamTarget?: string, remoteModel?: RemoteModelSnapshot, replyTo?: ReplyRequest, apiRoute?: string, cliRoute?: string) => {
    setRows((prev) => enqueueQueuedSend(prev, text, Date.now(), attachments, teamTarget, remoteModel, replyTo, apiRoute, cliRoute))
  }, [])

  const update = useCallback((id: string, text: string) => {
    setRows((prev) => updateQueuedSend(prev, id, text))
  }, [])

  const remove = useCallback((id: string) => {
    setRows((prev) => removeQueuedSend(prev, id))
  }, [])

  const clearAll = useCallback(() => {
    setRows(() => [])
    clearQueuedSends(queueId)
  }, [queueId])

  const restore = useCallback((row: QueuedSendRow) => {
    setRows((prev) => prependQueuedSend(prev, row))
  }, [])

  // #1232: out-of-order sends — promote the picked row to the head so the
  // drain effect (or the post-interrupt drain) sends that message first,
  // without dropping any other queued rows.
  const moveToTop = useCallback((id: string) => {
    setRows((prev) => {
      const picked = prev.find((row) => row.id === id)
      if (!picked) return prev
      return [picked, ...prev.filter((row) => row.id !== id)]
    })
  }, [])

  const holdForManualRetry = useCallback(() => {
    setRows((previous) => previous.some((row) => !row.manualOnly)
      ? previous.map((row) => row.manualOnly ? row : { ...row, manualOnly: true })
      : previous)
  }, [])

  return useMemo(
    () => ({ rows, enqueue, update, remove, clearAll, restore, moveToTop, holdForManualRetry }),
    [rows, enqueue, update, remove, clearAll, restore, moveToTop, holdForManualRetry],
  )
}

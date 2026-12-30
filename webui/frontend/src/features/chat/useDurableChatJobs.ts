import { newReceiptUuid } from '../../lib/nativeSendId'
import { buildIdentityBlocksDispatch, buildIdentityRemediation } from '../../lib/buildIdentityGate'
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchAsOwner, readApiJson, isAuthError, ApiError } from '../../lib/api/client'

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export interface ChatJob {
  id: string
  request_id: string
  conversation_id: string
  agent_id: string
  status: JobStatus
  cancel_requested: boolean
  output_text: string
  error: string
  /**
   * Seat kind the server ran, reported by the server rather than derived here
   * (durable-seat-kind-continuity). Optional on purpose: a server that does not
   * report it must still drive this panel, and a receipt that guessed its own
   * kind would be guessing the thing it reports.
   */
  kind?: string
  trigger?: 'background_tool_completion'
  /**
   * Per-kind receipt detail: `side_effect` ('none' | 'external'), `replay`, and
   * a roster's per-member rows. Optional for the same reason as `kind`.
   */
  detail?: Record<string, unknown>
}
export interface ChatJobInput {
  conversation_id: string
  agent_id: string
  model: string
  input: string
  params?: Record<string, unknown>
}
export interface BackgroundDraftAttempt {
  id: string
  owner: string
  cancel: () => Promise<void>
  committed: () => Promise<void>
}
export type ReserveBackgroundDraft = (input: ChatJobInput) => Promise<BackgroundDraftAttempt>

export const isActiveJob = (job: ChatJob) => job.status === 'queued' || job.status === 'running'
const PATH = '/v1/chat/jobs/'

/**
 * Canonical form of one request's intent, matching what the server fingerprints.
 *
 * The receipt is keyed by `request_id` and the request body is immutable, so the
 * only safe question is "is this the same request?". The server answers it by
 * hashing conversation/seat/model/input/params with sorted keys; comparing
 * anything less — input, seat and conversation alone — reuses a request id for a
 * request whose routing changed, and the server then refuses a retry the
 * operator was entitled to make. Key order is not a different request; a changed
 * value is, so keys are sorted and `undefined` is dropped exactly as
 * `JSON.stringify` drops it on the wire.
 */
function canonicalIntent(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalIntent).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalIntent(item)}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value) ?? 'null'
}

/** The identity a receipt may be retried under: everything but the request id. */
export const requestIntent = (input: ChatJobInput): string =>
  canonicalIntent({
    conversation_id: input.conversation_id,
    agent_id: input.agent_id,
    model: input.model,
    input: input.input,
    // `params` absent and `params: {}` are the same request server-side
    // (`data.get("params", {})`), so they must not force a second receipt.
    params: input.params ?? {},
  })

/**
 * Every request here is owner-scoped: a receipt belongs to the `ChatConversation`
 * the signed-in user owns, and `StaticTokenAuthentication` answers as
 * `AnonymousUser`. A browser with a saved bearer would therefore list and cancel
 * as the token principal and be refused for the account that is actually signed
 * in, so this resource asks for the session credential explicitly.
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetchAsOwner(path, init)
  return readApiJson<T>(path, response)
}
const post = <T,>(path: string, body: unknown, headers?: Record<string, string>) => request<T>(path, { headers, method: 'POST', body: JSON.stringify(body) })

/** Server discovery is authoritative: no transcript or credential is cached locally.
 * Hidden/unmounted pages stop polling, never cancel the accepted server task.
 */
export function useDurableChatJobs(
  conversationId: string, enabled: boolean, onTerminal: () => void, provisional = false, draftOwner?: string,
) {
  const [jobs, setJobs] = useState<ChatJob[]>([])
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState<string | null>(null)
  const mounted = useRef(false)
  const epoch = useRef(0)
  const busy = useRef(false)
  const canDiscover = useRef(false)
  const draftScope = JSON.stringify([draftOwner, conversationId])
  const acceptedDraft = useRef('')
  const currentDraftScope = useRef(draftScope)
  currentDraftScope.current = draftScope
  const terminal = useRef(new Set<string>())
  const onTerminalRef = useRef(onTerminal)
  onTerminalRef.current = onTerminal
  const retry = useRef<{ body: ChatJobInput & { request_id: string }; intent: string } | null>(null)
  const wake = useRef<() => void>(() => undefined)

  const accept = useCallback((next: ChatJob[]) => {
    if (!mounted.current) return
    setJobs(next)
    setReady(true)
    setError('')
    let changed = false
    for (const job of next) {
      const key = `${job.id}:${job.status}`
      if (!isActiveJob(job) && !terminal.current.has(key)) {
        terminal.current.add(key)
        changed = true
      }
    }
    if (changed) onTerminalRef.current()
  }, [])

  useEffect(() => {
    mounted.current = true
    epoch.current += 1
    terminal.current.clear()
    retry.current = null
    setJobs([])
    canDiscover.current = !provisional || acceptedDraft.current === draftScope
    setReady(enabled && provisional)
    setError('')
    setStarting(false)
    setStopping(null)
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | null = null
    const visible = () => document.visibilityState !== 'hidden' && navigator.onLine !== false
    const poll = async () => {
      if (disposed || !enabled || !canDiscover.current || !conversationId || !visible()) return
      if (timer) clearTimeout(timer)
      controller?.abort()
      const current = new AbortController()
      controller = current
      try {
        const data = await request<{ jobs: ChatJob[] }>(`${PATH}?conversation_id=${encodeURIComponent(conversationId)}`, { signal: current.signal })
        if (!Array.isArray(data.jobs)) throw new Error('Could not read background work status.')
        if (!disposed && !current.signal.aborted) accept(data.jobs)
      } catch (cause) {
        if (disposed || current.signal.aborted) return
        if (isAuthError(cause)) { setJobs([]); setReady(false) }
        setError(cause instanceof Error ? cause.message : 'Could not check background work. Reconnect to check its status.')
      } finally {
        if (!disposed && !current.signal.aborted && visible()) timer = setTimeout(() => { void poll() }, 4000)
      }
    }
    const onWake = () => {
      controller?.abort()
      if (timer) clearTimeout(timer)
      if (visible()) void poll()
    }
    wake.current = onWake
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('online', onWake)
    window.addEventListener('offline', onWake)
    void poll()
    return () => {
      disposed = true
      mounted.current = false
      controller?.abort()
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('online', onWake)
      window.removeEventListener('offline', onWake)
    }
  }, [conversationId, enabled, accept, provisional, draftScope])

  const start = useCallback(async (
    input: ChatJobInput,
    reserveDraft?: ReserveBackgroundDraft,
    canLaunch?: () => boolean,
  ): Promise<boolean> => {
    if (busy.current || !ready || !enabled || input.conversation_id !== conversationId) return false
    if (buildIdentityBlocksDispatch()) {
      setError(buildIdentityRemediation())
      return false
    }
    busy.current = true
    const scope = epoch.current
    setStarting(true)
    setError('')
    // A lost receipt may be retried under the SAME request id and the SAME
    // immutable body. Identity is the whole serialized request — a changed
    // model, route or parameter is a different request, and reusing the id
    // there would have the server refuse a retry that was never accepted.
    const intent = requestIntent(input)
    try {
      const attempt = reserveDraft ? await reserveDraft(input) : undefined
      if (epoch.current !== scope || !mounted.current || (canLaunch && !canLaunch()) || buildIdentityBlocksDispatch()) {
        await attempt?.cancel()
        return false
      }
      const createFromDraft = provisional && !canDiscover.current
      if (createFromDraft && !attempt) {
        setError('Sign in to verify the account that owns this draft.')
        return false
      }
      const body = attempt ? {
        ...input, params: input.params ?? {}, request_id: attempt.id,
        ...(createFromDraft ? { create_from_draft: true } : {}),
      }
        : retry.current?.intent === intent ? retry.current.body
        : { ...input, params: input.params ?? {}, request_id: newReceiptUuid() }
      const headers = attempt ? { 'X-Chat-Draft-Owner': attempt.owner } : undefined
      retry.current = { body, intent }
      let job: ChatJob
      try {
        job = await post<ChatJob>(PATH, body, headers)
      } catch (cause) {
        // Never retry POST automatically: discover an accepted request whose
        // receipt was lost before presenting a retry to the operator.
        if (isAuthError(cause) || (cause instanceof ApiError && [400, 404, 422, 429].includes(cause.status))) {
          await attempt?.cancel()
          throw cause
        }
        const found = await request<{ jobs: ChatJob[] }>(`${PATH}?conversation_id=${encodeURIComponent(conversationId)}&request_id=${encodeURIComponent(body.request_id)}`, { headers })
          .catch(() => { throw cause })
        const accepted = found.jobs.find((item) => item.request_id === body.request_id)
        if (!accepted) throw cause
        job = accepted
      }
      if (job.request_id !== body.request_id || job.conversation_id !== conversationId) {
        throw new Error('The background work receipt did not match this request.')
      }
      if (mounted.current && currentDraftScope.current === draftScope) {
        acceptedDraft.current = draftScope
        canDiscover.current = true
        if (epoch.current === scope) retry.current = null
        else if (createFromDraft) wake.current()
      }
      // A matching persisted job is a receipt for the user message. Use the
      // launch-time revision, even if a newer draft is now in the composer.
      if (attempt) {
        try { await attempt.committed() } catch {
          if (mounted.current && epoch.current === scope) setError('Work started. The local draft is kept until its receipt can be reconciled.')
        }
      }
      if (mounted.current && epoch.current === scope) { setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]); wake.current(); return true }
      return false
    } catch (cause) {
      if (mounted.current && epoch.current === scope) setError(cause instanceof Error ? cause.message : 'Receipt unknown. Your draft is kept; retry checks the same request.')
      return false
    } finally {
      busy.current = false
      if (mounted.current && epoch.current === scope) setStarting(false)
    }
  }, [conversationId, ready, enabled, provisional, draftScope])

  const stop = useCallback(async (job: ChatJob) => {
    if (stopping || job.cancel_requested || !isActiveJob(job)) return
    // A cancel is a request about one job of one conversation. A receipt for
    // another conversation has no business acting on what this page lists.
    if (job.conversation_id !== conversationId) return
    const scope = epoch.current
    // start() already guards its late receipt this way. A cancel answer arrives
    // on the same untrusted path, so without the same guard a slow response for
    // conversation A could clear conversation B's stopping flag, overwrite B's
    // job row, or write A's error into B's panel.
    const mine = () => mounted.current && epoch.current === scope
    setStopping(job.id)
    try {
      const next = await post<ChatJob>(`${PATH}${encodeURIComponent(job.id)}/cancel/`, {})
      if (mine()) { setJobs((previous) => previous.map((item) => item.id === next.id ? next : item)); wake.current() }
    } catch (cause) {
      if (mine()) setError(cause instanceof Error ? cause.message : 'Stop could not be confirmed. Reconnect to check its status.')
    } finally {
      if (mine()) setStopping(null)
    }
  }, [stopping, conversationId])
  /** Re-read the server's view now. Discovery is the only source of truth, so
   * this is a status refresh, never a restart of accepted work. */
  const refresh = useCallback(() => { wake.current() }, [])
  return { jobs, ready, error, starting, stopping, start, stop, refresh, canCheckStatus: canDiscover.current }
}

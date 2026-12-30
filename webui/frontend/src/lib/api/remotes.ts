/** #856 slice A — remotes endpoints (moved verbatim from lib/api.ts). */
import {
  apiDelete,
  fetchAsOwner,
  throwApiError,
  apiGet,
  apiPatch,
  apiPost,
  buildHeaders,
  readApiJson,
} from './client'
import type {
  AddRemoteRequest,
  CreateRemoteRequest,
  OperateRemoteOptions,
  RemoteConnection,
  RemoteHealthResult,
  RemoteOperateResult,
  RemotesListResponse,
  TestRemoteCandidateParams,
} from './types'

export function fetchRemotes(): Promise<RemotesListResponse> {
  // #581: coalesced — concurrent callers and TTL-window repeats share one GET.
  return coalescedRemotesFetch()
}
/**
 * #581: coalescing cache for GET /v1/remotes/.
 *
 * Selecting a remote seat fires several reads in one tick (remotes list,
 * configured-remotes, catalog merge). Without dedupe that volley multiplies
 * against every mount and retry, spending the anon throttle budget on
 * identical GETs. Concurrent calls and calls within the short TTL share one
 * network GET; failures are not cached (the next caller retries).
 */
const REMOTES_CACHE_TTL_MS = 5_000
let remotesCachePromise: Promise<RemotesListResponse> | null = null
let remotesCacheAt = 0
export function resetRemotesFetchCache(): void {
  remotesCachePromise = null
  remotesCacheAt = 0
}
/** Test hook: drop the coalescing cache between cases. */
export const resetRemotesFetchCacheForTests = resetRemotesFetchCache
export function coalescedRemotesFetch(): Promise<RemotesListResponse> {
  const now = Date.now()
  if (remotesCachePromise && now - remotesCacheAt < REMOTES_CACHE_TTL_MS) {
    return remotesCachePromise
  }
  remotesCacheAt = now
  remotesCachePromise = apiGet<RemotesListResponse>('/v1/remotes/').catch((err: unknown) => {
    // Do not cache failures — the next caller retries the GET.
    remotesCachePromise = null
    remotesCacheAt = 0
    throw err
  })
  return remotesCachePromise
}
export function addRemote(body: AddRemoteRequest): Promise<RemoteConnection> {
  resetRemotesFetchCache()
  return apiPost<RemoteConnection>('/v1/remotes/', body, body.kind === 'openrig' ? { credential: 'session' } : undefined)
}
export function createRemote(remote: CreateRemoteRequest): Promise<RemoteConnection> {
  return addRemote(remote)
}
export function deleteRemote(remoteId: string): Promise<void> {
  resetRemotesFetchCache()
  return apiDelete(`/v1/remotes/${encodeURIComponent(remoteId)}/`)
}
export async function disconnectHermesConnection(anchor:string,profileIds:readonly string[]):Promise<void> {
  resetRemotesFetchCache()
  const params=new URLSearchParams({connection:'hermes'})
  for(const id of profileIds)params.append('profile',id)
  const path='/v1/remotes/'+encodeURIComponent(anchor)+'/?'+params
  const response=await fetchAsOwner(path,{method:'DELETE'})
  if(!response.ok)await throwApiError(path,response)
}
/** PATCH /v1/remotes/<id>/ — #503: name (or clear the name of) an instance. */
export function patchRemote(
  remoteId: string,
  body: { title?: string;base_url?:string;api_key_env?:string },
): Promise<RemoteConnection> {
  resetRemotesFetchCache()
  return apiPatch<RemoteConnection>(`/v1/remotes/${encodeURIComponent(remoteId)}/`, body)
}
export function probeRemoteHealth(remoteId: string): Promise<RemoteHealthResult> {
  return apiPost<RemoteHealthResult>(
    `/v1/remotes/${encodeURIComponent(remoteId)}/health/`,
    {},
  )
}
export function testRemoteCandidate(params: TestRemoteCandidateParams): Promise<RemoteHealthResult> {
  return apiPost<RemoteHealthResult>('/v1/remotes/test/', params)
}
/** Catalog list abort. Slim OMB `?messages=0` must finish well under this. */
export const OPERATE_LIST_TIMEOUT_MS = 12_000
/** Send / poll-for-reply abort. Must survive a real remote turn (#302). */
export const OPERATE_SEND_TIMEOUT_MS = 180_000
/**
 * REQ-131 / #302: Operate remote (list/send) with an op-aware abort.
 * List stays short; send waits for the remote turn and names a timeout
 * instead of calling the server slow or hung.
 */
export async function operateRemote(
  remoteId: string,
  body: {
    op: 'list' | 'diagnostic-send' | 'create-session' | 'models' | 'bot-models' | 'set-bot-model' | 'send' | 'interrogate' | 'routines' | 'list-threads' | 'open-thread' | 'activate-thread' | 'send-thread' | 'orca-open' | 'orca-send' | 'herdr-native-catalog' | 'herdr-native-read' | 'openrig-team' | 'openrig-requests' | 'openrig-submit' | 'openrig-result' | 'openrig-inbox' | 'openrig-questions' | 'openrig-answer'
    remote_model?: string
    model_view?: string
    thread_id?: string
    send_id?: string
    request_id?: string
    qitem_id?: string
    revision?: string
    question_id?: string
    option_id?: string
    words?: string
    view?: string
    prompt?: string
    target?: string
    session_id?: string
    query?: string
    machine_id?: string
    workspace_id?: string
    tab_id?: string
    pane_id?: string
    terminal_id?: string
  },
  options?: OperateRemoteOptions,
): Promise<RemoteOperateResult> {
  const isSend = body.op === 'send' || body.op === 'diagnostic-send' || body.op === 'send-thread' || body.op === 'orca-send' || body.op === 'openrig-submit'
  const timeoutMs =
    options?.timeoutMs ?? (isSend ? OPERATE_SEND_TIMEOUT_MS : OPERATE_LIST_TIMEOUT_MS)
  const externalSignal = options?.signal
  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const response = await fetch(`/v1/remotes/${encodeURIComponent(remoteId)}/operate/`, {
      method: 'POST',
      headers: buildHeaders(true,body.op.startsWith('herdr-native-') || body.op.startsWith('openrig-')?'session':'token'),
      ...(body.op.startsWith('herdr-native-') || body.op.startsWith('openrig-')?{cache:'no-store' as const}:{}),
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    return await readApiJson<RemoteOperateResult>(`/v1/remotes/${encodeURIComponent(remoteId)}/operate/`, response)
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      if (externalSignal?.aborted && !timedOut) {
        throw err
      }
      const seconds = Math.round(timeoutMs / 1000)
      if (isSend) {
        throw new Error(`Remote operate send timed out after ${seconds}s.`)
      }
      throw new Error(
        `Remote operate operation timed out after ${seconds}s. Remote server is slow or hung.`,
      )
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

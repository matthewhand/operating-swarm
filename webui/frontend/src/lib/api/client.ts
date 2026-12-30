/** #856 slice A — transport kernel (moved verbatim from lib/api.ts).
 *
 * Errors, headers/auth/CSRF/provenance, verb helpers. Imports nothing from
 * sibling domain modules — everything else depends on *this* file.
 * buildHeaders/throwApiError are exported for the domain modules that call
 * them (single definition, no duplication).
 */
export const API_TOKEN_STORAGE_KEY = 'swarm_api_token'
export class ApiError extends Error {
  status: number
  /**
   * #1830 — the parsed error body, when the server sent one. A structured
   * refusal (a 409 that lists what still blocks a delete) is otherwise
   * flattened to one line of prose, and the caller is left unable to show the
   * operator *why* nothing happened.
   */
  body?: unknown

  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}
/**
 * Thrown when the backend rejects a request with 401/403. A matching
 * AUTH_ERROR_EVENT is dispatched on `window` for any listener (banner / CTA).
 * SPA Settings token UI was deleted with ADR-001; REST still reads
 * localStorage bearer when present.
 */
export class ApiAuthError extends ApiError {
  constructor(status: number, message: string, body?: unknown) {
    super(status, message, body)
    this.name = 'ApiAuthError'
  }
}
export function isAuthError(error: unknown): error is ApiAuthError {
  return error instanceof ApiAuthError
}
/** #581: typed 429 — carries the retry countdown, never the raw DRF prose. */
export class ApiThrottleError extends ApiError {
  /** Seconds until the throttle window frees up (0 when unknown). */
  retryAfterSeconds: number

  constructor(
    status: number,
    message: string,
    retryAfterSeconds: number,
    body?: unknown,
  ) {
    super(status, message, body)
    this.name = 'ApiThrottleError'
    this.retryAfterSeconds = retryAfterSeconds
  }
}
export function isThrottleError(error: unknown): error is ApiThrottleError {
  return error instanceof ApiThrottleError
}
/** Seconds from a Retry-After header, or 0. */
function retryAfterFromHeader(response: Response): number {
  const raw = Number(response.headers?.get('Retry-After'))
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0
}
/** Seconds from DRF's "Expected available in N seconds." prose, or 0. */
function retryAfterFromDetail(detail: string): number {
  const match = detail.match(/Expected available in (\d+) seconds?/i)
  const raw = match ? Number(match[1]) : 0
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}
function isPlainBasic401(response: Response): boolean {
  if (response.status !== 401 || response.type !== 'basic' || response.redirected) return false
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
  const challenge = response.headers.get('WWW-Authenticate')?.trim() ?? ''
  return contentType === 'text/plain'
    && /^Basic(?:\s+realm\s*=\s*(?:"(?:[^"\\]|\\.)*"|[\w.-]+))?$/i.test(challenge)
}

/**
 * #581: build the thrown error for a failed API response. A 429 becomes a
 * typed ApiThrottleError whose message is friendly UI prose — the raw DRF
 * line ("Request was throttled. Expected available in N seconds.") must
 * never reach the UI.
 */
export async function classifyApiError(
  path: string,
  response: Response,
): Promise<ApiError> {
  let detail = ''
  let body: unknown
  try {
    if (isPlainBasic401(response)) {
      const text = await response.text()
      // The edge's plain-text refusal is distinct from Swarm's JSON auth errors.
      if (text.trim() === '401 Unauthorized') {
        return new ApiError(401, 'The browser received a password challenge. Use its authentication prompt if one appears.')
      }
      body = JSON.parse(text)
    } else {
      body = await response.json()
    }
    const parsed = (body ?? {}) as { error?: unknown; detail?: unknown }
    const detailText = [parsed.error, parsed.detail].find(
      (value): value is string => typeof value === 'string' && !!value.trim() && !/^\s*</.test(value),
    )
    detail = detailText ?? ''
  } catch {
    // Non-JSON error body; fall through to generic message.
  }
  const message =
    detail || (response.status === 401 ? 'Please sign in and try again.' : `Request to ${path} failed with status ${response.status}`)

  if (response.status === 429) {
    const retryAfterSeconds = retryAfterFromHeader(response) || retryAfterFromDetail(detail)
    const wait = retryAfterSeconds > 0 ? `${retryAfterSeconds}s` : 'a moment'
    return new ApiThrottleError(
      response.status,
      `Too many requests — the server is busy. Please try again in ${wait}.`,
      retryAfterSeconds,
      body,
    )
  }

  if (response.status === 401 || response.status === 403) {
    return apiAuthError(response.status, message, body)
  }

  return new ApiError(response.status, message, body)
}
function apiAuthError(status: number, message: string, body?: unknown): ApiAuthError {
  try {
    window.dispatchEvent(
      new CustomEvent<AuthErrorDetail>(AUTH_ERROR_EVENT, { detail: { status, message } }),
    )
  } catch {
    // The typed error is also usable outside the browser.
  }
  return new ApiAuthError(status, message, body)
}

export interface AuthErrorDetail {
  status: number
  message: string
}
export const AUTH_ERROR_EVENT = 'swarm:auth-error'
function getAuthToken(): string | null {
  try {
    return window.localStorage.getItem(API_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}
function getCookie(name: string): string | null {
  try {
    const match = document.cookie
      .split('; ')
      .find((row) => row.startsWith(`${name}=`))
    return match ? decodeURIComponent(match.split('=').slice(1).join('=')) : null
  } catch {
    return null
  }
}
// it explicitly with withClientSource().
let CLIENT_SOURCE = ''
const SOURCE_HEADER = 'X-Swarm-Client-Source'
export function withClientSource<T>(source: string, fn: () => Promise<T>): Promise<T> {
  const previous = CLIENT_SOURCE
  CLIENT_SOURCE = source
  return fn().finally(() => {
    CLIENT_SOURCE = previous
  })
}
function inferClientSource(): string {
  if (CLIENT_SOURCE) return CLIENT_SOURCE
  try {
    const frames = new Error().stack?.split('\n').slice(2, 6) ?? []
    for (const frame of frames) {
      const fn = frame.trim().match(/^at (\S+)/)?.[1] ?? ''
      const clean = fn.replace(/^.+\$\d+$/, '').replace(/^\w+\$/, '')
      if (clean && clean !== 'apiGet' && clean !== 'apiPost' && clean !== 'apiPatch' && clean !== 'apiPut') {
        return clean.slice(0, 64)
      }
    }
  } catch {
    /* stack unavailable */
  }
  return ''
}
/**
 * Which identity a request presents.
 *
 * - `token` (the default, and today's behaviour everywhere) sends the saved
 *   bearer when there is one. `StaticTokenAuthentication` answers with
 *   `AnonymousUser`, so every such request is the *token* principal — which is
 *   correct for the catalog and rail surfaces, and wrong for anything whose row
 *   belongs to a signed-in user.
 * - `session` means "act as the signed-in browser user": the `Authorization`
 *   header is omitted even when a bearer is saved, so
 *   `CustomSessionAuthentication` is the principal and the request is owned by
 *   that account. Required for `/v1/chat/jobs/`, whose receipts belong to a
 *   `ChatConversation` a user owns.
 *
 * The header is dropped rather than the two credentials being reordered on the
 * server: `CustomSessionAuthentication.enforce_csrf` deliberately skips CSRF when
 * a valid static token is present, so putting session auth first would let a
 * cookie-owned write skip CSRF entirely and change the existing auth contract.
 * One request, one credential — here, in the shared transport, rather than as a
 * per-leaf duplicate at each call site.
 *
 * A bearer that is *invalid* still fails loudly rather than silently becoming
 * anonymous: with `session` chosen the request is simply unauthenticated, which
 * the endpoints answer as 401/403. Token-principal semantics are unchanged.
 */
export type ApiCredential = 'token' | 'session'
/**
 * Per-request options for the verb helpers below.
 *
 * `credential` is the one owner of the token/session choice for these verbs, so
 * an owner-scoped resource does not grow its own second fetch path: it names the
 * identity it must act as and the shared transport drops the bearer. Omitting it
 * is `'token'`, which is byte-identical to the behaviour before it existed.
 */
export interface ApiRequestOptions {
  cache?: RequestCache
  headers?: Record<string, string>
  keepalive?: boolean
  credential?: ApiCredential
  /**
   * `AbortSignal`. On `apiPatch`/`apiPost` it is handed to `fetch`, so the
   * write itself is cancelled.
   *
   * On `apiGet` it is observed per caller instead, because #726 shares one
   * in-flight GET per key: binding the shared `fetch` to one caller's signal
   * would let an unmounting pane cancel a request four other surfaces are
   * waiting on. An aborted `apiGet` therefore stops *waiting* and rejects with
   * the abort reason, while the shared request runs on to serve whoever asks
   * next.
   */
  signal?: AbortSignal
}

export function buildHeaders(hasBody: boolean, credential: ApiCredential = 'token'): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const source = inferClientSource()
  if (source) headers[SOURCE_HEADER] = source
  if (credential !== 'session') {
    const token = getAuthToken()
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
  }
  if (hasBody) {
    headers['Content-Type'] = 'application/json'
  }
  // Django session auth enforces CSRF on unsafe methods; include the token
  // when the cookie is present (harmless for token/anonymous access, and
  // required for the `session` credential above).
  const csrfToken = getCookie('csrftoken')
  if (csrfToken) {
    headers['X-CSRFToken'] = csrfToken
  }
  return headers
}
export async function throwApiError(path: string, response: Response): Promise<never> {
  throw await classifyApiError(path, response)
}
function isLoginRedirect(response: Response): boolean {
  if (!response.redirected || !response.url) return false
  const { origin, pathname } = new URL(response.url)
  return typeof window !== 'undefined'
    && origin === window.location.origin
    && ['/login', '/login/', '/accounts/login', '/accounts/login/'].includes(pathname)
}

export async function checkApiResponse(path: string, response: Response): Promise<void> {
  if (isLoginRedirect(response)) {
    throw apiAuthError(401, 'Your session has ended. Please sign in and try again.')
  }
  if (!response.ok) await throwApiError(path, response)
  if (response.status === 204) return
  const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
    throw new ApiError(response.status, 'The server returned a web page instead of API data. Refresh and try again.')
  }
}

/** Decode the JSON contract without exposing HTML or parser internals to the UI. */
export async function readApiJson<T>(path: string, response: Response): Promise<T> {
  await checkApiResponse(path, response)
  try {
    return await response.json() as T
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new ApiError(response.status, 'The server returned invalid API data. Refresh and try again.')
  }
}

/** Session/bearer fetch used by Agent Router (`agent-api.ts`). */
export async function fetchWithAuth(
  path: string,
  init: RequestInit = {},
  credential: ApiCredential = 'token',
): Promise<Response> {
  const headers = {
    ...buildHeaders(Boolean(init.body), credential),
    ...(init.headers as Record<string, string> | undefined),
  }
  return fetch(path, { ...init, headers, credentials: 'include' })
}

/**
 * The owner-scoped form: act as the signed-in browser user, never as a saved
 * bearer. Use it for every endpoint whose records belong to an account, so the
 * choice is made once in this transport instead of at each call site.
 */
export async function fetchAsOwner(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetchWithAuth(path, init, 'session')
}
export async function postAsOwner<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchAsOwner(path, { method: 'POST', body: JSON.stringify(body) })
  return readApiJson<T>(path, response)
}

/**
 * Cold-mount GET pacing (transport kernel).
 *
 * A cold SPA mount fires a burst of read-only `/v1/*` GETs within one tick.
 * Over HTTP/2 the browser multiplexes them, so the server sees the whole
 * volley at once and the DRF anon throttle trips (429, retry-after ~17s).
 * This gate is deterministic (no wall-clock delay):
 *   1. coalesces identical in-flight GETs — N callers share one network call;
 *   2. caps concurrent GETs so the burst is paced, not thundering.
 * Writes are never gated: user actions stay prompt.
 */
export const MAX_CONCURRENT_GETS = 4

let activeGets = 0
const getQueue: Array<() => void> = []
const inflightGets = new Map<string, Promise<unknown>>()

function acquireGetSlot(): Promise<void> {
  if (activeGets < MAX_CONCURRENT_GETS) {
    activeGets += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    getQueue.push(() => {
      activeGets += 1
      resolve()
    })
  })
}

function releaseGetSlot(): void {
  // A test reset may have already zeroed the counter while a request was
  // pending; never drive it negative.
  if (activeGets > 0) activeGets -= 1
  getQueue.shift()?.()
}

/** Test hook: drop queued/in-flight GET state between cases. */
export function __resetGetSchedulerForTests(): void {
  activeGets = 0
  getQueue.length = 0
  inflightGets.clear()
}

/** Run one read-only GET behind the pacer, coalescing identical in-flight paths.
 *
 * When a slot is free and no matching GET is in flight, `run` is invoked
 * synchronously and its own promise is returned unchanged — the gate adds no
 * scheduling tick to the common path. Only a saturated gate defers work. */
export function pacedApiGet<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflightGets.get(key)
  if (existing) return existing as Promise<T>

  const settle = () => {
    inflightGets.delete(key)
    releaseGetSlot()
  }

  if (activeGets < MAX_CONCURRENT_GETS) {
    activeGets += 1
    const pending = run()
    // Attach cleanup without deriving a new promise: the caller observes
    // `run`'s exact timing.
    pending.then(settle, settle)
    inflightGets.set(key, pending)
    return pending
  }

  const pending = acquireGetSlot()
    .then(run)
    .finally(settle)
  inflightGets.set(key, pending)
  return pending
}

export function apiGet<T>(
  path: string,
  options?: ApiRequestOptions,
): Promise<T> {
  const credential = options?.credential ?? 'token'
  // The credential is part of the request's identity, so it is part of the
  // dedupe key: #726 shares one in-flight GET per (path, cache, headers).
  // Folding it in keeps a token-principal read from being served to a request
  // that must act as the signed-in user — those are two different rows, not one.
  const key = options
    ? `${path}::${options.cache ?? ''}::${JSON.stringify(options.headers ?? {})}::${credential}`
    : `${path}::::token`
  // Checked *before* `pacedApiGet`: an already-aborted caller must not start a
  // request, and must not charge one to the shared slot other surfaces are
  // waiting on. `abortable` still handles an abort that lands mid-flight.
  if (options?.signal?.aborted) return Promise.reject(abortError(options.signal))
  const shared = pacedApiGet(key, async () => {
    const response = await fetch(path, {
      headers: {
        ...buildHeaders(false, credential),
        ...(options?.headers ?? {}),
      },
      ...(options?.cache ? { cache: options.cache } : {}),
    })

    return readApiJson<T>(path, response)
  })
  return abortable(shared, options?.signal)
}

/**
 * Stop *waiting* on `promise` when `signal` aborts, without touching it.
 *
 * The rejection is an `AbortError`, so a `catch` that already treats an
 * aborted navigation as "nothing happened" keeps doing so, and a caller that
 * forgot to handle it sees a real error rather than a hang. The underlying
 * promise is left alone on purpose — see `ApiRequestOptions.signal`.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}
export async function apiPatch<T>(
  path: string,
  body: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  const response = await fetch(path, {
    method: 'PATCH',
    headers: buildHeaders(true, options?.credential ?? 'token'),
    body: JSON.stringify(body),
    ...(options?.keepalive ? { keepalive: true } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  })

  return readApiJson<T>(path, response)
}
export async function apiPut<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'PUT',
    headers: buildHeaders(true),
    body: JSON.stringify(body),
  })

  return readApiJson<T>(path, response)
}
export async function apiPost<T>(
  path: string,
  body: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: buildHeaders(true, options?.credential ?? 'token'),
    body: JSON.stringify(body),
    ...(options?.signal ? { signal: options.signal } : {}),
  })

  return readApiJson<T>(path, response)
}
/** Multipart POST. Do not set Content-Type — the browser supplies the boundary. */
export async function apiPostForm<T>(
  path: string,
  body: FormData,
  init?: RequestInit,
): Promise<T> {
  const headers = {
    ...buildHeaders(false),
    ...init?.headers,
  }
  const response = await fetch(path, {
    ...init,
    method: 'POST',
    headers,
    body,
  })

  return readApiJson<T>(path, response)
}
export async function apiDelete(path: string): Promise<void> {
  const response = await fetch(path, {
    method: 'DELETE',
    headers: buildHeaders(false),
  })

  await checkApiResponse(path, response)
}
/** DELETE a resource and return its authoritative updated representation. */
export async function apiDeleteJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { method: 'DELETE', headers: buildHeaders(false) })
  return readApiJson<T>(path, response)
}
/**
 * Make sure Django's csrftoken cookie is set before calling CSRF-protected
 * (non-DRF) endpoints. No-op when the cookie already exists.
 */
export async function ensureCsrfCookie(): Promise<void> {
  if (getCookie('csrftoken')) return
  try {
    await fetch('/login/', { headers: { Accept: 'text/html' } })
  } catch {
    // Network failure: the subsequent POST will surface a real error.
  }
}

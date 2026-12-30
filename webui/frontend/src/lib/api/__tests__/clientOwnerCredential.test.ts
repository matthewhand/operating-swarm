/**
 * Owner-scoped browser requests reach the signed-in user, and the reads behind
 * them can be cancelled without taking another surface's read down with them.
 *
 * The property under test is the wire shape, not the intent. `buildHeaders`
 * attached the saved bearer to every request, and
 * `StaticTokenAuthentication` is first in `DEFAULT_AUTHENTICATION_CLASSES` and
 * answers `AnonymousUser`, so `/v1/preferences/` handed a signed-in browser the
 * *token* principal's row — its own favourites, hidden bots, theme and rail
 * layout silently absent, with no error to notice. `agentChat.ts` sent the same
 * bearer to `/chat/thread/`.
 *
 * These assertions fail against the pre-fix call sites and pass against them:
 * reverting any `credential: 'session'` below turns this file red.
 *
 * `/chat/thread/` is called out separately. That route is a plain Django view,
 * not DRF, so a bearer on it is inert today (proved server-side in
 * `tests/views/test_browser_owner_credential_2164.py`). Its conversion is
 * defence in depth — no owner-scoped browser request should carry a credential
 * the route cannot authenticate — and no test here claims it repaired a
 * visible bug.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { apiGet, apiPatch, apiPost } from '../client'
import {
  appendAgentMessage,
  clearAgentThread,
  compactAgentThread,
  fetchAgentThread,
  patchAgentMessage,
  startContextFromHere,
  toggleSummaryInContext,
  type AgentThreadMessage,
} from '../../agentChat'
import { fetchUserPrefs, saveUserPrefs, __resetUserPrefsCacheForTests } from '../../userPrefs'

const TOKEN = 'saved-bearer-fixture-value'

interface Seen {
  url: string
  init: RequestInit
  headers: Record<string, string>
}

function stubFetch(): { seen: Seen[]; respond: (body: unknown) => void } {
  const seen: Seen[] = []
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    seen.push({ url: String(url), init, headers: (init.headers ?? {}) as Record<string, string> })
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ agent_id: 'default', messages: [], registry: [] }),
    } as Response)
  })
  return { seen, respond: () => undefined }
}

describe('owner-scoped browser requests present the session, not the saved bearer', () => {
  beforeEach(() => {
    document.cookie = 'sessionid=fixture-session; path=/'
    document.cookie = 'csrftoken=fixture-csrf; path=/'
    localStorage.setItem('swarm_api_token', TOKEN)
    __resetUserPrefsCacheForTests()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem('swarm_api_token')
  })

  // ---------------------------------------------------------------- prefs

  it('reads /v1/preferences/ as the signed-in user, with the bearer dropped', async () => {
    const { seen } = stubFetch()

    await fetchUserPrefs()

    expect(seen).toHaveLength(1)
    expect(seen[0].url).toContain('/v1/preferences/')
    expect(seen[0].headers.Authorization).toBeUndefined()
  })

  it('writes /v1/preferences/ with the CSRF cycle the cookie already proved', async () => {
    const { seen } = stubFetch()

    await saveUserPrefs({ values: { theme: 'dark' } })

    const patch = seen.find((call) => call.init.method === 'PATCH')
    expect(patch).toBeDefined()
    expect(patch!.headers.Authorization).toBeUndefined()
    // Dropping the bearer is only safe because the write still carries the
    // token Django's session auth requires on an unsafe method.
    expect(patch!.headers['X-CSRFToken']).toBe('fixture-csrf')
  })

  it('never sends a bearer on either preferences verb', async () => {
    const { seen } = stubFetch()

    await fetchUserPrefs()
    await saveUserPrefs({ values: { theme: 'dark' } })

    expect(seen.length).toBeGreaterThanOrEqual(2)
    for (const call of seen) {
      expect(call.headers.Authorization).toBeUndefined()
    }
  })

  // --------------------------------------------------------------- thread

  it.each([
    ['hydrate', (): Promise<unknown> => fetchAgentThread('default', 'conv-1')],
    ['edit', (): Promise<unknown> => patchAgentMessage('default', { index: 0, content: 'x' })],
    ['wipe', (): Promise<unknown> => clearAgentThread('default', 'conv-1')],
    ['append', (): Promise<unknown> => appendAgentMessage('default', { role: 'user', content: 'x' }, 'conv-1')],
  ])('%s reaches /chat/thread/ without the saved bearer', async (_name, run) => {
    const { seen } = stubFetch()

    await run()

    expect(seen).toHaveLength(1)
    expect(seen[0].url).toContain('/chat/thread/')
    expect(seen[0].headers.Authorization).toBeUndefined()
  })

  it.each([
    ['edit', 'PATCH'],
    ['wipe', 'POST'],
    ['append', 'POST'],
  ])('%s carries the CSRF token the session write requires', async (_name, method) => {
    const { seen } = stubFetch()

    if (method === 'PATCH') await patchAgentMessage('default', { index: 0, content: 'x' })
    if (_name === 'wipe') await clearAgentThread('default', 'conv-1')
    if (_name === 'append')
      await appendAgentMessage('default', { role: 'user', content: 'x' }, 'conv-1')

    expect(seen[0].init.method).toBe(method)
    expect(seen[0].headers['X-CSRFToken']).toBe('fixture-csrf')
  })

  // -------------------------------------------- the other three /chat/ writes

  it.each([
    ['compact', '/chat/compact/', (): Promise<unknown> =>
      compactAgentThread({
        conversationId: 'conv-1',
        agentId: 'default',
        messages: [{ role: 'user', content: 'x', key: 'k1' } as AgentThreadMessage],
      })],
    ['summary toggle', '/chat/summary/toggle-context/', (): Promise<unknown> =>
      toggleSummaryInContext({ summaryId: 7, includeInContext: false })],
    ['start from here', '/chat/context-start/', (): Promise<unknown> =>
      startContextFromHere({
        conversationId: 'conv-1',
        agentId: 'default',
        messages: [{ role: 'user', content: 'x', key: 'k1' } as AgentThreadMessage],
        startOffset: 0,
        confirm: true,
      })],
  ])('%s reaches %s as the signed-in user, not the saved token', async (_name, path, run) => {
    // These are the three remaining `@login_required` writes in `agentChat.ts`
    // that were still on the default `token` credential. A bearer is inert on a
    // plain Django route, so this is defence in depth and NOT a behaviour fix —
    // the server half of that claim is pinned in
    // `tests/views/test_chat_context_start_owner_2199.py`. What is asserted here
    // is the wire shape: no owner-scoped browser write carries a credential its
    // route cannot authenticate, and it completes the CSRF cycle first.
    const { seen } = stubFetch()

    await run().catch(() => undefined)

    const post = seen.filter((call) => call.url.includes(path as string))
    expect(post.length).toBeGreaterThanOrEqual(1)
    expect(post[0].headers.Authorization).toBeUndefined()
    expect(post[0].headers['X-CSRFToken']).toBe('fixture-csrf')
  })

  it('invents no AbortController for these three, so a pane unmounting keeps the write', async () => {
    // A-097 binds cancellation to the *fire-and-forget* writes. Compact, the
    // summary tick and "start context from here" are operator clicks that
    // `useChatCompact` / `ChatPage` await inside a `try`, so handing them a
    // signal would trade a cosmetic leak for a silently lost request. This
    // assertion exists so that decision is testable rather than incidental: it
    // goes red if a `signal` is ever added at these call sites.
    const { seen } = stubFetch()

    await startContextFromHere({
      conversationId: 'conv-1',
      agentId: 'default',
      messages: [{ role: 'user', content: 'x', key: 'k1' } as AgentThreadMessage],
      startOffset: 0,
      confirm: true,
    }).catch(() => undefined)

    const post = seen.filter((call) => call.url.includes('/chat/context-start/'))
    expect(post).toHaveLength(1)
    expect(post[0].init.signal).toBeUndefined()
  })

  // ------------------------------------------------------- token unchanged

  it('leaves the default verb path on the bearer, so nothing else moved', async () => {
    const { seen } = stubFetch()

    await apiGet('/v1/agents/')
    await apiPatch('/v1/agents/routing/', {})
    await apiPost('/v1/agents/quickstarts/', {})

    for (const call of seen) {
      expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    }
  })

  it('keeps a token-only browser token-only: with no cookie there is nothing to act as', async () => {
    document.cookie = 'sessionid=; path=/; max-age=0'
    document.cookie = 'csrftoken=; path=/; max-age=0'
    const { seen } = stubFetch()

    await fetchUserPrefs()

    // Still no bearer on the owner-scoped route: the browser asks for the
    // session identity, and a request that has no session is anonymous rather
    // than quietly becoming somebody else's token principal.
    expect(seen[0].headers.Authorization).toBeUndefined()
  })

  // -------------------------------------------------------------- dedupe

  it('does not serve a token-principal read to a request that must act as the user', async () => {
    const { seen } = stubFetch()

    // Both reads must be *in flight at once*, or the first has already settled,
    // released its slot and dropped out of the #726 map before the second looks
    // for it — and the key would never be exercised. The first mutation run
    // proved exactly that: a sequential pair stayed green with the credential
    // removed from the key.
    await Promise.all([
      apiGet('/v1/models/', { credential: 'token' }),
      apiGet('/v1/models/', { credential: 'session' }),
    ])

    expect(seen).toHaveLength(2)
    expect(seen[0].headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(seen[1].headers.Authorization).toBeUndefined()
  })

  it('still shares one request between two concurrent callers of the same identity', async () => {
    const { seen } = stubFetch()

    await Promise.all([
      apiGet('/v1/models/', { credential: 'session' }),
      apiGet('/v1/models/', { credential: 'session' }),
    ])

    expect(seen).toHaveLength(1)
  })

  // -------------------------------------------------------- cancellation

  it('stops waiting when the caller aborts, without cancelling the shared read', async () => {
    let release!: (value: Response) => void
    const seen: Seen[] = []
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      seen.push({ url: String(url), init, headers: (init.headers ?? {}) as Record<string, string> })
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    })

    const controller = new AbortController()
    const mine = apiGet('/v1/models/', { credential: 'session', signal: controller.signal })
    // A second surface is waiting on the same #726-shared request. It must not
    // lose it because the first pane unmounted.
    const theirs = apiGet('/v1/models/', { credential: 'session' })

    controller.abort()
    await expect(mine).rejects.toMatchObject({ name: 'AbortError' })

    release({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) } as Response)
    await expect(theirs).resolves.toMatchObject({ ok: true })
    expect(seen).toHaveLength(1)
  })

  it('rejects an already-aborted caller without touching the network at all', async () => {
    const { seen } = stubFetch()
    const controller = new AbortController()
    controller.abort()

    await expect(
      apiGet('/v1/models/', { credential: 'session', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toHaveLength(0)
  })

  it('hands a write signal to fetch, so an unmounted write is cancelled', async () => {
    const { seen } = stubFetch()
    const controller = new AbortController()

    await apiPost('/v1/chat/jobs/', { prompt: 'x' }, { signal: controller.signal })

    expect(seen[0].init.signal).toBe(controller.signal)
  })

  it('leaves an un-aborted read untouched', async () => {
    const { seen } = stubFetch()
    const controller = new AbortController()

    await expect(
      apiGet('/v1/models/', { credential: 'session', signal: controller.signal }),
    ).resolves.toBeDefined()
    expect(seen).toHaveLength(1)
  })

  // Without this the page's controllers abort into nothing: `fetchAgentThread`
  // would accept a signal, never forward it, and every unmount assertion above
  // would still pass while the read went on waiting.
  it('forwards a caller signal into the thread read it owns', async () => {
    const { seen } = stubFetch()
    const controller = new AbortController()

    const pending = fetchAgentThread('default', 'conv-1', { signal: controller.signal })
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    // The request had already left (the abort lands a microtask later), and it
    // is left to finish for whoever asks next — that is the #726 contract.
    expect(seen).toHaveLength(1)
    expect(seen[0].headers.Authorization).toBeUndefined()
  })

  it('does not even start a thread read whose signal is already aborted', async () => {
    const { seen } = stubFetch()
    const controller = new AbortController()
    controller.abort()

    await expect(
      fetchAgentThread('default', 'conv-1', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toHaveLength(0)
  })

  // ---------------------------------------------------------------- writes
  //
  // The two read cases above are the pattern the three thread writes were
  // missing. `client.ts` handed a write signal to `fetch` all along, but no
  // `agentChat` write accepted one, so the pane controllers in ChatPage and the
  // per-hook controllers in `useChatRouting` / `useChatTurnOps` had nothing to
  // forward: a status append or a #499 wipe issued by a pane that then unmounted
  // went on to completion, and its late thread document landed on state the next
  // conversation owns. The stub below honours the signal the way `fetch` does,
  // so "the abort reached the wire" is measured rather than assumed.

  function stubAbortableFetch(): {
    seen: Seen[]
    pending: () => number
  } {
    const seen: Seen[] = []
    let inFlight = 0
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      seen.push({ url: String(url), init, headers: (init.headers ?? {}) as Record<string, string> })
      const signal = init.signal ?? undefined
      if (signal?.aborted) return Promise.reject(abortLike(signal))
      inFlight += 1
      return new Promise((_resolve, reject) => {
        const settle = () => {
          inFlight -= 1
          reject(abortLike(signal!))
        }
        if (!signal) return
        if (signal.aborted) return settle()
        signal.addEventListener('abort', settle, { once: true })
      })
    })
    return { seen, pending: () => inFlight }
  }

  function abortLike(signal: AbortSignal): Error {
    const error = new Error('The operation was aborted.')
    error.name = 'AbortError'
    void signal
    return error
  }

  it('forwards a caller signal into the status append it owns', async () => {
    const { seen } = stubAbortableFetch()
    const controller = new AbortController()

    const pending = appendAgentMessage(
      'default',
      { role: 'status', content: 'CLI switched' },
      'conv-1',
      { signal: controller.signal },
    )
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toContain('/chat/thread/')
    expect(seen[0].init.signal).toBe(controller.signal)
    // Cancelling the write must not turn it back into a bearer request.
    expect(seen[0].headers.Authorization).toBeUndefined()
  })

  it('forwards a caller signal into the #499 thread wipe', async () => {
    const { seen } = stubAbortableFetch()
    const controller = new AbortController()

    const pending = clearAgentThread('default', 'conv-1', { signal: controller.signal })
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen[0].init.method).toBe('POST')
    expect(seen[0].init.signal).toBe(controller.signal)
  })

  it('forwards a caller signal into the edited-turn write', async () => {
    const { seen } = stubAbortableFetch()
    const controller = new AbortController()

    const pending = patchAgentMessage(
      'default',
      { index: 0, content: 'edited', conversation_id: 'conv-1' },
      { signal: controller.signal },
    )
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen[0].init.method).toBe('PATCH')
    expect(seen[0].init.signal).toBe(controller.signal)
  })

  it('leaves every thread write byte-identical when the caller passes no signal', async () => {
    const { seen } = stubFetch()

    await appendAgentMessage('default', { role: 'status', content: 'x' }, 'conv-1')
    await clearAgentThread('default', 'conv-1')
    await patchAgentMessage('default', { index: 0, content: 'y', conversation_id: 'conv-1' })

    // No controller invented here, and nothing else moved: the same three
    // requests, in the same order, with no `signal` key at all.
    expect(seen.map((row) => `${row.init.method ?? 'GET'} ${row.url}`)).toEqual([
      'POST /chat/thread/?agent=default&conversation_id=conv-1',
      'POST /chat/thread/?agent=default&conversation_id=conv-1',
      'PATCH /chat/thread/?agent=default',
    ])
    expect(seen.every((row) => row.init.signal === undefined)).toBe(true)
    expect(seen.every((row) => row.headers.Authorization === undefined)).toBe(true)
  })
})
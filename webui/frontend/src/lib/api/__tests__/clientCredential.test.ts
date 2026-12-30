/**
 * Which credential the shared frontend transport presents, and why the choice is
 * made there rather than at each call site.
 *
 * The property: an endpoint whose records belong to an account must be reached
 * with the session, even when the browser has a saved bearer — because
 * `StaticTokenAuthentication` is first in `DEFAULT_AUTHENTICATION_CLASSES` and
 * answers as `AnonymousUser`. A bearer sent alongside a session cookie would
 * therefore act as the *token* principal and be refused for the user who is
 * actually signed in.
 *
 * Two falsifiers matter here and are asserted as behaviour, not as prose: the
 * default path must still send the bearer (reordering the server's
 * authenticators is explicitly rejected — `CustomSessionAuthentication.enforce_csrf`
 * skips CSRF when a valid static token is present, so session-first would grant
 * cookie-owned writes without CSRF), and the `session` path must never send one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHeaders, fetchAsOwner, fetchWithAuth } from '../client'

describe('api credential selection', () => {
  beforeEach(() => {
    document.cookie = 'sessionid=fixture-session; path=/'
    document.cookie = 'csrftoken=fixture-csrf; path=/'
    vi.restoreAllMocks()
  })

  it('sends the saved bearer by default, so every existing surface is unchanged', () => {
    localStorage.setItem('swarm_api_token', 'fixture-token-value')
    expect(buildHeaders(false).Authorization).toBe('Bearer fixture-token-value')
  })

  it('omits the bearer when the caller asks to act as the signed-in user', () => {
    localStorage.setItem('swarm_api_token', 'fixture-token-value')
    const headers = buildHeaders(true, 'session')
    expect(headers.Authorization).toBeUndefined()
    // The CSRF token still travels: Django's session auth requires the cycle on
    // an unsafe method, and dropping it here would only move the 403.
    expect(headers['X-CSRFToken']).toBe('fixture-csrf')
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('never invents a credential: with no saved bearer the default path stays bare', () => {
    localStorage.removeItem('swarm_api_token')
    expect(buildHeaders(false).Authorization).toBeUndefined()
  })

  it('fetchAsOwner omits Authorization and keeps the cookie credentials mode', async () => {
    localStorage.setItem('swarm_api_token', 'fixture-token-value')
    const seen: Array<{ headers: Record<string, string>; credentials?: RequestCredentials }> = []
    vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
      seen.push({ headers: init.headers as Record<string, string>, credentials: init.credentials })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as Response)
    })

    await fetchAsOwner('/v1/chat/jobs/')
    await fetchWithAuth('/v1/cli-agents/')

    expect(seen[0].headers.Authorization).toBeUndefined()
    expect(seen[0].credentials).toBe('include')
    expect(seen[1].headers.Authorization).toBe('Bearer fixture-token-value')
  })
})
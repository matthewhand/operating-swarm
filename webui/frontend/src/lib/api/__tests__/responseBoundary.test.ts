import { afterEach, expect, it, vi } from 'vitest'
import {
  apiDelete, apiGet, apiPatch, apiPost, apiPostForm, apiPut,
  ApiAuthError, ApiError, AUTH_ERROR_EVENT, classifyApiError, readApiJson,
} from '../client'

const path = '/chat/thread/'
const html = '<!DOCTYPE html><title>Sign in</title>'
const htmlResponse = () => new Response(html, { headers: { 'Content-Type': 'text/html' } })

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('reports the same sign-in error for a followed login redirect on every API verb', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    const response = htmlResponse()
    Object.defineProperties(response, {
      redirected: { value: true },
      url: { value: new URL('/accounts/login/?next=/chat/thread/', window.location.href).href },
    })
    return response
  }))
  const event = vi.spyOn(window, 'dispatchEvent')
  for (const request of [
    () => apiGet(path), () => apiPatch(path, {}), () => apiPost(path, {}),
    () => apiPut(path, {}), () => apiPostForm(path, new FormData()), () => apiDelete(path),
  ]) {
    await expect(request()).rejects.toBeInstanceOf(ApiAuthError)
  }
  expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(6)
})

it('returns login recovery copy and status for a real JSON 401', async () => {
  const response = new Response(JSON.stringify({ error: 'Please sign in and try again.' }), { status: 401 })
  await expect(readApiJson(path, response)).rejects.toMatchObject({
    name: 'ApiAuthError', status: 401, message: 'Please sign in and try again.',
  })
})

it('handles HTML and invalid JSON without displaying raw response content', async () => {
  for (const response of [htmlResponse(), new Response(html), new Response('{"incomplete"')]) {
    const promise = readApiJson(path, response)
    await expect(promise).rejects.toBeInstanceOf(ApiError)
    await expect(promise).rejects.toMatchObject({ message: expect.not.stringContaining('<!DOCTYPE') })
  }
  vi.stubGlobal('fetch', vi.fn(async () => htmlResponse()))
  await expect(apiDelete(path)).rejects.toBeInstanceOf(ApiError)
})

it('preserves JSON, empty deletes, and structured throttle errors', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })))
  await expect(apiDelete(path)).resolves.toBeUndefined()
  const body = { detail: { unexpected: 'object' } }
  const throttled = new Response(JSON.stringify(body), { status: 429 })
  await expect(classifyApiError(path, throttled)).resolves.toMatchObject({
    name: 'ApiThrottleError', retryAfterSeconds: 0, body,
  })
  await expect(readApiJson(path, new Response('{"ok":true}'))).resolves.toEqual({ ok: true })
})


function authResponse(
  body: string,
  init: ResponseInit,
  type: ResponseType = 'basic',
  redirected = false,
): Response {
  return Object.defineProperties(new Response(body, init), {
    type: { value: type },
    redirected: { value: redirected },
  })
}

it.each(['Basic', 'Basic realm="fixture, edge"'])(
  'explains a same-origin plain-text Basic password challenge without an app sign-in event (%s)',
  async (challenge) => {
    const event = vi.spyOn(window, 'dispatchEvent')
    const response = authResponse('401 Unauthorized', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'WWW-Authenticate': challenge },
    })

    const error = await classifyApiError(path, response)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).not.toBeInstanceOf(ApiAuthError)
    expect(error).toMatchObject({ status: 401, message: expect.stringMatching(/browser.*password/i) })
    expect(error.message).not.toMatch(/fixture|sign in/i)
    expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(0)
  },
)

it.each(['application/json', 'text/plain'])(
  'keeps a structured unauthorized response even when a Basic header is present (%s)',
  async (contentType) => {
    const event = vi.spyOn(window, 'dispatchEvent')
    const body = { error: 'The application session has expired.' }
    const response = authResponse(JSON.stringify(body), {
      status: 401,
      headers: { 'Content-Type': contentType, 'WWW-Authenticate': 'Basic realm="fixture"' },
    })

    await expect(readApiJson(path, response)).rejects.toMatchObject({
      name: 'ApiAuthError', status: 401, message: body.error, body,
    })
    expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(1)
  },
)

it.each([
  ['Bearer realm="app"', 'text/plain'],
  ['Basic realm="edge", Bearer realm="app"', 'text/plain'],
  ['Bearer realm="app", Basic realm="edge"', 'text/plain'],
  ['Basic realm="edge"', 'application/json'],
  ['Basic realm="edge"', 'text/html'],
])('preserves app auth handling for ambiguous challenges (%s, %s)', async (challenge, contentType) => {
  const event = vi.spyOn(window, 'dispatchEvent')
  const response = authResponse('401 Unauthorized', {
    status: 401,
    headers: { 'Content-Type': contentType, 'WWW-Authenticate': challenge },
  })

  await expect(classifyApiError(path, response)).resolves.toBeInstanceOf(ApiAuthError)
  expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(1)
})

it.each([
  ['cors', false],
  ['basic', true],
] as const)('keeps app auth handling for other or redirected responses (%s, %s)', async (type, redirected) => {
  const response = authResponse('401 Unauthorized', {
    status: 401,
    headers: { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Basic realm="fixture"' },
  }, type, redirected)

  await expect(classifyApiError(path, response)).resolves.toBeInstanceOf(ApiAuthError)
})

it('preserves 403 and throttle handling when a Basic header is present', async () => {
  const event = vi.spyOn(window, 'dispatchEvent')
  const headers = { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Basic realm="fixture"' }
  const denied = authResponse('403 Forbidden', { status: 403, headers })
  const throttled = authResponse('429 Too Many Requests', {
    status: 429,
    headers: { ...headers, 'Retry-After': '8' },
  })

  await expect(classifyApiError(path, denied)).resolves.toMatchObject({ name: 'ApiAuthError', status: 403 })
  await expect(classifyApiError(path, throttled)).resolves.toMatchObject({
    name: 'ApiThrottleError', status: 429, retryAfterSeconds: 8,
  })
  expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(1)
})

it('preserves app auth handling for other plain-text Basic responses', async () => {
  const event = vi.spyOn(window, 'dispatchEvent')
  const response = authResponse('Authentication required', {
    status: 401,
    headers: { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Basic realm="fixture"' },
  })

  await expect(classifyApiError(path, response)).resolves.toBeInstanceOf(ApiAuthError)
  expect(event.mock.calls.filter(([value]) => value.type === AUTH_ERROR_EVENT)).toHaveLength(1)
})

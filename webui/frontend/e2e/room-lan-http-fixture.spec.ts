import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test.use({
  serviceWorkers: 'block',
  trace: 'off',
  launchOptions: {
    executablePath: process.env.OSWARM_FIXTURE_CHROMIUM,
    args: ['--no-sandbox', '--disable-gpu', '--no-proxy-server', '--host-resolver-rules=MAP room-fixture.test 127.0.0.1'],
  },
})

test('LAN HTTP room sends recover the same receipt across a lost response and reload', async ({ page, baseURL }, info) => {
  test.skip(!process.env.OSWARM_FIXTURE_ROOM, 'Run through the isolated Django room browser fixture.')
  const origin = new URL(baseURL!).origin
  const preview = 'http://127.0.0.1:' + new URL(origin).port
  const backend = process.env.OSWARM_FIXTURE_BACKEND!
  const roomId = process.env.OSWARM_FIXTURE_ROOM!
  const security = process.env.OSWARM_FIXTURE_CSRF!
  const session = process.env.OSWARM_FIXTURE_SESSION!
  const stamp = JSON.parse(readFileSync('dist/oswarm-build.json', 'utf8'))
  const assets = [...readFileSync('dist/index.html', 'utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)]
    .map(match => match[1])
  const requests: { request_id: string; agent_id: string; input: string }[] = []
  let blockLookup = false
  let droppedLookups = 0
  await page.setViewportSize({ width: 805, height: 419 })
  await page.context().addCookies([
    { url: origin, name: 'sessionid', value: session, httpOnly: true },
    { url: origin, name: 'csrftoken', value: security },
  ])
  await page.context().routeWebSocket('**/*', socket => socket.onMessage(() => {}))
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (request.isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: preview + '/', headers: { cookie: '' } }) })
    if (url.pathname.startsWith('/assets/')) return route.fulfill({ path: 'dist' + url.pathname })
    if (url.pathname === '/v1/system/build/') return route.fulfill({ json: {
      frontend: { assets }, manifest: { source_revision_full: stamp.revision,
        dist: { status: 'compatible', payload: stamp.payload, sha256: stamp.payload } },
    } })
    if (url.pathname.startsWith('/v1/rooms/') || url.pathname.startsWith('/v1/chat/jobs/')) {
      const isSubmission = url.pathname.endsWith('/turns/') && request.method() === 'POST'
      if (url.pathname === '/v1/chat/jobs/' && blockLookup) {
        droppedLookups++
        return route.abort()
      }
      const response = await route.fetch({
        url: backend + url.pathname + url.search,
        headers: { ...request.headers(), origin: backend, cookie: 'sessionid=' + session + '; csrftoken=' + security },
        maxRetries: 0,
      })
      if (isSubmission) {
        expect(response.status()).toBe(202)
        requests.push(request.postDataJSON())
        if (requests.length === 1) {
          blockLookup = true
          return route.abort()
        }
        blockLookup = false
      }
      return route.fulfill({ response })
    }
    return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
  })

  await page.goto('/rooms/' + roomId)
  await expect(page.getByRole('heading', { name: 'Fixture HTTP room' })).toBeVisible()
  expect(await page.evaluate(() => ({ secure: window.isSecureContext, randomUUID: typeof crypto.randomUUID })))
    .toEqual({ secure: false, randomUUID: 'undefined' })
  const draft = page.getByRole('textbox', { name: 'Message to selected room agent' })
  const send = page.getByRole('button', { name: 'Send room message' })
  await draft.fill('Return the harmless room fixture result.')
  await send.click()
  await expect.poll(() => requests.length).toBe(1)
  const recovery = page.getByRole('region', { name: 'Unresolved room send' })
  await expect(recovery.getByText(/Delivery unconfirmed/)).toBeVisible()
  await expect(draft).toHaveValue('Return the harmless room fixture result.')
  const target = page.getByLabel('Send to room member')
  await target.selectOption('reviewer')
  await draft.fill('Keep this second agent draft until I send it.')
  await expect(send).toBeDisabled()
  await target.selectOption('api_agent')
  await draft.fill('Revised first agent draft')
  await target.selectOption('reviewer')
  await expect(draft).toHaveValue('Keep this second agent draft until I send it.')
  await page.reload()
  await expect(recovery.getByText(/Delivery unconfirmed/)).toBeVisible()
  await target.selectOption('reviewer')
  await expect(draft).toHaveValue('Keep this second agent draft until I send it.')
  await expect.poll(() => droppedLookups).toBeGreaterThanOrEqual(2)
  await expect(send).toBeDisabled()
  await page.screenshot({ path: info.outputPath('room-unresolved-other-agent-805.png') })
  await recovery.getByRole('button', { name: 'Retry original send' }).click()
  await expect.poll(() => requests.length).toBe(2)
  expect(requests[0].request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(requests[1]).toEqual(requests[0])
  expect(requests[1].agent_id).toBe('api_agent')
  await expect(recovery).toHaveCount(0)
  await expect(draft).toHaveValue('Keep this second agent draft until I send it.')
  await expect(page.getByText('ROOM-OK', { exact: true })).toBeVisible()
  await expect(send).toBeEnabled()
  await send.click()
  await expect.poll(() => requests.length).toBe(3)
  expect(requests[2].agent_id).toBe('reviewer')
  expect(requests[2].request_id).not.toBe(requests[0].request_id)
  await expect(page.getByText('REVIEW-OK', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('ROOM-OK', { exact: true })).toHaveCount(1)
  await expect(page.getByText('REVIEW-OK', { exact: true })).toHaveCount(1)
  await expect(page.getByText('Return the harmless room fixture result.', { exact: true })).toHaveCount(1)
  await expect(page.getByText('Keep this second agent draft until I send it.', { exact: true })).toHaveCount(1)
  await expect(draft).toHaveValue('Revised first agent draft')
  await page.screenshot({ path: info.outputPath('room-cross-agent-recovered-805.png') })
})

import { existsSync, readFileSync } from 'node:fs'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

const session = 'synthetic-reply-session'
const first = { id: 'db-1', role: 'assistant', text: 'First root has a quote', version: 'first' }
const second = { id: 'db-2', role: 'assistant', text: 'Second root', version: 'second' }
const child = { id: 'db-3', role: 'user', text: 'Existing reply', version: 'child', parent: first.id }
const streamed = { id: 'db-4', role: 'assistant', text: 'Just streamed answer', version: 'streamed' }
const rows = [
  { role: first.role, content: first.text, reply_link: { id: first.id } },
  { role: child.role, content: child.text, reply_link: { id: child.id, root: first.id, parent: first.id } },
  ...Array.from({ length: 12 }, (_, index) => ({ role: 'assistant', content: `Timeline entry ${index}` })),
  { role: second.role, content: second.text, reply_link: { id: second.id } },
  { role: streamed.role, content: streamed.text, reply_link: { id: streamed.id } },
]
type Send = { kind: string; conversationId: string; message: string; client_send_id: string; params: Record<string, unknown> }

async function setup(page: Page, baseURL: string, agent = 'api_agent', initialRows = rows) {
  const origin = new URL(baseURL).origin
  let websocket: WebSocketRoute | undefined
  let socketConnections = 0
  let stale = false
  let owner = 'synthetic-account-a'
  let projectionGate: Promise<void> | undefined
  let firstRoot = first
  const liveRows: typeof rows = []
  const liveThread: Array<{ id: string; role: string; text: string; version: string; parent: string }> = []
  const frame = (data: unknown, conversationId = session) =>
    websocket?.send(JSON.stringify({ kind: 'spa.frame', conversationId, data }))
  const committed = new Set<string>()
  const jobLaunches: Array<{ request_id: string; conversation_id: string; input: string }> = []
  let jobsVisible = false
  const jobReceipt = (launch: typeof jobLaunches[number]) => ({
    ...launch, id: 'job-' + launch.request_id, agent_id: 'api_agent', status: 'completed',
    cancel_requested: false, output_text: 'Synthetic job result', error: '', kind: 'api',
  })
  const sends: Send[] = []
  const manifestPath = new URL('../dist/oswarm-build.json', import.meta.url)
  const stamp = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null
  const html = stamp ? readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8') : ''
  const assets = Array.from(html.matchAll(/assets\/([^"' ]+\.(?:js|css))/g), match => `assets/${match[1]}`)
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (route.request().isNavigationRequest()) return route.fulfill({ response: await route.fetch({ url: origin + '/' }) })
    if (url.pathname.startsWith('/assets/')) return route.continue()
    if (url.pathname === '/v1/system/build/' && stamp) {
      return route.fulfill({ json: { frontend: { assets }, manifest: {
        source_revision_full: stamp.revision,
        dist: { payload: stamp.payload, sha256: stamp.index, status: 'compatible' },
      } } })
    }
    if (url.pathname === '/v1/chat/composer-receipts/') {
      const expected = route.request().headers()['x-chat-draft-owner']
      if (expected && expected !== owner) return route.fulfill({ status: 403, json: {} })
      const submission = url.searchParams.get('submission')
      const transport = url.searchParams.get('transport')
      const hasJob = jobsVisible && jobLaunches.some(launch => launch.request_id === submission)
      return route.fulfill({ json: { owner, principal: 'synthetic-operator',
        committed: submission && (transport === 'job' ? hasJob : committed.has(submission)) ? {
          submission, conversation: url.searchParams.get('conversation'), seat: agent,
          ...(transport === 'job' ? { job_id: 'job-' + submission } : { message_id: 42 }),
        } : null,
      } })
    }
    if (url.pathname === '/v1/chat/jobs/') {
      if (route.request().method() === 'POST') {
        jobLaunches.push(route.request().postDataJSON())
        return route.abort()
      }
      const requestId = url.searchParams.get('request_id')
      return route.fulfill({ json: { jobs: jobsVisible
        ? jobLaunches.filter(launch => !requestId || launch.request_id === requestId).map(jobReceipt) : [] } })
    }
    if (url.pathname === '/v1/chat/attachments/') {
      return route.fulfill({ json: { id: 'synthetic-upload', filename: 'draft-file.txt', content_type: 'text/plain', size: 14 } })
    }
    if (url.pathname.startsWith('/chat/thread')) {
      return route.fulfill({ json: { agent_id: agent, kind: agent === 'api_agent' ? 'api' : 'cli',
        conversation_id: url.searchParams.get('conversation_id'), messages: [...initialRows, ...liveRows], summaries: [] } })
    }
    if (url.pathname.startsWith('/chat/replies')) {
      const requested = url.searchParams.get('message_id')
      if (requested && projectionGate) await projectionGate
      const root = requested === streamed.id ? first.id : requested
      if (stale && root === second.id) return route.fulfill({ status: 404, json: { error: 'Not found' } })
      return route.fulfill({ json: {
        root, messages: root === first.id
          ? [firstRoot, { ...child, replyable: firstRoot.version === first.version }, streamed, ...liveThread]
          : root === second.id ? [second] : [],
        quotes: firstRoot.version === first.version ? { [child.id]: 'a quote' } : {},
        reply_counts: { [first.id]: 1 + liveThread.filter(row => row.role === 'user').length },
      } })
    }
    if (url.pathname.startsWith('/v1/cli-agents')) return route.fulfill({
      json: { rail: [{ id: 'codey', name: 'Codey', kind: 'cli', cli: 'codex' }],
        seat_capabilities: { api: { background: { enabled: true, reason: '' } } } },
    })
    if (url.pathname.startsWith('/v1/preferences')) return route.fulfill({
      json: { object: 'user_preferences', principal: 'synthetic-operator', values: {} },
    })
    if (url.pathname === '/health') return route.fulfill({ json: { status: 'ok' } })
    return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
  })
  await page.context().routeWebSocket('**/*', route => {
    if (new URL(route.url()).pathname !== '/ws/spa/') { void route.close(); return }
    websocket = route
    socketConnections++
    route.onMessage(frame => {
      const value = JSON.parse(String(frame))
      if (value.kind === 'chat.send') sends.push(value)
    })
  })
  await page.goto(`/chat?blueprint=${agent}&session=${session}`)
  return {
    sends,
    jobLaunches,
    connections: () => socketConnections,
    disconnect: () => websocket?.close(),
    revealJobs() { jobsVisible = true },
    stale() { stale = true },
    changeFirst() { firstRoot = { ...first, text: 'Edited original', version: 'changed' } },
    pauseProjection() {
      let resume: () => void = () => {}
      projectionGate = new Promise<void>(resolve => { resume = resolve })
      return () => { projectionGate = undefined; resume() }
    },
    refuseReply(id: string) { frame({ type: 'reply_refused', submission: id }) },
    echoReply(send: Send) {
      const userId = 'a'.repeat(32)
      const answerId = 'b'.repeat(32)
      const attrs = (id: string, parent: string) =>
        'data-message-id="' + id + '" data-parent-id="' + parent + '" data-root-id="' + first.id + '"'
      liveThread.push({ id: userId, role: 'user', text: send.message, version: 'sent', parent: first.id })
      liveRows.push({ role: 'user', content: send.message, reply_link: { id: userId, parent: first.id, root: first.id } })
      frame('<div id="message-list" hx-swap-oob="beforeend"><div class="user-message" ' +
        attrs(userId, first.id) + '>' + send.message + '</div></div>')
      frame('<div id="message-list" hx-swap-oob="beforeend"><div id="message-response-' + answerId +
        '" ' + attrs(answerId, userId) + '></div></div>')
      return {
        chunk() {
          frame('<div hx-swap-oob="beforeend:#message-response-' + answerId + '">Branch token</div>')
          frame('<div id="message-list" hx-swap-oob="beforeend">' +
            '<div class="user-message">Main timeline frame processed</div></div>')
        },
        fail() {
          frame('<div id="message-response-' + answerId + '" hx-swap-oob="true" data-response-error="true">' +
            'The provider could not complete the reply.</div>')
        },
        finish() {
          const text = 'The latest focused answer is visible.'
          liveThread.push({ id: answerId, role: 'assistant', text, version: 'answer', parent: userId })
          liveRows.push({ role: 'assistant', content: text, reply_link: { id: answerId, parent: userId, root: first.id } })
          frame('<div id="message-response-' + answerId + '" hx-swap-oob="true" ' +
            attrs(answerId, userId) + '>' + text + '</div>')
        },
      }
    },
    account(next: string) { owner = next },
    commitWithoutNotification(id: string) { committed.add(id) },
    receipt(id: string, conversationId = session, type = 'remote_history_committed') {
      if (type === 'remote_history_committed' && conversationId === session) committed.add(id)
      websocket?.send(JSON.stringify({ kind: 'spa.frame', conversationId, data: { type, client_send_id: id } }))
    },
  }
}

test.use({
  serviceWorkers: 'block',
  launchOptions: { executablePath: process.env.OS_CHROME_PATH, args: ['--no-sandbox'] },
})

for (const width of [390, 1440]) {
  test(`focuses replies and keeps drafts and acknowledgements scoped at ${width}px`, async ({ page, baseURL }) => {
    test.setTimeout(180_000)
    await page.setViewportSize({ width, height: 844 })
    const fixture = await setup(page, baseURL!)
    const timeline = page.getByRole('log', { name: 'Conversation' })
    const channel = page.getByRole('textbox', { name: 'Chat message' })
    const reply = page.getByRole('textbox', { name: 'Thread reply' })
    const pane = page.getByRole('region', { name: 'Reply thread' })
    const back = page.getByRole('button', { name: 'Back to conversation' })
    const count = page.getByRole('button', { name: '1 reply', exact: true })
    await channel.fill('Channel draft')
    await count.scrollIntoViewIfNeeded()
    const timelineTop = await timeline.evaluate(node => node.scrollTop)
    await count.click()
    await expect(pane.getByText(first.text)).toBeVisible()
    await expect(timeline.getByText('Timeline entry 6')).toHaveCount(0)
    await reply.fill('First thread draft')
    await back.click()
    await expect(count).toBeFocused()
    await expect.poll(() => timeline.evaluate(node => node.scrollTop)).toBe(timelineTop)
    await expect(channel).toHaveValue('Channel draft')

    await expect(timeline.getByText(child.text)).toHaveCount(0)
    await count.click()
    await expect(reply).toHaveValue('First thread draft')
    await pane.getByRole('button', { name: 'Go to quoted message · a quote' }).click()
    await expect(pane.locator('[data-reply-message-id="db-1"]')).toBeFocused()
    await pane.locator('li').filter({ hasText: child.text }).getByRole('button', { name: 'Reply', exact: true }).click()
    await expect(reply).toBeFocused()
    await reply.press('Enter')
    await expect.poll(() => fixture.sends.length).toBe(1)
    const sent = fixture.sends[0]
    expect(sent.message).toBe('First thread draft')
    expect(sent.params.reply_to).toMatchObject({ parent: child.id, conversation: session, version: child.version })
    for (const key of ['new_session', 'scale_out', 'inference_index']) expect(sent.params).not.toHaveProperty(key)
    await expect(reply).toHaveValue('First thread draft')
    await reply.fill('Changed draft')
    await reply.fill('First thread draft')
    fixture.receipt(sent.client_send_id)
    await expect(reply).toHaveValue('First thread draft')
    await reply.press('Enter')
    await expect.poll(() => fixture.sends.length).toBe(2)
    const next = fixture.sends[1]
    expect(next.client_send_id).not.toBe(sent.client_send_id)
    fixture.receipt(next.client_send_id, 'wrong-conversation')
    await expect(reply).toHaveValue('First thread draft')
    fixture.receipt(next.client_send_id)
    await expect(reply).toHaveValue('')
    await reply.fill('After acknowledgement')
    fixture.receipt(next.client_send_id)
    await expect(reply).toHaveValue('After acknowledgement')
    await back.click()

    const bubble = timeline.getByText(second.text)
    await bubble.evaluate(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
    await bubble.click({ button: 'right' })
    await page.getByTestId('context-menu-reply').click()
    await expect(pane.getByText(second.text)).toBeVisible()
    await expect(reply).toHaveValue('')
    await reply.fill('Second draft')
    await reply.press('Escape')
    await expect(channel).toHaveValue('Channel draft')
    await count.click()
    await expect(reply).toHaveValue('After acknowledgement')
    await back.click()
    const liveRow = timeline.locator('[data-message-key]').filter({ hasText: streamed.text })
    await liveRow.hover()
    await liveRow.getByTestId('message-reply-action').click()
    await expect(pane.getByText(first.text)).toBeVisible()
    await expect(reply).toHaveValue('After acknowledgement')
    await expect(page.getByTestId('composer-reply-strip')).toContainText(streamed.text)
    await back.click()

    fixture.stale()
    await bubble.click({ button: 'right' })
    await page.getByTestId('context-menu-reply').click()
    await expect(reply).toHaveValue('Second draft')
    await expect(pane.getByText('The original message is unavailable.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Send reply' })).toBeDisabled()
    await reply.press('Enter')
    expect(fixture.sends).toHaveLength(2)
  })
}

test('omits all focused reply actions on an unsupported route', async ({ page, baseURL }) => {
  const fixture = await setup(page, baseURL!, 'codey')
  const bubble = page.getByText(first.text, { exact: true })
  await bubble.hover()
  await expect(page.getByRole('button', { name: '1 reply', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reply', exact: true })).toHaveCount(0)
  await bubble.click({ button: 'right' })
  await expect(page.getByTestId('context-menu-copy')).toBeVisible()
  await expect(page.getByTestId('context-menu-reply')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Reply thread' })).toHaveCount(0)
  expect(fixture.sends).toEqual([])
})


async function expectStoredEdit(page: Page, text: string) {
  await expect.poll(() => page.evaluate(expected => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open('oswarm-recoverable-drafts', 1)
    open.onupgradeneeded = () => open.transaction?.abort()
    open.onerror = () => resolve(false)
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction('drafts').objectStore('drafts').getAll()
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        db.close()
        resolve(request.result.some(row => row.revisions?.some((copy: { text: string }) => copy.text === expected)))
      }
    }
  }), text)).toBe(true)
}

test('ordinary composer on LAN HTTP survives reload and consumes only the exact saved revision', async ({ page, baseURL }) => {
  test.setTimeout(180_000)
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined })
  })
  const fixture = await setup(page, baseURL!)
  const channel = page.getByRole('textbox', { name: 'Chat message' })
  await channel.fill('Ordinary draft')
  await expectStoredEdit(page, 'Ordinary draft')
  await channel.press('Enter')
  await expect.poll(() => fixture.sends.length).toBe(1)
  const first = fixture.sends[0]
  expect(first.client_send_id).toMatch(/^[a-f0-9-]{36}$/)
  await expect(channel).toHaveValue('Ordinary draft')
  await channel.fill('Second revision')
  await expectStoredEdit(page, 'Second revision')
  await channel.fill('Ordinary draft')
  await expectStoredEdit(page, 'Ordinary draft')
  fixture.commitWithoutNotification(first.client_send_id)
  const beforeReconnect = fixture.connections()
  await fixture.disconnect()
  await expect.poll(fixture.connections, { timeout: 30_000 }).toBeGreaterThan(beforeReconnect)
  expect(fixture.sends).toHaveLength(1)
  await page.reload({ waitUntil: 'commit' })
  await expect(channel).toHaveValue('Ordinary draft')
  expect(fixture.sends).toHaveLength(1)
  const other = await page.context().newPage()
  await other.goto(page.url(), { waitUntil: 'commit' })
  const secondTab = other.getByRole('textbox', { name: 'Chat message' })
  await expect(secondTab).toHaveValue('Ordinary draft')
  await page.bringToFront()
  await expect(channel).toHaveValue('Ordinary draft')
  await channel.fill('Tab A copy')
  await expect(channel).toHaveValue('Tab A copy')
  await other.bringToFront()
  await expect(secondTab).toHaveValue('Ordinary draft')
  await secondTab.fill('Tab B copy')
  await expectStoredEdit(other, 'Tab B copy')
  await expect(secondTab).toHaveValue('Tab B copy')
  await page.bringToFront()
  await page.reload({ waitUntil: 'commit' })
  await expect(page.getByText('Another edit is saved in this conversation.')).toBeVisible()
  await expect(channel).toHaveValue('Tab B copy')
  await channel.press('Enter')
  await expect.poll(() => fixture.sends.length).toBe(2)
  fixture.commitWithoutNotification(fixture.sends[1].client_send_id)
  await expect(channel).toHaveValue('Tab A copy')
  await expect(secondTab).toHaveValue('Tab A copy')
  fixture.account('synthetic-account-b')
  await other.evaluate(() => window.dispatchEvent(new StorageEvent('storage', {
    key: 'os.agentMessageDraftsPrincipal', newValue: 'synthetic-account-b',
  })))
  await expect(secondTab).toHaveValue('')
  expect(fixture.sends).toHaveLength(2)
})


test('explicit Background work owns its job receipt and cannot consume another draft', async ({ page, baseURL }) => {
  test.setTimeout(180_000)
  if (process.env.OSWARM_TEST_LOOPBACK_ONLY === '1') {
    // This fixture replaces the application transport. Chromium reports
    // offline in a loopback-only namespace even though the fixture is reachable.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    })
  }
  const fixture = await setup(page, baseURL!)
  const input = page.getByRole('textbox', { name: 'Chat message' })
  const toggle = page.getByTestId('background-work-toggle')
  const run = page.getByRole('button', { name: 'Run in background' })
  await input.fill('Background draft')
  await expectStoredEdit(page, 'Background draft')
  await toggle.click()
  await run.click()
  await expect.poll(() => fixture.jobLaunches.length).toBe(1)
  expect(fixture.jobLaunches[0]).toMatchObject({ conversation_id: session, input: 'Background draft' })
  expect(fixture.sends).toHaveLength(0)
  await page.getByRole('button', { name: 'Close background work' }).click()
  await input.fill('New revision')
  await expectStoredEdit(page, 'New revision')
  await input.fill('Background draft')
  await expectStoredEdit(page, 'Background draft')
  await page.reload({ waitUntil: 'commit' })
  await expect(input).toHaveValue('Background draft')
  const pending = page.getByText('Delivery could not be confirmed. Check the conversation before sending again.')
  await expect(pending).toBeVisible()
  fixture.revealJobs()
  await expect(pending).toHaveCount(0)
  expect(fixture.jobLaunches).toHaveLength(1)
  await input.fill('Second background draft')
  await toggle.click()
  await run.click()
  await expect.poll(() => fixture.jobLaunches.length).toBe(2)
  await page.getByRole('button', { name: 'Close background work' }).click()
  await expect(input).toHaveValue('')
  expect(fixture.sends).toHaveLength(0)

  await input.fill('Draft with files')
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'draft-file.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic file'),
  })
  await expect(page.getByText('draft-file.txt', { exact: true })).toBeVisible()
  await toggle.click()
  await expect(run).toBeDisabled()
  await page.reload({ waitUntil: 'commit' })
  await expect(input).toHaveValue('Draft with files')
  await expect(page.getByText('draft-file.txt', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Remove draft-file.txt' }).click()
  await expect(page.getByText('draft-file.txt', { exact: true })).toHaveCount(0)
  await expect(input).toHaveValue('Draft with files')
  expect(fixture.jobLaunches).toHaveLength(2)
  expect(fixture.sends).toHaveLength(0)
})

test('an unconfirmed attachment send cannot be repeated from its saved revision', async ({ page, baseURL }) => {
  const fixture = await setup(page, baseURL!)
  const input = page.getByRole('textbox', { name: 'Chat message' })
  await input.fill('Draft with an attachment')
  await page.locator('input[type=file]').first().setInputFiles({
    name: 'draft-file.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic file'),
  })
  await expect(page.getByText('draft-file.txt', { exact: true })).toBeVisible()
  await expect(page.getByTestId('attachment-uploading')).toHaveCount(0)
  await input.press('Enter')
  await expect.poll(() => fixture.sends.length).toBe(1)
  await expect(page.getByText('Delivery could not be confirmed.', { exact: false })).toBeVisible()
  await page.waitForTimeout(6500)
  await expect(page.getByRole('button', { name: 'Retry sending message' })).toHaveCount(0)
  await input.press('Enter')
  await page.reload({ waitUntil: 'commit' })
  await expect(input).toHaveValue('Draft with an attachment')
  await expect(page.getByText('Delivery could not be confirmed.', { exact: false })).toBeVisible()
  expect(fixture.sends).toHaveLength(1)
})

for (const [width, height] of [[390, 844], [805, 419], [1028, 768], [1440, 900]]) {
  test('keeps the focused reply usable at ' + width + '×' + height, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height })
    const fixture = await setup(page, baseURL!)
    const timeline = page.getByRole('log', { name: 'Conversation' })
    const original = timeline.locator('[data-message-key]').filter({ hasText: first.text })
    const pane = page.getByRole('region', { name: 'Reply thread' })
    const thread = pane.getByRole('log', { name: 'Thread messages' })
    const back = pane.getByRole('button', { name: 'Back to conversation' })
    const input = page.getByRole('textbox', { name: 'Thread reply' })
    const send = page.getByRole('button', { name: 'Send reply' })
    const answer = 'The latest focused answer is visible.'
    await expect(timeline.getByText(child.text)).toHaveCount(0)
    await original.getByRole('button', { name: '1 reply', exact: true }).click()
    await input.fill('A focused reply from the browser.')
    await expect(send).toBeEnabled()
    await send.click()
    await expect.poll(() => fixture.sends.length).toBe(1)
    const outbound = fixture.sends[0]
    expect(outbound.params.reply_to).toMatchObject({ parent: first.id, version: first.version })
    fixture.receipt(outbound.client_send_id)
    const response = fixture.echoReply(outbound)
    if (width === 805) {
      await expect(thread.getByText(outbound.message)).toBeVisible()
      await back.click()
      await expect(original.getByRole('button', { name: '2 replies', exact: true })).toBeVisible()
      response.chunk()
      await expect(timeline.getByText('Main timeline frame processed')).toBeVisible()
      await expect(timeline.getByText('Branch token')).toHaveCount(0)
      await original.getByRole('button', { name: '2 replies', exact: true }).click()
    }
    response.finish()
    await expect(thread.getByText(answer)).toBeInViewport()
    await expect(back).toBeInViewport()
    await expect(send).toBeInViewport()
    await expect(input).toBeInViewport()
    const inputWidth = (await input.boundingBox())!.width
    const formWidth = (await page.getByRole('form', { name: 'Focused reply' }).boundingBox())!.width
    expect(inputWidth / formWidth).toBeGreaterThan(0.7)
    const geometry = await thread.evaluate(node => ({
      scrollerWidth: node.clientWidth, scrollWidth: node.scrollWidth,
      documentWidth: document.documentElement.scrollWidth, viewport: window.innerWidth,
      gapAfterLast: node.scrollHeight - node.clientHeight - node.scrollTop,
    }))
    expect(geometry.scrollWidth).toBe(geometry.scrollerWidth)
    expect(geometry.documentWidth).toBe(geometry.viewport)
    expect(geometry.gapAfterLast).toBeLessThan(2)
    console.log(JSON.stringify({ width, height, inputWidth, formWidth, ...geometry }))
    const evidence = process.env.OS_FOCUSED_REPLY_SCREENSHOTS
    if (evidence) await page.screenshot({ path: evidence + '/focused-' + width + '.png' })
    if (width === 805) {
      await thread.evaluate(node => { node.scrollTop = 0 })
      await expect(thread.getByText(first.text)).toBeInViewport()
      const refreshed = page.waitForResponse(response => response.url().includes('message_id=db-1'))
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await refreshed
      await expect(thread.getByText(first.text)).toBeInViewport()
      await expect(back).toBeInViewport()
    }
    await back.click()
    await expect(original.getByRole('button', { name: '2 replies', exact: true })).toBeFocused()
    await expect(timeline.getByText(outbound.message)).toHaveCount(0)
    await expect(timeline.getByText(answer)).toHaveCount(0)
  })
}

test('revalidates a kept draft without a false stale warning and can recover an actual refusal', async ({ page, baseURL }) => {
  const fixture = await setup(page, baseURL!)
  await page.getByRole('button', { name: '1 reply', exact: true }).click()
  const pane = page.getByRole('region', { name: 'Reply thread' })
  const input = page.getByRole('textbox', { name: 'Thread reply' })
  const send = page.getByRole('button', { name: 'Send reply' })
  await input.fill('Keep this draft.')
  await expect(send).toBeEnabled()
  const resume = fixture.pauseProjection()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  try {
    await expect(send).toBeDisabled()
    await expect(pane.getByText(first.text)).toBeVisible()
    await expect(page.getByText('The original changed. Review the reply target.')).toHaveCount(0)
  } finally {
    resume()
  }
  await expect(input).toHaveValue('Keep this draft.')
  await expect(send).toBeEnabled()
  await send.click()
  await expect.poll(() => fixture.sends.length).toBe(1)
  const submission = fixture.sends[0].client_send_id
  await expect(send).toBeDisabled()
  fixture.refuseReply('another-submission')
  await expect(send).toBeDisabled()
  await pane.getByRole('button', { name: 'Back to conversation' }).click()
  fixture.changeFirst()
  fixture.refuseReply(submission)
  await page.getByRole('button', { name: '1 reply', exact: true }).click()
  await expect(pane.getByText('Edited original')).toBeVisible()
  await expect(pane.locator('li').filter({ hasText: child.text })
    .getByRole('button', { name: 'Reply', exact: true })).toBeDisabled()
  await expect(page.getByText('The original changed. Review the reply target.')).toBeVisible()
  await expect(input).toHaveValue('Keep this draft.')
  await expect(send).toBeDisabled()
  await pane.getByRole('button', { name: 'Reply', exact: true }).first().click()
  await expect(send).toBeEnabled()
  await send.click()
  await expect.poll(() => fixture.sends.length).toBe(2)
  expect(fixture.sends[1].client_send_id).not.toBe(submission)
  expect(fixture.sends[1].params.reply_to).toMatchObject({ parent: first.id, version: 'changed' })
})

test('keeps a provider error with its accepted reply', async ({ page, baseURL }) => {
  const fixture = await setup(page, baseURL!)
  await page.getByRole('button', { name: '1 reply', exact: true }).click()
  const pane = page.getByRole('region', { name: 'Reply thread' })
  const input = page.getByRole('textbox', { name: 'Thread reply' })
  await input.fill('An accepted reply')
  await page.getByRole('button', { name: 'Send reply' }).click()
  await expect.poll(() => fixture.sends.length).toBe(1)
  const outbound = fixture.sends[0]
  fixture.receipt(outbound.client_send_id)
  fixture.echoReply(outbound).fail()
  const accepted = pane.locator('li').filter({ hasText: outbound.message })
  const error = 'The provider could not complete the reply.'
  await expect(accepted.getByText(error)).toBeVisible()
  await expect(input).toHaveValue('')
  await pane.getByRole('button', { name: 'Back to conversation' }).click()
  await expect(page.getByRole('log', { name: 'Conversation' }).getByText(error)).toHaveCount(0)
})


for (const width of [320, 390, 1440]) {
  for (const scale of width === 1440 ? [1] : [1, 1.5]) {
    test(`actual message action rows fit at ${width}px and ${scale}x labels`, async ({ page, baseURL }, info) => {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 850 })
      await page.addInitScript(() => {
        localStorage.setItem('os.actionRowLabels', '1')
        localStorage.setItem('swarm_theme', 'dark')
      })
      const { sends } = await setup(page, baseURL!, 'api_agent', [
        { role: 'user', content: 'Responsive action proof request', reply_link: { id: 'fit-user' } },
        { role: 'assistant', content: 'Responsive action proof answer', reply_link: { id: 'fit-reply' } },
      ])
      await page.evaluate((textScale) => {
        document.documentElement.style.fontSize = `${16 * textScale}px`
      }, scale)
      const actionRows = page.getByTestId('os-message-row-actions')
      await expect(actionRows).toHaveCount(2)
      for (const row of await actionRows.all()) {
        await row.scrollIntoViewIfNeeded()
        if (width === 1440) await row.locator('xpath=..').hover()
        await expect(row.getByRole('button', {name: 'Reply to message'})).toBeVisible()
        await expect(row.getByRole('button', {name: 'Compress to here'})).toBeVisible()
        const metrics = await row.evaluate(el => {
          const bounds = el.getBoundingClientRect()
          const transcript = el.closest('.os-chat-transcript')?.getBoundingClientRect()
          const left = Math.max(0, bounds.left, transcript?.left ?? 0)
          const right = Math.min(window.innerWidth, bounds.right, transcript?.right ?? window.innerWidth)
          return {
            width: el.clientWidth, scroll: el.scrollWidth,
            offscreen: [...el.querySelectorAll('button')].filter(b => {
              const box = b.getBoundingClientRect()
              const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
              return box.width <= 0 || box.left < left - 1 || box.right > right + 1
                || b.scrollWidth > b.clientWidth + 1 || !hit || !b.contains(hit)
            }).map(b => b.getAttribute('aria-label') || b.title),
          }
        })
        expect(metrics.width, 'row has real layout').toBeGreaterThan(0)
        expect(metrics.scroll, 'action row must not scroll horizontally').toBeLessThanOrEqual(metrics.width + 1)
        expect(metrics.offscreen, 'all named buttons and their content fit and can receive a pointer').toEqual([])
      }
      expect(sends).toEqual([])
      await page.screenshot({path: info.outputPath('message-action-fit.png')})
    })
  }
}

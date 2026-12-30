import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { assertTouchTargets } from './touch-targets'
import { readFile } from 'node:fs/promises'

const sessionA = 'fixture-session-a'
const sessionB = 'fixture-session-b'
const first = 'Queue the first follow-up'
const second = 'Queue the second follow-up'

type ClientFrame = {
  kind: string
  conversationId: string
  message?: string
  type?: string
  turn_id?: string
  agent?: string
}

const routeFor = (session: string, remoteId?: string) => remoteId
  ? `/chat?remote=${encodeURIComponent(remoteId)}&session=${encodeURIComponent(session)}`
  : `/chat?blueprint=codey&session=${encodeURIComponent(session)}`

// Only static files from the built SPA reach the preview server. Contacts with
// the backend use fully synthetic HTTP and WebSocket responses.
async function openFixture(page: Page, baseURL: string, remoteId?: string, initialSession: string = sessionA) {
  let currentRemoteId = remoteId
  let currentSession = initialSession
  const conversationId = (session: string, specificRemote = currentRemoteId) => specificRemote
    ? 'remote-' + specificRemote + (session ? '-' + session : '')
    : session
  const currentAgentId = () => currentRemoteId ? 'remote_harness' : 'codey'
  const origin = new URL(baseURL).origin
  const frames: ClientFrame[] = []
  const threadAgents: string[] = []
  let socket: WebSocketRoute | undefined
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (route.request().isNavigationRequest() || url.pathname.startsWith('/assets/')) {
      return route.continue()
    }
    if (url.pathname === '/chat/thread' || url.pathname.startsWith('/chat/thread/')) {
      threadAgents.push(url.searchParams.get('agent') || '')
      return route.fulfill({
        json: {
          agent_id: currentAgentId(), kind: currentRemoteId ? 'remote' : 'cli',
          conversation_id: url.searchParams.get('conversation_id'),
          messages: [], summaries: [],
        },
      })
    }
    if (url.pathname.startsWith('/v1/cli-agents')) {
      return route.fulfill({ json: { rail: [{ id: 'codey', name: 'Codey', kind: 'cli' }] } })
    }
    if (url.pathname === '/health') return route.fulfill({ json: { status: 'ok' } })
    return route.fulfill({ json: { data: [], configured: [], kinds: [] } })
  })
  await page.context().routeWebSocket('**/*', (route) => {
    if (new URL(route.url()).pathname !== '/ws/spa/') {
      void route.close()
      return
    }
    socket = route
    route.onMessage((message) => frames.push(JSON.parse(String(message))))
  })

  const serverFrame = (session: string, data: unknown) => {
    if (!socket) throw new Error('The SPA did not open its chat socket')
    socket.send(JSON.stringify({ kind: 'spa.frame', conversationId: session, data }))
  }

  async function waitForSession(session: string) {
    await expect.poll(() => frames.some(
      (frame) => frame.kind === 'subscribe' && frame.conversationId === conversationId(session),
    )).toBe(true)
  }

  async function switchSession(session: string) {
    // The public SPA route is also how session links address a saved chat.
    await page.evaluate((path) => {
      history.pushState(null, '', path)
      dispatchEvent(new PopStateEvent('popstate'))
    }, routeFor(session, currentRemoteId))
    currentSession = session
    await expect(page).toHaveURL(new RegExp(`session=${session}$`))
    await waitForSession(session)
  }

  async function switchRemote(nextRemoteId: string) {
    currentRemoteId = nextRemoteId
    await page.evaluate((path) => {
      history.pushState(null, '', path)
      dispatchEvent(new PopStateEvent('popstate'))
    }, routeFor(currentSession, nextRemoteId))
    await expect(page).toHaveURL(new RegExp(`remote=${nextRemoteId}.*session=${currentSession}`))
    await waitForSession(currentSession)
  }

  const composer = page.getByRole('textbox', { name: 'Chat message' })
  const startedText = (session: string) => `Synthetic reply in progress for ${session}`
  async function typeAndSend(text: string) {
    await composer.fill(text)
    await composer.press('Enter')
  }

  async function startTurn(session: string) {
    const message = `Start ${session}`
    await typeAndSend(message)
    await expect.poll(() => frames.some(
      (frame) => frame.conversationId === conversationId(session) && frame.message === message,
    )).toBe(true)
    emitRunningTurn(session)
    await expect(page.getByRole('status', { name: /is working/i })).toBeVisible()
  }

  function turnBookend(session: string, type: 'turn_started' | 'turn_finished', turnId: string) {
    serverFrame(conversationId(session), {
      type, turn_id: turnId, agent_id: currentAgentId(),
    })
  }

  function emitRunningTurn(session: string, turnId = `turn-${session}`) {
    const responseId = `message-response-${turnId}`
    turnBookend(session, 'turn_started', turnId)
    serverFrame(conversationId(session), `<div id="message-list" hx-swap-oob="beforeend"><div id="${responseId}" class="assistant-message"></div></div>`)
    serverFrame(conversationId(session), `<div hx-swap-oob="beforeend:#${responseId}">${startedText(session)}</div>`)
  }

  function finishTurn(session: string, turnId = `turn-${session}`) {
    serverFrame(conversationId(session), `<div id="message-response-${turnId}" class="assistant-message" hx-swap-oob="true">Synthetic reply completed.</div>`)
    turnBookend(session, 'turn_finished', turnId)
  }

  await page.goto(routeFor(initialSession, remoteId))
  await waitForSession(initialSession)
  return {
    composer, switchSession, switchRemote, startTurn, emitRunningTurn, finishTurn, turnBookend, typeAndSend,
    conversationId,
    threadAgents: () => [...threadAgents],
    frames: () => [...frames],
    traffic: () => frames.filter((frame) => frame.kind === 'chat.send'),
  }
}

test.use({
  serviceWorkers: 'block',
  launchOptions: { executablePath: process.env.OS_CHROME_PATH, args: ['--no-sandbox'] },
})

for (const width of [1280, 390, 320]) {
  for (const remoteId of ['openwebui', 'herdr-east']) {
    test(`remote queue reviews only the selected message and session at ${width}px (${remoteId})`, async ({ page, baseURL }, testInfo) => {
      await page.setViewportSize({ width, height: 800 })
      const fixture = await openFixture(page, baseURL!, remoteId)
      await fixture.startTurn(sessionA)
      await fixture.typeAndSend(first)
      await fixture.typeAndSend(second)
      const rows = page.getByTestId('queued-row')
      await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])
      await testInfo.attach('queue-before-send-action', {
        body: await page.getByTestId('chat-bottom-dock').screenshot(),
        contentType: 'image/png',
      })

      await fixture.switchSession(sessionB)
      await fixture.startTurn(sessionB)
      await expect(rows).toHaveCount(0)
      await fixture.switchSession(sessionA)
      fixture.emitRunningTurn(sessionA)
      await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])

      const rowSend = rows.nth(1).getByTestId('queued-row-send')
      await rowSend.click()
      const dialog = page.getByRole('dialog', { name: 'Interrupt and send?' })
      // Production shortens IDs > 24 chars: "session …" + last 12 chars
      const fullConvId = fixture.conversationId(sessionA)
      const shortLabel = fullConvId.length > 24
        ? `session …${fullConvId.slice(-12)}`
        : fullConvId
      await expect(dialog).toContainText(shortLabel)
      await expect(dialog).toContainText(second)
      await expect(dialog).not.toContainText(first)
      await expect(dialog).not.toContainText(fixture.conversationId(sessionB))
      const keepQueued = dialog.getByRole('button', { name: 'Keep queued' })
      const interruptAndSend = dialog.getByRole('button', {
        name: `Interrupt ${shortLabel} & send`,
      })
      await expect(keepQueued).toBeFocused()
    await assertTouchTargets(testInfo, { keepQueued, interruptAndSend }, 'review-hit-regions')
      const panel = (await dialog.boundingBox())!
      for (const button of [keepQueued, interruptAndSend]) {
        const bounds = (await button.boundingBox())!
        expect(bounds.x).toBeGreaterThanOrEqual(panel.x)
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(panel.x + panel.width + 1)
      }
      await testInfo.attach('review', { body: await dialog.screenshot(), contentType: 'image/png' })

      await page.keyboard.press('Enter')
      await expect(dialog).toHaveCount(0)
      await expect(rowSend).toBeFocused()
      await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])
      await expect(page.getByRole('status', { name: /is working/i })).toBeVisible()
      expect(fixture.traffic().map(({ message }) => message)).toEqual([
        `Start ${sessionA}`, `Start ${sessionB}`,
      ])

      await rowSend.click()
      if (width === 1280) {
        await interruptAndSend.evaluate((button) => {
          button.click()
          button.click()
        })
      } else {
        await interruptAndSend.click()
      }
      await expect.poll(() => fixture.traffic().length).toBe(3)
      expect(fixture.traffic()[2]).toMatchObject({
        conversationId: fixture.conversationId(sessionA),
        type: 'cancel_turn', turn_id: `turn-${sessionA}`, agent: 'remote_harness',
      })
      await expect(rows.first()).toContainText('Sending next')
      await expect(rows.first()).toContainText(second)
      fixture.finishTurn(sessionA)
      await expect.poll(() => fixture.traffic().length).toBe(4)
      expect(fixture.traffic()[3]).toMatchObject({
        conversationId: fixture.conversationId(sessionA), message: second,
      })
      await expect(rows).toHaveText([new RegExp(first)])
      expect(fixture.traffic().filter(
        (frame) => frame.conversationId === fixture.conversationId(sessionB),
      )).toEqual([expect.objectContaining({ message: `Start ${sessionB}` })])
    })
  }
}

for (const remoteId of ['openwebui', 'herdr-east']) {
test(`remote queue Tab preserves the edit draft, Cancel restores focus, and only Save changes the item (${remoteId})`, async ({ page, baseURL }, testInfo) => {
  const fixture = await openFixture(page, baseURL!, remoteId)
  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  await fixture.typeAndSend(second)
  const rows = page.getByTestId('queued-row')
  const edit = rows.first().getByRole('button', { name: first, exact: true })
  await edit.click()
  const editor = page.getByRole('textbox', { name: 'Edit queued message' })
  await expect(editor).toBeFocused()
  await editor.fill('Discard this edit')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await expect(editor).toHaveValue('Discard this edit')
  await testInfo.attach('edit-after-tab', {
    body: await page.getByTestId('chat-bottom-dock').screenshot(),
    contentType: 'image/png',
  })
  await page.keyboard.press('Enter')
  await expect(edit).toBeFocused()
  await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])

  await edit.click()
  await editor.fill('Save this edit')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(rows.first().getByRole('button', { name: 'Save this edit', exact: true })).toBeFocused()
  await expect(rows).toHaveText([/Save this edit/, new RegExp(second)])
  expect(fixture.traffic().map(({ message }) => message)).toEqual([`Start ${sessionA}`])
})
}

for (const remoteId of ['openwebui', 'herdr-east']) {
test(`remote queue a replacement turn invalidates the review before either row can move (${remoteId})`, async ({ page, baseURL }) => {
  const fixture = await openFixture(page, baseURL!, remoteId)
  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  await fixture.typeAndSend(second)
  const rows = page.getByTestId('queued-row')
  const send = rows.nth(1).getByTestId('queued-row-send')
  await send.click()
  const dialog = page.getByRole('dialog', { name: 'Interrupt and send?' })
  await expect(dialog).toContainText(second)

  const replacement = 'fixture-replacement-turn'
  fixture.emitRunningTurn(sessionA, replacement)
  fixture.finishTurn(sessionA)
  await expect(dialog).toHaveCount(0)
  await expect(send).toBeFocused()
  await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])
  expect(fixture.traffic().map(({ message }) => message)).toEqual([`Start ${sessionA}`])

  await send.click()
  const convA = fixture.conversationId(sessionA)
  const shortA = convA.length > 24 ? `session …${convA.slice(-12)}` : convA
  await expect(dialog).toContainText(shortA)
  await expect(dialog).toContainText(second)
  await dialog.getByRole('button', {
    name: `Interrupt ${shortA} & send`,
  }).click()
  await expect.poll(() => fixture.traffic().length).toBe(2)
  expect(fixture.traffic()[1]).toMatchObject({
    conversationId: fixture.conversationId(sessionA),
    type: 'cancel_turn', turn_id: replacement, agent: 'remote_harness',
  })
  fixture.finishTurn(sessionA, replacement)
  await expect.poll(() => fixture.traffic().length).toBe(3)
  expect(fixture.traffic()[2]).toMatchObject({
    conversationId: fixture.conversationId(sessionA), message: second,
  })
  await expect(rows).toHaveText([new RegExp(first)])
})
}

for (const remoteId of ['openwebui', 'herdr-east']) {
test.describe(`remote queue touch review with limited height (${remoteId})`, () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 640, height: 300 } })

  test('keeps both actions reachable and lets the message scroll by keyboard', async ({ page, baseURL }, testInfo) => {
    const fixture = await openFixture(page, baseURL!, remoteId)
    await fixture.startTurn(sessionA)
    const longMessage = Array.from({ length: 24 }, (_, index) => `Synthetic line ${index + 1}`).join('\n')
    await fixture.typeAndSend(longMessage)
    await page.getByTestId('queued-row-send').tap()
    const dialog = page.getByRole('dialog', { name: 'Interrupt and send?' })
    const keep = dialog.getByRole('button', { name: 'Keep queued' })
    const convA = fixture.conversationId(sessionA)
    const shortA = convA.length > 24 ? `session …${convA.slice(-12)}` : convA
    const confirm = dialog.getByRole('button', {
      name: `Interrupt ${shortA} & send`,
    })
    await expect(keep).toBeFocused()
    await assertTouchTargets(testInfo, { keep, confirm }, 'touch-review-hit-regions')
    await expect(dialog).toBeInViewport({ ratio: 1 })
    await expect(keep).toBeInViewport({ ratio: 1 })
    await expect(confirm).toBeInViewport({ ratio: 1 })
    const preview = dialog.getByRole('region', { name: 'Review details' })
    await page.keyboard.press('Shift+Tab')
    await expect(preview).toBeFocused()
    await page.keyboard.press('End')
    await expect.poll(() => preview.evaluate((region) => region.scrollTop)).toBeGreaterThan(0)
    await testInfo.attach('touch-review', { body: await dialog.screenshot(), contentType: 'image/png' })
    await keep.tap()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId('queued-row')).toHaveCount(1)
    expect(fixture.traffic().map(({ message }) => message)).toEqual([`Start ${sessionA}`])
  })
})
}

for (const remoteId of ['openwebui', 'herdr-east']) {
test(`remote queue keeps confirmation owned by its remote session: ${remoteId}`, async ({ page, baseURL }) => {
  const fixture = await openFixture(page, baseURL!, remoteId)
  const firstB = 'First follow-up for B'
  const secondB = 'Second follow-up for B'
  const rows = page.getByTestId('queued-row')
  const dialog = page.getByRole('dialog', { name: 'Interrupt and send?' })

  async function confirmSecond(session: string) {
    await rows.nth(1).getByTestId('queued-row-send').click()
    const conv = fixture.conversationId(session)
    const short = conv.length > 24 ? `session …${conv.slice(-12)}` : conv
    await dialog.getByRole('button', {
      name: `Interrupt ${short} & send`,
    }).click()
  }

  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  await fixture.typeAndSend(second)
  await confirmSecond(sessionA)
  await expect.poll(() => fixture.traffic().length).toBe(2)
  await expect(rows.first()).toContainText('Sending next')

  await fixture.switchSession(sessionB)
  await fixture.startTurn(sessionB)
  await fixture.typeAndSend(firstB)
  await fixture.typeAndSend(secondB)
  await confirmSecond(sessionB)
  await expect.poll(() => fixture.traffic().length).toBe(4)

  await fixture.switchSession(sessionA)
  fixture.emitRunningTurn(sessionA)
  await expect(rows.first()).toContainText(second)
  await expect(rows.first()).toContainText('Sending next')
  await expect(rows.first().getByTestId('queued-row-send')).toHaveCount(0)
  await fixture.composer.press('Enter')
  await expect(dialog).toHaveCount(0)
  expect(fixture.traffic()).toHaveLength(4)
  expect(fixture.traffic().map((frame) => frame.conversationId)).toEqual([
    fixture.conversationId(sessionA), fixture.conversationId(sessionA),
    fixture.conversationId(sessionB), fixture.conversationId(sessionB),
  ])

  fixture.finishTurn(sessionA)
  await expect(rows).toHaveText([new RegExp(first)])
  await fixture.switchSession(sessionB)
  fixture.emitRunningTurn(sessionB)
  await expect(rows.first()).toContainText(secondB)
  await expect(rows.first()).toContainText('Sending next')
  fixture.finishTurn(sessionB)
  await expect(rows).toHaveText([new RegExp(firstB)])
  expect(fixture.traffic().map(({ conversationId: id, message, turn_id }) => ({ conversationId: id, message, turn_id }))).toEqual([
    { conversationId: `remote-${remoteId}-${sessionA}`, message: `Start ${sessionA}`, turn_id: undefined },
    { conversationId: `remote-${remoteId}-${sessionA}`, message: undefined, turn_id: `turn-${sessionA}` },
    { conversationId: `remote-${remoteId}-${sessionB}`, message: `Start ${sessionB}`, turn_id: undefined },
    { conversationId: `remote-${remoteId}-${sessionB}`, message: undefined, turn_id: `turn-${sessionB}` },
    { conversationId: `remote-${remoteId}-${sessionA}`, message: second, turn_id: undefined },
    { conversationId: `remote-${remoteId}-${sessionB}`, message: secondB, turn_id: undefined },
  ])
})
}

test('legacy remote entries and unbound structured entries remain exportable', async ({ page, baseURL }) => {
  const remoteId = 'openwebui'
  const session = 'legacy-session'
  const unboundKey = `remote-queue:${JSON.stringify([remoteId, ''])}`
  const legacyKey = `remote-${remoteId}-${session}`
  await page.setViewportSize({ width: 320, height: 800 })

  await page.addInitScript(([unboundKey, legacyKey]) => {
    const storage = {
      [unboundKey]: [
        { id: 'unbound-1', text: 'unbound draft', createdAt: 1000000, attachments: [{ id: 'att-u1', name: 'file1.txt' }] },
      ],
      [legacyKey]: [
        { id: 'legacy-1', text: 'legacy draft', createdAt: 2000000, attachments: [{ id: 'att-l1', name: 'file2.txt' }] },
      ],
    }
    localStorage.setItem('swarm_queued_sends', JSON.stringify(storage))
  }, [unboundKey, legacyKey])

  const fixture = await openFixture(page, baseURL!, remoteId, session)
  const rows = page.getByTestId('queued-row')
  await expect(rows).toHaveCount(0)
  const notice = page.getByTestId('saved-queued-messages-notice')
  await expect(notice).toBeVisible()
  await expect(notice).toContainText('Saved queued messages need review')
  await expect(notice).toContainText('2')
  await fixture.composer.fill('draft before export')

  const fullUrl = page.url()
  const localStorageBefore = JSON.parse(
    await page.evaluate(() => localStorage.getItem('swarm_queued_sends') || '{}')
  )
  const exportButton = page.getByTestId('export-saved-queued-messages')
  await expect(exportButton).toBeVisible()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    exportButton.click(),
  ])
  const downloadPath = await download.path()
  const exported = JSON.parse(await readFile(downloadPath, 'utf-8')) as {
    destinationConfirmed: boolean
    entries: Array<{
      sourceKey: string
      destinationConfirmed: boolean
      rows: Array<{ id: string; text: string; createdAt: number; attachments?: Array<{ id: string; name: string }> }>
    }>
  }
  expect(exported.destinationConfirmed).toBe(false)
  expect(exported.entries).toHaveLength(2)
  expect(exported.entries).toEqual(expect.arrayContaining([
    {
      sourceKey: unboundKey,
      destinationConfirmed: false,
      rows: [{
        id: 'unbound-1', text: 'unbound draft', createdAt: 1000000,
        attachments: [{ id: 'att-u1', name: 'file1.txt' }],
      }],
    },
    {
      sourceKey: legacyKey,
      destinationConfirmed: false,
      rows: [{
        id: 'legacy-1', text: 'legacy draft', createdAt: 2000000,
        attachments: [{ id: 'att-l1', name: 'file2.txt' }],
      }],
    },
  ]))
  expect(fixture.traffic()).toHaveLength(0)

  const localStorageAfter = JSON.parse(
    await page.evaluate(() => localStorage.getItem('swarm_queued_sends') || '{}')
  )
  expect(localStorageAfter).toEqual(localStorageBefore)
  await expect(page).toHaveURL(fullUrl)
  await expect(fixture.composer).toHaveValue('draft before export')
  await expect(page).toHaveURL(new RegExp(`remote=${remoteId}.*session=${session}`))
  const buttonBounds = await exportButton.boundingBox()
  expect(buttonBounds?.width).toBeGreaterThanOrEqual(44)
  expect(buttonBounds?.height).toBeGreaterThanOrEqual(44)
  const viewportMetrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(viewportMetrics.scrollWidth).toBeLessThanOrEqual(viewportMetrics.innerWidth)
})

test('the visible unbound queue is excluded from recovery until a session is selected', async ({ page, baseURL }) => {
  const remoteId = 'herdr-east'
  const unboundKey = 'remote-queue:' + JSON.stringify([remoteId, ''])
  const fixture = await openFixture(page, baseURL!, remoteId, '')
  fixture.emitRunningTurn('')
  await expect(page.getByRole('status', { name: /is working/i })).toBeVisible()
  await fixture.typeAndSend('Unbound follow-up stays here')
  await fixture.composer.fill('Keep the unbound composer draft')

  const rows = page.getByTestId('queued-row')
  const notice = page.getByTestId('saved-queued-messages-notice')
  await expect(rows).toHaveText([/Unbound follow-up stays here/])
  await expect(notice).toHaveCount(0)
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('swarm_queued_sends') || '{}'))
  expect(stored[unboundKey].map((row: { text: string }) => row.text)).toEqual(['Unbound follow-up stays here'])
  expect(fixture.traffic()).toHaveLength(0)

  await fixture.switchSession('selected-session')
  await expect(rows).toHaveCount(0)
  await expect(notice).toContainText('Saved queued messages need review (1)')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('swarm_queued_sends') || '{}'))).toEqual(stored)
  expect(fixture.traffic()).toHaveLength(0)

  await fixture.switchSession('')
  await expect(rows).toHaveText([/Unbound follow-up stays here/])
  await expect(notice).toHaveCount(0)
  await expect(fixture.composer).toHaveValue('Keep the unbound composer draft')
  expect(fixture.traffic()).toHaveLength(0)
})

test('remote queues and drafts remain owned across two instances with the same native session', async ({ page, baseURL }) => {
  const sharedSession = 'same-native-session'
  const fixture = await openFixture(page, baseURL!, 'herdr-east', sharedSession)
  const eastId = fixture.conversationId(sharedSession, 'herdr-east')
  const westId = fixture.conversationId(sharedSession, 'herdr-west')
  const rows = page.getByTestId('queued-row')
  const dialog = page.getByRole('dialog', { name: 'Interrupt and send?' })

  await fixture.startTurn(sharedSession)
  await fixture.typeAndSend('East follow-up')
  await fixture.composer.fill('East unsent draft')
  await expect(rows).toHaveText([/East follow-up/])
  await rows.first().getByTestId('queued-row-send').click()
  await expect(dialog).toContainText(eastId)
  await expect(dialog).toContainText('East follow-up')

  await fixture.switchRemote('herdr-west')
  await expect(dialog).toHaveCount(0)
  await expect(rows).toHaveCount(0)
  expect(fixture.traffic()).toHaveLength(1)
  await fixture.startTurn(sharedSession)
  await fixture.typeAndSend('West follow-up')
  await fixture.composer.fill('West unsent draft')
  await expect(rows).toHaveText([/West follow-up/])

  await fixture.switchRemote('herdr-east')
  fixture.emitRunningTurn(sharedSession)
  await expect(rows).toHaveText([/East follow-up/])
  await expect(fixture.composer).toHaveValue('East unsent draft')
  await expect(dialog).toHaveCount(0)

  await fixture.switchRemote('herdr-west')
  fixture.emitRunningTurn(sharedSession)
  await expect(rows).toHaveText([/West follow-up/])
  await expect(fixture.composer).toHaveValue('West unsent draft')
  expect(fixture.frames().filter(frame => frame.kind === 'subscribe').map(frame => frame.conversationId)).toEqual(expect.arrayContaining([eastId, westId]))
  expect(fixture.threadAgents()).toEqual(expect.arrayContaining(['remote:herdr-east', 'remote:herdr-west']))
  expect(fixture.traffic()).toEqual([
    expect.objectContaining({ conversationId: eastId, message: 'Start ' + sharedSession, params: expect.objectContaining({ remote: 'herdr-east', session_id: sharedSession }) }),
    expect.objectContaining({ conversationId: westId, message: 'Start ' + sharedSession, params: expect.objectContaining({ remote: 'herdr-west', session_id: sharedSession }) }),
  ])
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('swarm_queued_sends') || '{}'))
  expect(stored['remote-queue:' + JSON.stringify(['herdr-east', sharedSession])].map((row: { text: string }) => row.text)).toEqual(['East follow-up'])
  expect(stored['remote-queue:' + JSON.stringify(['herdr-west', sharedSession])].map((row: { text: string }) => row.text)).toEqual(['West follow-up'])
})

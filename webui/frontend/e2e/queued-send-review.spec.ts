import { readFileSync } from 'node:fs'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { assertTouchTargets } from './touch-targets'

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

const routeFor = (session: string) => `/chat?blueprint=codey&session=${session}`

// Only static files from the built SPA reach the preview server. Contacts with
// the backend use fully synthetic HTTP and WebSocket responses.
async function openFixture(page: Page, baseURL: string, nativeCli?: 'agy' | 'pi') {
  const origin = new URL(baseURL).origin
  const stamp = JSON.parse(readFileSync('dist/oswarm-build.json', 'utf8'))
  const assets = [...readFileSync('dist/index.html', 'utf8').matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)]
    .map(match => match[1])
  const frames: ClientFrame[] = []
  let socket: WebSocketRoute | undefined
  await page.context().route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (route.request().isNavigationRequest() || url.pathname.startsWith('/assets/')) {
      return route.continue()
    }
    if (url.pathname === '/v1/system/build/') {
      return route.fulfill({ json: {
        frontend: { assets },
        manifest: { source_revision_full: stamp.revision, dist: { status: 'compatible', payload: stamp.payload, sha256: stamp.payload } },
      } })
    }
    if (url.pathname === '/chat/thread' || url.pathname.startsWith('/chat/thread/')) {
      return route.fulfill({
        json: {
          agent_id: 'codey', kind: 'cli', ...(nativeCli ? { active_cli: nativeCli } : {}),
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
      (frame) => frame.kind === 'subscribe' && frame.conversationId === session,
    )).toBe(true)
  }

  async function switchSession(session: string) {
    // The public SPA route is also how session links address a saved chat.
    await page.evaluate((path) => {
      history.pushState(null, '', path)
      dispatchEvent(new PopStateEvent('popstate'))
    }, routeFor(session))
    await expect(page).toHaveURL(new RegExp(`session=${session}$`))
    await waitForSession(session)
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
      (frame) => frame.conversationId === session && frame.message === message,
    )).toBe(true)
    emitRunningTurn(session)
    await expect(page.getByRole('status', { name: /is working/i })).toBeVisible()
  }

  function turnBookend(session: string, type: 'turn_started' | 'turn_finished', turnId: string) {
    serverFrame(session, { type, turn_id: turnId, agent_id: 'codey' })
  }

  function emitRunningTurn(session: string, turnId = `turn-${session}`) {
    const responseId = `message-response-${turnId}`
    turnBookend(session, 'turn_started', turnId)
    serverFrame(session, `<div id="message-list" hx-swap-oob="beforeend"><div id="${responseId}" class="assistant-message"></div></div>`)
    serverFrame(session, `<div hx-swap-oob="beforeend:#${responseId}">${startedText(session)}</div>`)
  }

  function finishTurn(session: string, turnId = `turn-${session}`) {
    serverFrame(session, `<div id="message-response-${turnId}" class="assistant-message" hx-swap-oob="true">Synthetic reply completed.</div>`)
    turnBookend(session, 'turn_finished', turnId)
  }

  await page.goto(routeFor(sessionA) + (nativeCli ? '&cli=' + nativeCli : ''))
  await waitForSession(sessionA)
  return {
    composer, switchSession, startTurn, emitRunningTurn, finishTurn, turnBookend, typeAndSend,
    serverFrame,
    traffic: () => frames.filter((frame) => frame.kind === 'chat.send'),
  }
}

test.use({
  serviceWorkers: 'block',
  launchOptions: { executablePath: process.env.OS_CHROME_PATH, args: ['--no-sandbox'] },
})

for (const width of [1280, 390, 320]) {
  test(`prioritizes only the selected message and session at ${width}px`, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height: 800 })
    const fixture = await openFixture(page, baseURL!)
    await fixture.startTurn(sessionA)
    await fixture.typeAndSend(first)
    await fixture.typeAndSend(second)
    const rows = page.getByTestId('queued-row')
    await expect(rows).toHaveText([new RegExp(first), new RegExp(second)])
    await assertTouchTargets(testInfo, {
      edit: rows.first().getByRole('button', { name: 'Edit queued message: ' + first, exact: true }),
      send: rows.first().getByTestId('queued-row-send'),
      remove: rows.first().getByRole('button', { name: /^Delete queued message:/ }),
      composerSendNow: page.getByTestId('composer-send-now'),
    }, 'queue-hit-regions')
    // Both actions on each short row must be together and visible without
    // scrolling through a clipped action at the bottom of the queue.
    for (const row of await rows.all()) {
      const review = row.getByTestId('queued-row-send')
      const remove = row.getByRole('button', { name: /^Delete queued message:/ })
      await expect(review).toBeInViewport({ ratio: 1 })
      await expect(remove).toBeInViewport({ ratio: 1 })
      const offset = Math.abs((await review.boundingBox())!.y - (await remove.boundingBox())!.y)
      expect(offset).toBeLessThan(2)
      const badge = await row.getByText('Queued', { exact: true }).boundingBox()
      const action = await review.boundingBox()
      expect(Math.abs(badge!.y + badge!.height / 2 - action!.y - action!.height / 2)).toBeLessThan(2)
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    }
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

    const rowSend = rows.nth(1).getByRole('button', { name: 'Send now: ' + second })
    await expect(rowSend).toHaveText('Send Now')
    await rowSend.evaluate(button => { button.click(); button.click() })
    await expect(rowSend).toHaveCount(0)
    await expect(rows.nth(1).getByTestId('queued-row-send')).toHaveText('Waiting for turn')
    await expect(rows.first().getByTestId('queued-row-send')).toBeDisabled()
    expect(fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA, 'Start ' + sessionB])
    fixture.finishTurn(sessionA)
    await expect.poll(() => fixture.traffic().length).toBe(3)
    expect(fixture.traffic()[2]).toMatchObject({ conversationId: sessionA, message: second })
    fixture.turnBookend(sessionA, 'turn_finished', 'turn-' + sessionA)
    await expect(rows).toHaveText([new RegExp(first)])
    expect(fixture.traffic().filter(frame => frame.type === 'cancel_turn')).toEqual([])
    expect(fixture.traffic().filter(frame => frame.conversationId === sessionB)).toEqual([
      expect.objectContaining({ message: 'Start ' + sessionB }),
    ])
  })
}

for (const width of [1280, 390, 320]) {
  test(`Tab preserves the edit draft, Cancel restores focus, and only Save changes the item at ${width}px`, async ({ page, baseURL }, testInfo) => {
  await page.setViewportSize({ width, height: 800 })
  const fixture = await openFixture(page, baseURL!)
  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  await fixture.typeAndSend(second)
  const rows = page.getByTestId('queued-row')
  const edit = rows.first().getByRole('button', { name: 'Edit queued message: ' + first, exact: true })
  await edit.click()
  const editor = page.getByRole('textbox', { name: 'Edit queued message' })
  await expect(editor).toBeFocused()
  await assertTouchTargets(testInfo, {
    editor,
    save: rows.first().getByRole('button', { name: 'Save', exact: true }),
    cancel: rows.first().getByRole('button', { name: 'Cancel', exact: true }),
  }, 'editor-hit-regions')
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
  await expect(rows.first().getByRole('button', { name: 'Edit queued message: Save this edit', exact: true })).toBeFocused()
  await expect(rows).toHaveText([/Save this edit/, new RegExp(second)])
  expect(fixture.traffic().map(({ message }) => message)).toEqual([`Start ${sessionA}`])
})
}

test('a session switch keeps priority bound to the original row and conversation', async ({ page, baseURL }) => {
  const fixture = await openFixture(page, baseURL!)
  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  const rows = page.getByTestId('queued-row')
  await rows.first().getByTestId('queued-row-send').click()
  await expect(rows.first()).toContainText('Waiting for turn')
  await fixture.switchSession(sessionB)
  await expect(rows).toHaveCount(0)
  await fixture.startTurn(sessionB)
  await fixture.typeAndSend(second)
  await expect(rows.first()).toContainText('Send Now')
  await fixture.switchSession(sessionA)
  await expect(rows.first()).toContainText('Waiting for turn')
  fixture.finishTurn(sessionA)
  await expect.poll(() => fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA, 'Start ' + sessionB, first])
  expect(fixture.traffic().at(-1)).toMatchObject({ conversationId: sessionA })
})

test('a replacement native turn keeps priority waiting until all scoped work ends', async ({ page, baseURL }) => {
  const fixture = await openFixture(page, baseURL!)
  await fixture.startTurn(sessionA)
  await fixture.typeAndSend(first)
  const row = page.getByTestId('queued-row')
  await row.getByTestId('queued-row-send').click()
  const replacement = 'fixture-replacement-turn'
  fixture.emitRunningTurn(sessionA, replacement)
  fixture.finishTurn(sessionA)
  await expect(row).toContainText('Waiting for turn')
  expect(fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA])
  fixture.finishTurn(sessionA, replacement)
  await expect.poll(() => fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA, first])
})

test.describe('touch queue with limited height', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 640, height: 300 } })

  test('keeps priority and delete reachable for a long message', async ({ page, baseURL }, testInfo) => {
    const fixture = await openFixture(page, baseURL!)
    await fixture.startTurn(sessionA)
    await fixture.typeAndSend('A long queued message. '.repeat(40))
    const row = page.getByTestId('queued-row')
    const deleteRow = row.getByRole('button', { name: /^Delete queued message:/ })
    const send = row.getByTestId('queued-row-send')
    await assertTouchTargets(testInfo, { send, deleteRow }, 'touch-queue-actions')
    await send.tap()
    await expect(send).toHaveText('Waiting for turn')
    await deleteRow.tap()
    await expect(row).toHaveCount(0)
    fixture.finishTurn(sessionA)
    await expect(page.getByRole('status', { name: /is working/i })).toHaveCount(0)
    expect(fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA])
  })
})

test('keeps independent priorities across two active sessions', async ({ page, baseURL }) => {
  const fixture = await openFixture(page, baseURL!)
  async function reserve(text: string) {
    await fixture.typeAndSend(text)
    await page.getByTestId('queued-row-send').click()
    await expect(page.getByTestId('queued-row-send')).toHaveText('Waiting for turn')
  }
  await fixture.startTurn(sessionA)
  await reserve(first)
  await fixture.switchSession(sessionB)
  await fixture.startTurn(sessionB)
  await reserve(second)
  expect(fixture.traffic()).toHaveLength(2)
  fixture.finishTurn(sessionB)
  await expect.poll(() => fixture.traffic().length).toBe(3)
  expect(fixture.traffic()[2]).toMatchObject({ conversationId: sessionB, message: second })
  await fixture.switchSession(sessionA)
  await expect(page.getByTestId('queued-row-send')).toHaveText('Waiting for turn')
  fixture.finishTurn(sessionA)
  await expect.poll(() => fixture.traffic().length).toBe(4)
  expect(fixture.traffic()[3]).toMatchObject({ conversationId: sessionA, message: first })
  expect(fixture.traffic().filter(frame => frame.type === 'cancel_turn')).toEqual([])
})

for (const { cli, message } of [
  { cli: 'agy', message: 'Antigravity requires account verification. Open Antigravity on the host and choose Sign in.' },
  { cli: 'pi', message: "Pi's selected model route accepts only standard function tools." },
] as const) {
  test(cli + ' terminal failure settles the turn and holds the queued draft for an explicit send', async ({ page, baseURL }) => {
    const fixture = await openFixture(page, baseURL!, cli)
    await fixture.startTurn(sessionA)
    await fixture.typeAndSend(first)
    const row = page.getByTestId('queued-row')
    await expect(row).toHaveText(new RegExp(first))
    fixture.serverFrame(sessionA, '<div id="message-response-turn-fixture-session-a" class="os-chat-status" data-response-error="true" hx-swap-oob="true">' + message + '</div>')
    fixture.turnBookend(sessionA, 'turn_finished', 'turn-fixture-session-a')
    await expect(page.getByRole('note').filter({ hasText: message })).toBeVisible()
    await expect(page.getByRole('status', { name: /is working/i })).toHaveCount(0)
    await expect(row).toContainText('Retry manually')
    expect(fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA])
    await row.getByTestId('queued-row-send').click()
    await expect.poll(() => fixture.traffic().map(({ message }) => message)).toEqual(['Start ' + sessionA, first])
  })
}

/**
 * Empty-chat suggestion pills — phone-size stub plus a viewport sweep.
 *
 * Template: navbar-mobile-agentpick (API stub, 390×844, no sideways scroll).
 * This spec adds computed padding / tap-floor / gap on the empty-state
 * pills, the same loop at 360, a dark sweep, one light wrap-width shot,
 * and a dock-chip shot that must keep the compact shared box. Screenshots
 * go through artifactsDir().
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { artifactsDir } from './helpers/artifacts'

const ARTIFACT_DIR = path.join(artifactsDir(), 'suggestion-pills')
mkdirSync(ARTIFACT_DIR, { recursive: true })

const CONTINUE_CHIPS = [
  'Can you expand on that?',
  'What are the main risks?',
  'What would a minimal next step look like?',
]

const BLUEPRINTS = {
  object: 'list',
  data: [
    {
      id: 'support',
      object: 'blueprint',
      name: 'OS Bot',
      description: 'Socratic helper',
      role: 'support',
      tags: [],
      installed: true,
      compiled: true,
      rail: true,
    },
  ],
}

const EMPTY = { object: 'list', data: [] }

const EMPTY_THREAD = { agent_id: 'support', conversation_id: 'x', messages: [] }

const LIVE_THREAD = {
  agent_id: 'support',
  conversation_id: 'x',
  messages: [
    { role: 'user', content: 'How do I start a team?' },
    {
      role: 'assistant',
      content: 'Pick a name and a roster, then add members from the rail.',
    },
  ],
}

function settings(useSuggestions: boolean) {
  return {
    agent_id: 'support',
    new_chat_per_task: false,
    use_suggestions: useSuggestions,
  }
}

const SKILLS = { object: 'agent_skill_list', skills: [], first_run_pending: false }

function json(body: unknown) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  }
}

async function stubApis(
  page: import('@playwright/test').Page,
  opts: { thread?: typeof EMPTY_THREAD | typeof LIVE_THREAD; useSuggestions?: boolean } = {},
) {
  const thread = opts.thread ?? EMPTY_THREAD
  const useSuggestions = opts.useSuggestions ?? false
  // Pathname predicates, not `**/health**` globs: that glob also matches the
  // `healthThrottle-*.js` chunk and serves JSON as a module script, which
  // leaves `#root` empty.
  await page.route((url) => url.pathname.startsWith('/v1/'), (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.startsWith('/v1/blueprints')) return route.fulfill(json(BLUEPRINTS))
    if (path.includes('/suggestions')) {
      return route.fulfill(json({ object: 'suggestions', suggestions: CONTINUE_CHIPS }))
    }
    if (path.includes('/settings')) return route.fulfill(json(settings(useSuggestions)))
    if (path.includes('/skills')) return route.fulfill(json(SKILLS))
    return route.fulfill(json(EMPTY))
  })
  await page.route((url) => url.pathname.startsWith('/chat/thread'), (route) =>
    route.fulfill(json(thread)),
  )
  await page.route((url) => url.pathname.startsWith('/chat/context-usage'), (route) =>
    route.fulfill(json({ tokens: 0 })),
  )
  await page.route((url) => url.pathname === '/health' || url.pathname.startsWith('/health/'), (route) =>
    route.fulfill(json({ status: 'ok' })),
  )
  await page.route((url) => url.pathname.endsWith('.json'), (route) =>
    route.fulfill(json(EMPTY)),
  )
}

async function openEmptySupport(
  page: import('@playwright/test').Page,
  theme: 'dark' | 'light' = 'dark',
) {
  await page.addInitScript((stored) => {
    localStorage.setItem('swarm_theme', stored)
  }, theme)
  await stubApis(page)
  await page.goto('/chat?blueprint=support')
  await expect(page.getByTestId('suggestion-chips')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create a team' })).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Create a BA → Engineer → Tester workflow' }),
  ).toBeVisible()
}

async function measurePills(
  page: import('@playwright/test').Page,
  scope: 'page' | 'dock' = 'page',
) {
  return page.evaluate((where) => {
    const root =
      where === 'dock'
        ? document.querySelector('[data-testid="chat-bottom-dock"]')
        : document
    const group = root?.querySelector('[data-testid="suggestion-chips"]') as HTMLElement | null
    const pills = Array.from(
      root?.querySelectorAll('[data-testid="suggestion-chip"]') ?? [],
    ) as HTMLElement[]
    const doc = document.documentElement
    const styles = pills.map((el) => {
      const cs = getComputedStyle(el)
      const box = el.getBoundingClientRect()
      return {
        label: (el.textContent || '').trim(),
        paddingTop: Number.parseFloat(cs.paddingTop),
        paddingBottom: Number.parseFloat(cs.paddingBottom),
        paddingLeft: Number.parseFloat(cs.paddingLeft),
        paddingRight: Number.parseFloat(cs.paddingRight),
        height: box.height,
        width: box.width,
        right: box.right,
        lineHeight: Number.parseFloat(cs.lineHeight),
        fontSize: Number.parseFloat(cs.fontSize),
        minHeight: Number.parseFloat(cs.minHeight),
      }
    })
    const groupCs = group ? getComputedStyle(group) : null
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      docClientWidth: doc.clientWidth,
      groupOverflow: group ? group.scrollWidth - group.clientWidth : -1,
      gap: groupCs ? Number.parseFloat(groupCs.gap || groupCs.rowGap) : NaN,
      pills: styles,
    }
  }, scope)
}

function expectRoomyEmptyPills(
  measured: Awaited<ReturnType<typeof measurePills>>,
  label: string,
) {
  expect(measured.pills.length, `${label}: empty-chat pills rendered`).toBeGreaterThanOrEqual(4)
  expect(measured.docOverflow, `${label}: document does not scroll sideways`).toBeLessThanOrEqual(0)
  expect(measured.groupOverflow, `${label}: pill group does not scroll sideways`).toBeLessThanOrEqual(0)
  expect(measured.gap, `${label}: gap ${measured.gap} is still the cramped 6.4px`).toBeGreaterThanOrEqual(8)

  for (const pill of measured.pills) {
    expect(pill.height, `${label}: "${pill.label}" tap height ${pill.height}`).toBeGreaterThanOrEqual(44)
    expect(pill.paddingTop, `${label}: "${pill.label}" padding-top ${pill.paddingTop}`).toBeGreaterThanOrEqual(8)
    expect(pill.paddingBottom, `${label}: "${pill.label}" padding-bottom ${pill.paddingBottom}`).toBeGreaterThanOrEqual(8)
    expect(pill.paddingLeft, `${label}: "${pill.label}" padding-left ${pill.paddingLeft}`).toBeGreaterThanOrEqual(14)
    expect(pill.paddingRight, `${label}: "${pill.label}" padding-right ${pill.paddingRight}`).toBeGreaterThanOrEqual(14)
    expect(pill.right, `${label}: "${pill.label}" extends past the viewport`).toBeLessThanOrEqual(
      measured.docClientWidth + 1,
    )
    const lineRatio = pill.lineHeight / pill.fontSize
    expect(lineRatio, `${label}: "${pill.label}" line-height ratio ${lineRatio}`).toBeGreaterThanOrEqual(1.4)
  }
}

test('phone 390x844: tap floor, padding, gap, no sideways scroll', async ({ page }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await page.setViewportSize({ width: 390, height: 844 })
  await openEmptySupport(page, 'dark')

  const measured = await measurePills(page)
  expectRoomyEmptyPills(measured, '390x844')

  const noisy = consoleErrors.filter(
    (text) => !/websocket|socket|net::|failed to load resource/i.test(text),
  )
  expect(pageErrors, `uncaught JS: ${pageErrors.join(' | ')}`).toEqual([])
  expect(noisy, `console errors: ${noisy.join(' | ')}`).toEqual([])

  await page.screenshot({
    path: `${ARTIFACT_DIR}/empty-chat-pills-390x844-dark.png`,
    fullPage: true,
  })
})

test('phone 360x800: tap floor, padding, gap, no sideways scroll', async ({ page }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await page.setViewportSize({ width: 360, height: 800 })
  await openEmptySupport(page, 'dark')

  const measured = await measurePills(page)
  expectRoomyEmptyPills(measured, '360x800')

  const noisy = consoleErrors.filter(
    (text) => !/websocket|socket|net::|failed to load resource/i.test(text),
  )
  expect(pageErrors, `uncaught JS: ${pageErrors.join(' | ')}`).toEqual([])
  expect(noisy, `console errors: ${noisy.join(' | ')}`).toEqual([])

  await page.screenshot({
    path: `${ARTIFACT_DIR}/empty-chat-pills-360x800-dark.png`,
    fullPage: true,
  })
})

const DARK_SWEEP: Array<{ width: number; height: number }> = [
  { width: 768, height: 1024 },
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
]

for (const { width, height } of DARK_SWEEP) {
  test(`dark ${width}x${height}: pills stay in pane`, async ({ page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.setViewportSize({ width, height })
    await openEmptySupport(page, 'dark')
    const measured = await measurePills(page)
    expect(measured.docOverflow, `${width}x${height} document overflow`).toBeLessThanOrEqual(0)
    expect(measured.pills.length).toBeGreaterThanOrEqual(4)
    expect(pageErrors, `uncaught JS at ${width}x${height}: ${pageErrors.join(' | ')}`).toEqual([])
    await page.screenshot({
      path: `${ARTIFACT_DIR}/empty-chat-pills-${width}x${height}-dark.png`,
      fullPage: true,
    })
  })
}

test('light 360x800: two-line wrap still has inner padding', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.setViewportSize({ width: 360, height: 800 })
  await openEmptySupport(page, 'light')
  await expect(page.locator('[data-theme]').first()).toHaveAttribute('data-theme', 'light')
  const measured = await measurePills(page)
  expect(measured.docOverflow, 'light 360 document overflow').toBeLessThanOrEqual(0)
  const wrapped = measured.pills.find((p) => p.label.includes('BA'))
  expect(wrapped, 'the BA → Engineer → Tester pill is present').toBeTruthy()
  expect(wrapped!.paddingTop).toBeGreaterThanOrEqual(8)
  expect(wrapped!.paddingLeft).toBeGreaterThanOrEqual(14)
  expect(wrapped!.height).toBeGreaterThanOrEqual(44)
  // The 44px floor is already taller than one line plus padding, so a check
  // against that floor passes a nowrap pill. A second line adds another
  // line box; require at least half of that on top of the first.
  const oneLine = wrapped!.paddingTop + wrapped!.paddingBottom + wrapped!.lineHeight
  expect(
    wrapped!.height,
    `BA pill height ${wrapped!.height}px is one line (one line box ${oneLine}px, line ${wrapped!.lineHeight}px); the phone label must wrap`,
  ).toBeGreaterThan(oneLine + wrapped!.lineHeight * 0.5)
  expect(pageErrors, `uncaught JS: ${pageErrors.join(' | ')}`).toEqual([])
  await page.screenshot({
    path: `${ARTIFACT_DIR}/empty-chat-pills-360x800-light.png`,
    fullPage: true,
  })
})

test('phone 360x800 thread: dock chips keep the compact box', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.addInitScript(() => {
    localStorage.setItem('swarm_theme', 'dark')
  })
  await stubApis(page, { thread: LIVE_THREAD, useSuggestions: true })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/chat?blueprint=support')

  const dock = page.getByTestId('chat-bottom-dock')
  await expect(dock.getByTestId('suggestion-chips')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create a team' })).toHaveCount(0)
  await expect(dock.getByRole('button', { name: 'Can you expand on that?' })).toBeVisible()

  const measured = await measurePills(page, 'dock')
  expect(measured.pills.length, 'dock chips rendered').toBeGreaterThanOrEqual(3)
  expect(measured.gap, `dock gap ${measured.gap} grew to the empty-state 12px`).toBeLessThan(8)
  expect(measured.gap, `dock gap ${measured.gap} shrank off the 0.4rem box`).toBeGreaterThan(5)
  for (const pill of measured.pills) {
    expect(
      pill.minHeight,
      `"${pill.label}" dock min-height ${pill.minHeight}px is the empty-state 44px floor`,
    ).toBeLessThan(40)
    expect(
      pill.paddingTop,
      `"${pill.label}" dock padding-top ${pill.paddingTop}px is the empty-state 10px`,
    ).toBeLessThan(8)
    expect(
      pill.height,
      `"${pill.label}" dock height ${pill.height} is the empty-state 44px pill`,
    ).toBeLessThan(44)
  }
  expect(pageErrors, `uncaught JS: ${pageErrors.join(' | ')}`).toEqual([])

  await page.screenshot({
    path: `${ARTIFACT_DIR}/dock-chips-360x800-dark.png`,
    fullPage: true,
  })
})

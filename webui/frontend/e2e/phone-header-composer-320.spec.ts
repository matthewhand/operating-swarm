/**
 * Narrow-phone header + composer contract (320 and 360) plus the screenshot
 * sweep the review needs.
 *
 * Modeled on `navbar-mobile-agentpick.spec.ts`. A greedy `/v1/**` stub leaves
 * the Playwright test-runner page blank in this environment (the same stubs
 * mount fine from a raw Chromium session). This spec therefore lets the
 * preview's own proxy answer, waits for the app shell, and asserts the
 * header / composer contract once ChatHeader is in the tree.
 *
 * The floating pill can mount retracted after empty-thread auto-scroll.
 * A natural reveal scrolls the transcript back to the top so React's
 * `onScroll` path restores the band — the test must not strip
 * `os-agent-pill--retracted` / `os-chat-header--hidden`.
 *
 * Screenshots land in /tmp/phone-320-sweep and are copied to walkthrough
 * artifacts by the runner, not committed.
 */
import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'

const SWEEP_DIR = '/tmp/phone-320-sweep'

const PHONE_VIEWPORTS = [
  { width: 320, height: 537 },
  { width: 360, height: 800 },
] as const

const DARK_SWEEP = [
  { width: 320, height: 537 },
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
] as const

async function openSupportChat(
  page: import('@playwright/test').Page,
  theme: 'dark' | 'light' = 'dark',
) {
  await page.addInitScript((resolvedTheme) => {
    localStorage.setItem('swarm_theme', resolvedTheme)
    localStorage.setItem(
      'swarm_composer_show_provider_tiers',
      JSON.stringify({ mobile: true, tablet: true, desktop: true }),
    )
    localStorage.setItem('swarm_role_agent_tip_dismissed', '1')
    localStorage.setItem('swarm_default_llm_tip_dismissed', '1')
    localStorage.setItem('swarm_host_cli_tip_dismissed', '1')
  }, theme)
  // Narrow thread stub only — a greedy `/v1/**` catch-all blanks this
  // environment's Playwright runner page.
  await page.route('**/chat/thread**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agent_id: 'support',
        conversation_id: 'phone-header',
        messages: [],
      }),
    }),
  )
}

async function revealHeaderChrome(page: import('@playwright/test').Page) {
  await page.waitForSelector('.os-app-viewport', { timeout: 15_000 })
  const pill = page.getByTestId('selected-agent-header')
  await expect(pill).toBeAttached({ timeout: 10_000 })
  await page.evaluate(() => {
    const box = document.querySelector('.os-chat-transcript') as HTMLElement | null
    if (box) {
      if (box.scrollTop === 0) box.scrollTop = 1
      box.scrollTop = 0
    }
    ;(document.querySelector('.os-composer__input') as HTMLElement | null)?.blur()
    document
      .querySelector('[data-testid="role-agent-tip-dismiss"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await expect(pill).toBeVisible({ timeout: 10_000 })
  await expect(pill).not.toHaveClass(/os-agent-pill--retracted/)
}

function collectPageNoise(page: import('@playwright/test').Page) {
  const errors: string[] = []
  page.on('pageerror', (err) => {
    errors.push(err.message)
  })
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (/\b40[34]\b/.test(text) || /Failed to load resource/.test(text)) return
    errors.push(text)
  })
  return errors
}

async function measureChrome(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const doc = document.documentElement
    const header = document.querySelector('[data-testid="selected-agent-header"]') as HTMLElement | null
    const badge = document.querySelector('[data-testid="os-header-role-badge"]') as HTMLElement | null
    const name = document.querySelector('[data-testid="os-identity-name"]') as HTMLElement | null
    const composer = document.querySelector('.os-composer') as HTMLElement | null
    const chip =
      (document.querySelector('[data-testid="routing-pill-agent"]') as HTMLElement | null) ||
      (document.querySelector('.os-composer .os-routing-pill') as HTMLElement | null)
    const input = document.querySelector('.os-composer__input') as HTMLElement | null
    const headerBox = header?.getBoundingClientRect()
    const badgeStyle = badge ? getComputedStyle(badge) : null
    const badgeBox = badge?.getBoundingClientRect()
    const nameStyle = name ? getComputedStyle(name) : null
    const nameBox = name?.getBoundingClientRect()
    const namePainted =
      !!name &&
      nameStyle?.display !== 'none' &&
      nameStyle?.visibility !== 'hidden' &&
      (nameBox?.width ?? 0) > 1 &&
      (nameBox?.height ?? 0) > 1
    const badgePainted =
      !!badge &&
      badgeStyle?.display !== 'none' &&
      (badgeBox?.width ?? 0) > 1 &&
      (badgeBox?.height ?? 0) > 1
    const inputStyle = input ? getComputedStyle(input) : null
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      headerWidth: headerBox ? headerBox.width : 0,
      badgeInside: !badgePainted
        ? true
        : !headerBox || !badgeBox
          ? true
          : badgeBox.left >= headerBox.left - 1 && badgeBox.right <= headerBox.right + 1,
      chipWidth: chip ? chip.getBoundingClientRect().width : 0,
      composerWidth: composer ? composer.getBoundingClientRect().width : 0,
      identityMode: header?.getAttribute('data-identity-mode') ?? '',
      title: header?.getAttribute('title') ?? '',
      aria: header?.getAttribute('aria-label') ?? '',
      inputOverflowY: inputStyle?.overflowY ?? '',
      inputOverflow: inputStyle?.overflow ?? '',
      inputWhiteSpace: inputStyle?.whiteSpace ?? '',
      inputTextOverflow: inputStyle?.textOverflow ?? '',
      inputPlaceholder: (input as HTMLTextAreaElement | HTMLInputElement | null)?.placeholder ?? '',
      inputValue: (input as HTMLTextAreaElement | HTMLInputElement | null)?.value ?? '',
      pillContainer: header ? getComputedStyle(header).containerType : '',
      namePainted,
      badgePainted,
      nameText: name?.textContent?.trim() ?? '',
      badgeText: badge?.textContent?.trim() ?? '',
    }
  })
}

test.beforeAll(() => {
  mkdirSync(SWEEP_DIR, { recursive: true })
})

test('auto at 390x844 paints OS Bot and Primary', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'dark')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  const pill = page.getByTestId('selected-agent-header')
  await expect(pill).toHaveAttribute('data-identity-mode', 'auto')
  await expect(page.getByTestId('os-identity-name')).toBeVisible()
  await expect(page.getByTestId('os-identity-name')).toHaveText(/OS Bot/i)
  await expect(page.getByTestId('os-header-role-badge')).toBeVisible()
  await expect(page.getByTestId('os-header-role-badge')).toHaveText(/Primary/i)
  expect(noise, 'no unexpected console errors').toEqual([])
})

test('placeholder at 320 stays one ellipsized line', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'dark')
  await page.setViewportSize({ width: 320, height: 537 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  const geometry = await measureChrome(page)
  expect(geometry.inputValue, 'placeholder-shown state: field is empty').toBe('')
  expect(geometry.inputPlaceholder).toMatch(/Message/i)
  expect(geometry.inputWhiteSpace, 'placeholder does not wrap onto a clipped line').toBe(
    'nowrap',
  )
  expect(
    geometry.inputOverflow === 'hidden' || geometry.inputOverflowY === 'hidden',
    'overflow clips the leftover placeholder instead of wrapping it',
  ).toBe(true)
  expect(geometry.inputTextOverflow).toBe('ellipsis')
  expect(noise, 'no unexpected console errors').toEqual([])
})

test('auto at 320x537 collapses to the avatar and keeps the name on title/aria', async ({
  page,
}) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'dark')
  await page.setViewportSize({ width: 320, height: 537 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  const pill = page.getByTestId('selected-agent-header')
  await expect(pill).toHaveAttribute('data-identity-mode', 'auto')
  await expect(pill).toBeVisible()
  await expect(page.getByTestId('os-identity-name')).toBeHidden()
  const geometry = await measureChrome(page)
  expect(geometry.namePainted, 'painted name is gone at 320').toBe(false)
  expect(geometry.headerWidth, 'pill is a face, not a named badge').toBeLessThan(72)
  const title = (await pill.getAttribute('title')) ?? ''
  const aria = (await pill.getAttribute('aria-label')) ?? ''
  expect(`${aria} ${title}`).toMatch(/OS Bot/i)
  expect(noise, 'no unexpected console errors').toEqual([])
})

for (const viewport of PHONE_VIEWPORTS) {
  test(`phone ${viewport.width}x${viewport.height}: header name is accessible, badge stays inside, no sideways overflow`, async ({
    page,
  }) => {
    const noise = collectPageNoise(page)
    await openSupportChat(page, 'dark')
    await page.setViewportSize(viewport)
    await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
    await revealHeaderChrome(page)

    const pill = page.getByTestId('selected-agent-header')
    const aria = (await pill.getAttribute('aria-label')) ?? ''
    const title = (await pill.getAttribute('title')) ?? ''
    expect(aria.length + title.length, 'full seat name rides on aria-label or title').toBeGreaterThan(0)
    expect(`${aria} ${title}`).toMatch(/OS Bot|support|Support/i)

    const identityMode = await pill.getAttribute('data-identity-mode')
    expect(identityMode === 'auto' || identityMode === 'avatar' || identityMode === 'full').toBe(true)

    const geometry = await measureChrome(page)
    expect(geometry.docOverflow, 'document does not scroll sideways').toBeLessThanOrEqual(0)
    expect(geometry.headerWidth, 'identity pill is at least a face').toBeGreaterThanOrEqual(28)
    expect(
      geometry.pillContainer,
      'the max-content pill is not an inline-size container',
    ).not.toBe('inline-size')
    expect(geometry.badgeInside, 'Primary badge stays inside the identity pill').toBe(true)
    if (geometry.chipWidth > 0) {
      expect(geometry.chipWidth, 'orchestration chip is not a sliver').toBeGreaterThanOrEqual(24)
    }
    expect(geometry.inputOverflowY === 'hidden' || geometry.inputOverflowY === 'clip').toBe(true)
    expect(noise, 'no unexpected console errors').toEqual([])

    await page.screenshot({
      path: `${SWEEP_DIR}/phone-${viewport.width}x${viewport.height}.png`,
      fullPage: false,
    })
  })
}

test('dark viewport sweep: no sideways overflow, chrome attached', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'dark')
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  for (const viewport of DARK_SWEEP) {
    await page.setViewportSize(viewport)
    await page.waitForTimeout(200)
    await revealHeaderChrome(page)
    const geometry = await measureChrome(page)
    expect(geometry.docOverflow, `${viewport.width}x${viewport.height} sideways`).toBeLessThanOrEqual(0)
    await page.screenshot({
      path: `${SWEEP_DIR}/dark-${viewport.width}x${viewport.height}.png`,
      fullPage: false,
    })
  }
  expect(noise).toEqual([])
})

test('one light screenshot at 360x800', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'light')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)
  const geometry = await measureChrome(page)
  expect(geometry.docOverflow).toBeLessThanOrEqual(0)
  await page.screenshot({
    path: `${SWEEP_DIR}/light-360x800.png`,
    fullPage: false,
  })
  expect(noise).toEqual([])
})

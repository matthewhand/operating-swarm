/**
 * Navbar tools collapse at phone size, plus the older mobile-fit contracts.
 *
 * A greedy `/v1/**` stub leaves the Playwright test-runner page blank here
 * (the same stubs mount fine from a raw Chromium session). This spec lets the
 * preview's own proxy answer, waits for the app shell, and asserts real
 * layout: when the hamburger is collapsed, the painted name and Primary badge
 * are visible at 320/360/390.
 *
 * Screenshots land in /tmp/navbar-tools-sweep and are copied to walkthrough
 * artifacts by the runner, not committed.
 */
import { mkdirSync } from 'node:fs'
import { test, expect } from '@playwright/test'

const SWEEP_DIR = '/tmp/navbar-tools-sweep'

const PHONE_VIEWPORTS = [
  { width: 320, height: 537 },
  { width: 360, height: 800 },
  { width: 390, height: 844 },
] as const

const WIDE_VIEWPORTS = [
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
  await page.route('**/chat/thread**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agent_id: 'support',
        conversation_id: 'navbar-tools',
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

async function paintedIdentity(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const doc = document.documentElement
    const header = document.querySelector('[data-testid="selected-agent-header"]') as HTMLElement | null
    const column = header?.querySelector('.os-navbar-identity-text') as HTMLElement | null
    const name =
      (header?.querySelector('[data-testid="os-identity-name"]') as HTMLElement | null) ||
      (header?.querySelector('.os-navbar-identity-label') as HTMLElement | null)
    const badge = document.querySelector('[data-testid="os-header-role-badge"]') as HTMLElement | null
    const toggle = document.querySelector('[data-testid="os-navbar-tools-toggle"]') as HTMLElement | null
    const panel = document.querySelector('[data-testid="os-navbar-tools-panel"]') as HTMLElement | null
    const nameBox = name?.getBoundingClientRect()
    const badgeBox = badge?.getBoundingClientRect()
    const columnStyle = column ? getComputedStyle(column) : null
    const nameStyle = name ? getComputedStyle(name) : null
    const badgeStyle = badge ? getComputedStyle(badge) : null
    const painted = (style: CSSStyleDeclaration | null, box: DOMRect | undefined) =>
      !!style &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      (box?.width ?? 0) > 8 &&
      (box?.height ?? 0) > 8
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      layout: doc.getAttribute('data-os-navbar-tools') ?? '',
      nameText: (name?.textContent ?? '').trim(),
      badgeText: (badge?.textContent ?? '').trim(),
      nameVisible: painted(nameStyle, nameBox),
      badgeVisible: painted(badgeStyle, badgeBox),
      columnDisplay: columnStyle?.display ?? '',
      toggleExpanded: toggle?.getAttribute('aria-expanded') ?? '',
      panelHidden: panel ? panel.hasAttribute('hidden') || getComputedStyle(panel).display === 'none' : true,
      headerWidth: header ? header.getBoundingClientRect().width : 0,
      navbarSettings:
        document.querySelector('header.os-chat-header [data-testid="os-navbar-settings-btn"]') !==
          null ||
        Array.from(document.querySelectorAll('header.os-chat-header button')).some(
          (el) => el.getAttribute('aria-label') === 'Open settings',
        ),
      pillRoom:
        document.querySelector('.os-chat-header__layer')?.getAttribute('data-os-pill-room') ??
        document.documentElement.getAttribute('data-os-pill-room') ??
        '',
    }
  })
}

test.beforeAll(() => {
  mkdirSync(SWEEP_DIR, { recursive: true })
})

for (const viewport of PHONE_VIEWPORTS) {
  test(`collapsed ${viewport.width}x${viewport.height}: painted name and Primary are visible`, async ({
    page,
  }) => {
    const noise = collectPageNoise(page)
    await openSupportChat(page, 'dark')
    await page.setViewportSize(viewport)
    await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
    await revealHeaderChrome(page)

    const toggle = page.getByTestId('os-navbar-tools-toggle')
    await expect(toggle).toBeVisible()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle).toHaveAttribute('aria-controls', 'os-navbar-tools-panel')
    await expect
      .poll(async () => (await paintedIdentity(page)).pillRoom, {
        message: 'collapsed cluster should publish a full free middle',
      })
      .toBe('full')

    const geometry = await paintedIdentity(page)
    expect(geometry.layout, 'document stamps collapsed').toBe('collapsed')
    expect(geometry.panelHidden, 'button row is not painted').toBe(true)
    expect(geometry.pillRoom, 'collapsed cluster publishes a full free middle').toBe('full')
    expect(geometry.nameVisible, 'seat name is painted, not an avatar-only face').toBe(true)
    expect(geometry.nameText).toMatch(/OS Bot|support|Support/i)
    expect(geometry.badgeVisible, 'Primary role badge is painted').toBe(true)
    expect(geometry.badgeText).toMatch(/Primary/i)
    expect(geometry.docOverflow, 'document does not scroll sideways').toBeLessThanOrEqual(0)
    expect(geometry.navbarSettings, 'navbar has no settings cog').toBe(false)
    expect(noise, 'no unexpected console errors').toEqual([])

    await page.screenshot({
      path: `${SWEEP_DIR}/collapsed-dark-${viewport.width}x${viewport.height}.png`,
      fullPage: false,
    })
  })
}

test('a same-tier resize keeps an opened row open, and tablet default has no hamburger', async ({
  page,
}) => {
  await openSupportChat(page, 'dark')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  const toggle = page.getByTestId('os-navbar-tools-toggle')
  const panel = page.getByTestId('os-navbar-tools-panel')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(panel).toBeVisible()

  await page.setViewportSize({ width: 400, height: 800 })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(panel).toBeVisible()
  expect((await paintedIdentity(page)).layout).toBe('expanded')

  await page.setViewportSize({ width: 800, height: 1024 })
  await expect(page.getByTestId('os-navbar-tools-toggle')).toHaveCount(0)
  await expect(page.getByTestId('os-navbar-tools-panel')).toBeVisible()
  expect((await paintedIdentity(page)).layout).toBe('expanded')
})

test('hamburger expands to the full button row and Escape collapses it', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'dark')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)

  const toggle = page.getByTestId('os-navbar-tools-toggle')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('os-navbar-tools-panel')).toBeVisible()

  const expanded = await paintedIdentity(page)
  expect(expanded.layout).toBe('expanded')
  expect(expanded.panelHidden).toBe(false)
  expect(expanded.docOverflow).toBeLessThanOrEqual(0)

  await page.keyboard.press('Escape')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const collapsed = await paintedIdentity(page)
  expect(collapsed.layout).toBe('collapsed')
  expect(collapsed.panelHidden).toBe(true)
  expect(collapsed.nameVisible).toBe(true)
  expect(collapsed.badgeVisible).toBe(true)
  expect(noise).toEqual([])
})

for (const viewport of WIDE_VIEWPORTS) {
  test(`expanded ${viewport.width}x${viewport.height}: button row visible, no hamburger`, async ({
    page,
  }) => {
    const noise = collectPageNoise(page)
    await openSupportChat(page, 'dark')
    await page.setViewportSize(viewport)
    await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
    await revealHeaderChrome(page)

    await expect(page.getByTestId('os-navbar-tools-toggle')).toHaveCount(0)
    await expect(page.getByTestId('os-navbar-tools-panel')).toBeVisible()
    const geometry = await paintedIdentity(page)
    expect(geometry.layout, 'document stamps expanded').toBe('expanded')
    expect(geometry.panelHidden, 'button row is painted').toBe(false)
    expect(geometry.navbarSettings, 'navbar has no settings cog').toBe(false)
    expect(geometry.docOverflow, 'document does not scroll sideways').toBeLessThanOrEqual(0)
    expect(noise, 'no unexpected console errors').toEqual([])

    await page.screenshot({
      path: `${SWEEP_DIR}/expanded-dark-${viewport.width}x${viewport.height}.png`,
      fullPage: false,
    })
  })
}

test('one light collapsed frame at 360x800', async ({ page }) => {
  const noise = collectPageNoise(page)
  await openSupportChat(page, 'light')
  await page.setViewportSize({ width: 360, height: 800 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)
  const geometry = await paintedIdentity(page)
  expect(geometry.nameVisible).toBe(true)
  expect(geometry.badgeVisible).toBe(true)
  expect(geometry.docOverflow).toBeLessThanOrEqual(0)
  await page.screenshot({
    path: `${SWEEP_DIR}/collapsed-light-360x800.png`,
    fullPage: false,
  })
  const toggle = page.getByTestId('os-navbar-tools-toggle')
  await toggle.click()
  await page.screenshot({
    path: `${SWEEP_DIR}/expanded-light-360x800.png`,
    fullPage: false,
  })
  expect(noise).toEqual([])
})

const SETTINGS_VIEWPORTS = [
  { width: 360, height: 800, openDrawer: true },
  { width: 390, height: 844, openDrawer: true },
  { width: 768, height: 1024, openDrawer: true },
  { width: 1280, height: 720, openDrawer: false },
  { width: 1920, height: 1080, openDrawer: false },
] as const

async function openTuckedRail(page: import('@playwright/test').Page) {
  const opener = page.getByRole('button', { name: 'Open agent list' })
  if ((await opener.count()) > 0 && (await opener.isVisible())) {
    await opener.click()
  } else {
    await page.evaluate(() => {
      const start = { identifier: 1, clientX: 8, clientY: 240 }
      const end = { identifier: 1, clientX: 80, clientY: 244 }
      const fire = (type: string, point: { identifier: number; clientX: number; clientY: number }) => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'touches', {
          value: [{ ...point, target: document.body }],
        })
        window.dispatchEvent(event)
      }
      fire('touchstart', start)
      fire('touchmove', end)
      fire('touchend', end)
    })
  }
  await waitForOpenedRailOnScreen(page)
}

/**
 * The tablet/phone drawer is `fixed` + Tailwind `translate` with a 200ms
 * transition. `data-rail-open="true"` flips on the click, before the slide
 * finishes — a screenshot taken then is the rail mid-flight (left labels
 * clipped). Wait for `transitionend` on `translate`/`transform`, then require
 * the painted left edge on-screen. This is settle, not a product offset.
 */
async function waitForOpenedRailOnScreen(page: import('@playwright/test').Page) {
  const rail = page.getByTestId('os-agent-rail')
  await expect(rail).toHaveAttribute('data-rail-open', 'true')
  await rail.evaluate((el) => {
    return new Promise<void>((resolve) => {
      const finish = () => resolve()
      const timer = window.setTimeout(finish, 280)
      const onEnd = (event: Event) => {
        const property = (event as TransitionEvent).propertyName
        if (property && property !== 'transform' && property !== 'translate') return
        window.clearTimeout(timer)
        el.removeEventListener('transitionend', onEnd)
        finish()
      }
      el.addEventListener('transitionend', onEnd)
    })
  })
  await expect
    .poll(async () => rail.evaluate((el) => el.getBoundingClientRect().left), {
      message: 'opened rail left edge must be on-screen after the slide',
    })
    .toBeGreaterThanOrEqual(0)
}

async function assertSettingsFullyInViewport(page: import('@playwright/test').Page) {
  const gear = page.getByTestId('os-rail-settings-button')
  await expect(gear).toBeVisible()
  const box = await gear.boundingBox()
  const viewport = page.viewportSize()
  expect(box, 'Settings has a painted box').not.toBeNull()
  expect(viewport, 'the page has a viewport').not.toBeNull()
  expect(box!.x, 'Settings left edge is in the viewport').toBeGreaterThanOrEqual(0)
  expect(box!.y, 'Settings top edge is in the viewport').toBeGreaterThanOrEqual(0)
  expect(
    box!.x + box!.width,
    'Settings right edge is in the viewport',
  ).toBeLessThanOrEqual(viewport!.width)
  expect(
    box!.y + box!.height,
    'Settings bottom edge is in the viewport',
  ).toBeLessThanOrEqual(viewport!.height)
}

for (const viewport of SETTINGS_VIEWPORTS) {
  test(`no navbar cog at ${viewport.width}x${viewport.height}; Settings is on the side pane`, async ({
    page,
  }) => {
    await openSupportChat(page, 'dark')
    await page.setViewportSize(viewport)
    await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
    await revealHeaderChrome(page)

    await expect(page.locator('header.os-chat-header [data-testid="os-navbar-settings-btn"]')).toHaveCount(
      0,
    )
    await expect(
      page.locator('header.os-chat-header button[aria-label="Open settings"]'),
    ).toHaveCount(0)

    if (viewport.width === 390) {
      await page.screenshot({
        path: `${SWEEP_DIR}/settings-dark-390x844-collapsed.png`,
        fullPage: false,
      })
      const toggle = page.getByTestId('os-navbar-tools-toggle')
      await expect(toggle).toBeVisible()
      await toggle.click()
      await expect(
        page.locator('header.os-chat-header [data-testid="os-navbar-settings-btn"]'),
      ).toHaveCount(0)
      await expect(
        page.locator('header.os-chat-header button[aria-label="Open settings"]'),
      ).toHaveCount(0)
      await page.screenshot({
        path: `${SWEEP_DIR}/settings-dark-390x844-panel-open.png`,
        fullPage: false,
      })
      await page.keyboard.press('Escape')
    }

    if (viewport.openDrawer) {
      await openTuckedRail(page)
    }
    const more = page.getByTestId('os-rail-footer-more')
    if ((await more.count()) > 0 && (await more.isVisible())) {
      await more.click()
    }
    const railGear = page.getByTestId('os-rail-settings-button')
    await expect(railGear).toBeVisible()
    await expect(railGear).toHaveAttribute('aria-label', 'Open settings')

    if (viewport.width === 768) {
      const railLeft = await page
        .getByTestId('os-agent-rail')
        .evaluate((el) => el.getBoundingClientRect().left)
      expect(railLeft, 'tablet rail left edge is on-screen').toBeGreaterThanOrEqual(0)
      await assertSettingsFullyInViewport(page)
    }

    if (viewport.width === 768 || viewport.width === 1280) {
      await page.screenshot({
        path: `${SWEEP_DIR}/settings-dark-${viewport.width}x${viewport.height}.png`,
        fullPage: false,
      })
    }
  })
}

test('768 light: opened rail sits on-screen and Settings is fully in view', async ({
  page,
}) => {
  await openSupportChat(page, 'light')
  await page.setViewportSize({ width: 768, height: 1024 })
  await page.goto('/chat?blueprint=support', { waitUntil: 'domcontentloaded' })
  await revealHeaderChrome(page)
  await openTuckedRail(page)
  const railLeft = await page
    .getByTestId('os-agent-rail')
    .evaluate((el) => el.getBoundingClientRect().left)
  expect(railLeft, 'tablet rail left edge is on-screen').toBeGreaterThanOrEqual(0)
  await assertSettingsFullyInViewport(page)
  await page.screenshot({
    path: `${SWEEP_DIR}/settings-light-768x1024.png`,
    fullPage: false,
  })
})

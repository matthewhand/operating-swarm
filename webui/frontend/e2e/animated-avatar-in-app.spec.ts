/**
 * Success 9 evidence: in-app rail + header pill + chat bubble at product
 * viewports. The isolated proof page is not this evidence.
 *
 * Modeled on `phone-header-composer-320.spec.ts`. `page.route` — greedy or
 * targeted — leaves the Playwright test-runner page blank here (the same
 * fulfils mount from a raw Chromium session). This spec therefore lets the
 * preview serve the document, and answers `/v1` + `/chat/thread` from an
 * init-script `fetch` shim so the rail, header and a hydrated bubble can
 * paint without a live backend.
 */
import { test, expect } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { artifactsDir } from './helpers/artifacts'

const THREAD_BODY = 'The sphere is on the rail, the header pill, and this bubble.'

function collectPageNoise(page: import('@playwright/test').Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (/\b40[34]\b/.test(text) || /Failed to load resource/.test(text)) return
    errors.push(text)
  })
  return errors
}

async function seedInApp(page: import('@playwright/test').Page, theme: 'dark' | 'light') {
  await page.addInitScript(
    ({ resolvedTheme, threadBody }) => {
      localStorage.setItem('swarm_theme', resolvedTheme)
      localStorage.setItem('os.animatedAvatars', 'on')
      localStorage.setItem('os.avatarMotion', 'always')
      localStorage.setItem('swarm_avatar_themes_enabled', JSON.stringify(['blobs', 'bee']))
      localStorage.setItem(
        'agent_avatar_theme_by_agent',
        JSON.stringify({ codey: 'blobs', stewie: 'bee', support: 'blobs' }),
      )
      localStorage.setItem('swarm_role_agent_tip_dismissed', '1')
      localStorage.setItem('swarm_default_llm_tip_dismissed', '1')
      localStorage.setItem('swarm_host_cli_tip_dismissed', '1')

      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      const blueprints = {
        object: 'list',
        data: [
          {
            id: 'codey',
            object: 'blueprint',
            name: 'Codey',
            description: 'Code assistant',
            abbreviation: null,
            required_mcp_servers: [],
            tags: [],
            installed: true,
            compiled: true,
            rail: true,
          },
          {
            id: 'stewie',
            object: 'blueprint',
            name: 'Stewie',
            description: 'Helpful agent',
            abbreviation: null,
            required_mcp_servers: [],
            tags: [],
            installed: true,
            compiled: true,
            rail: true,
          },
        ],
      }

      const originalFetch = window.fetch.bind(window)
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const path = url.startsWith('http') ? new URL(url).pathname + new URL(url).search : url
        if (path.includes('/v1/blueprints')) return Promise.resolve(json(blueprints))
        if (path.includes('/v1/llm-profiles')) {
          return Promise.resolve(
            json({
              object: 'llm_profiles',
              profiles: [],
              default_llm_profile: 'default',
              default_is_auto: true,
              override_per_task: false,
              task_llm_profiles: {},
              auto_picks: { default: 'default' },
              warnings: [],
              routes: {},
              task_classes: ['orchestration', 'auxiliary', 'delegation'],
            }),
          )
        }
        if (path.includes('/v1/models') || path.includes('/v1/teams')) {
          return Promise.resolve(json({ object: 'list', data: [] }))
        }
        if (path.includes('/v1/remotes')) {
          return Promise.resolve(json({ object: 'list', kinds: [], configured: [], data: [] }))
        }
        if (path === '/health' || path.startsWith('/health/')) {
          return Promise.resolve(json({ status: 'ok' }))
        }
        if (path.includes('/chat/thread')) {
          const parsed = new URL(url, window.location.origin)
          const agent = parsed.searchParams.get('agent') || 'codey'
          return Promise.resolve(
            json({
              agent_id: agent,
              conversation_id: `c-animated-${agent}`,
              messages: [
                { role: 'user', content: 'Show the animated face' },
                { role: 'assistant', content: threadBody },
              ],
              summaries: [],
            }),
          )
        }
        return originalFetch(input, init)
      }
    },
    { resolvedTheme: theme, threadBody: THREAD_BODY },
  )
}

async function revealMobileRail(page: import('@playwright/test').Page) {
  const viewport = page.viewportSize()
  if (!viewport || viewport.width >= 768) return
  const rail = page.locator('[data-testid="os-agent-rail"]')
  if (await rail.isVisible().catch(() => false)) return
  await page.evaluate(() => {
    const y = Math.round(window.innerHeight / 2)
    const fire = (type: string, x: number) => {
      const target = document.elementFromPoint(8, y) || document.body
      const touch = new Touch({
        identifier: 1,
        target,
        clientX: x,
        clientY: y,
        pageX: x,
        pageY: y,
      })
      window.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: type === 'touchend' ? [] : [touch],
          targetTouches: type === 'touchend' ? [] : [touch],
          changedTouches: [touch],
        }),
      )
    }
    fire('touchstart', 8)
    fire('touchmove', 80)
    fire('touchend', 80)
  })
  await rail.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => undefined)
}

async function revealChrome(page: import('@playwright/test').Page) {
  await page.waitForSelector('.os-app-viewport', { timeout: 15_000 })
  await expect(page.getByTestId('selected-agent-header')).toBeAttached({ timeout: 15_000 })
  await page.evaluate(() => {
    const box = document.querySelector('.os-chat-transcript') as HTMLElement | null
    if (box) box.scrollTop = 0
    document
      .querySelector('[data-testid="selected-agent-header"]')
      ?.classList.remove('os-agent-pill--retracted')
    const band = document.querySelector('.os-chat-header')
    if (band) {
      band.classList.remove('os-chat-header--hidden')
      band.setAttribute('data-mobile-hidden', 'false')
    }
    document.querySelector('.os-composer__input')?.blur()
  })
  await revealMobileRail(page)
}

async function openChat(
  page: import('@playwright/test').Page,
  blueprint: 'codey' | 'stewie',
  theme: 'dark' | 'light',
) {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto(`/chat?blueprint=${blueprint}`, { waitUntil: 'domcontentloaded' })
  await page.evaluate((resolvedTheme) => {
    document.documentElement.setAttribute('data-theme', resolvedTheme)
  }, theme)
  await revealChrome(page)
  await expect(page.getByRole('log', { name: 'Conversation' }).getByText(THREAD_BODY)).toBeVisible({
    timeout: 10_000,
  })
  await expect(page.locator('svg[data-animated-avatar]').first()).toBeVisible()
}

function headerSphere(page: import('@playwright/test').Page) {
  return page.locator('[data-testid="selected-agent-header"] svg[data-animated-avatar]')
}

async function gazeTowardPointer(page: import('@playwright/test').Page) {
  const sphere = headerSphere(page)
  const host = page.locator('[data-testid="selected-agent-header"] [data-animated-avatar-host]')
  const rail = page.locator('.os-agent-row [data-animated-avatar-host]').first()
  const box = (await host.boundingBox()) || (await sphere.boundingBox())
  expect(box).toBeTruthy()
  await page.mouse.move(box!.x + box!.width - 2, box!.y + 4)
  if (await rail.count()) {
    const railBox = await rail.boundingBox()
    if (railBox) await page.mouse.move(railBox.x + railBox.width - 2, railBox.y + 4)
  }
  await host.dispatchEvent('pointermove', {
    bubbles: true,
    cancelable: true,
    composed: true,
  })
  await page.evaluate(() => {
    const node = document.querySelector(
      '[data-testid="selected-agent-header"] [data-animated-avatar-host]',
    ) as HTMLElement | null
    if (!node) return
    const rect = node.getBoundingClientRect()
    node.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: rect.left + rect.width - 2,
        clientY: rect.top + 4,
      }),
    )
  })
  await expect
    .poll(async () => Number(await sphere.getAttribute('data-gaze-yaw')), { timeout: 3000 })
    .toBeGreaterThan(6)
}

async function pokeSpin(page: import('@playwright/test').Page) {
  const sphere = page.locator('.os-chat-transcript svg[data-animated-avatar]').last()
  await expect(sphere).toBeVisible()
  await sphere.click({ force: true })
  const poked = await page.evaluate(() => {
    const hosts = Array.from(
      document.querySelectorAll('.os-chat-transcript [data-animated-avatar-host]'),
    ) as HTMLElement[]
    const host = hosts.at(-1)
    if (!host) return { hosts: 0, staticAttr: '', poke: '' }
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
    const svg = host.querySelector('svg[data-animated-avatar]')
    return {
      hosts: hosts.length,
      staticAttr: svg?.getAttribute('data-avatar-static') || '',
      poke: svg?.getAttribute('data-poke') || host.getAttribute('data-poke') || '',
    }
  })
  if (poked.poke !== 'spin') {
    await expect
      .poll(async () => (await sphere.getAttribute('data-poke')) || '', { timeout: 2000 })
      .toBe('spin')
  }
  await page.waitForTimeout(280)
}

test.describe('animated avatar in-app evidence', () => {
  test('rail, header pill and bubble: idle, hover gaze, mid-spin', async ({
    page,
  }) => {
    test.setTimeout(120_000)
    const ARTIFACTS = artifactsDir()
    const errors = collectPageNoise(page)
    await seedInApp(page, 'dark')

    const snap = async (name: string) => {
      await page.screenshot({
        path: path.join(ARTIFACTS, name),
        animations: 'disabled',
      })
    }

    await openChat(page, 'codey', 'dark')
    await snap('in-app-animated-idle-dark-1280x720.png')
    await gazeTowardPointer(page)
    await snap('in-app-animated-hover-dark-1280x720.png')
    await pokeSpin(page)
    await snap('in-app-animated-midspin-dark-1280x720.png')

    await page.setViewportSize({ width: 390, height: 844 })
    await revealChrome(page)
    await page.mouse.move(0, 0)
    await snap('in-app-animated-idle-dark-390x844.png')
    await snap('in-app-animated-idle-dark-390x844-rail.png')
    await gazeTowardPointer(page)
    await snap('in-app-animated-hover-dark-390x844.png')
    await pokeSpin(page)
    await snap('in-app-animated-midspin-dark-390x844.png')

    await seedInApp(page, 'light')
    await openChat(page, 'codey', 'light')
    await snap('in-app-animated-idle-light-1280x720.png')
    await page.setViewportSize({ width: 390, height: 844 })
    await revealChrome(page)
    await snap('in-app-animated-idle-light-390x844.png')
    await snap('in-app-animated-idle-light-390x844-rail.png')

    await seedInApp(page, 'dark')
    await openChat(page, 'stewie', 'dark')
    const bee = page.locator(
      '[data-testid="selected-agent-header"] svg[data-animated-avatar][data-avatar-theme="bee"]',
    )
    await expect(bee).toBeVisible({ timeout: 10_000 })
    await expect(bee.locator('[data-theme-surface-patch]').first()).toBeAttached()
    await snap('in-app-animated-bee-idle-dark-1280x720.png')
    await snapZoomedCrops(page, ARTIFACTS, 'idle', '1280x720')
    await pokeSpin(page)
    await snap('in-app-animated-bee-midspin-dark-1280x720.png')
    await snapZoomedCrops(page, ARTIFACTS, 'midspin', '1280x720')

    await page.setViewportSize({ width: 390, height: 844 })
    await revealChrome(page)
    await page.mouse.move(0, 0)
    await snap('in-app-animated-bee-idle-dark-390x844.png')
    await snap('in-app-animated-bee-idle-dark-390x844-rail.png')
    await snapZoomedCrops(page, ARTIFACTS, 'idle', '390x844')
    await pokeSpin(page)
    await snap('in-app-animated-bee-midspin-dark-390x844.png')
    await snapZoomedCrops(page, ARTIFACTS, 'midspin', '390x844')

    expect(errors, errors.join('\n')).toEqual([])
  })
})

async function snapZoomedCrops(
  page: import('@playwright/test').Page,
  dir: string,
  pose: 'idle' | 'midspin',
  viewport: string,
) {
  const header = page.locator('[data-testid="selected-agent-header"]')
  const headerSphere = header.locator('svg[data-animated-avatar]')
  const bubbleSphere = page.locator('.os-chat-transcript svg[data-animated-avatar]').last()
  await expect(headerSphere).toBeVisible()
  await expect(bubbleSphere).toBeVisible()
  await writeZoomedCrop(
    page,
    header,
    path.join(dir, `in-app-animated-bee-${pose}-header-2x-${viewport}.png`),
  )
  await writeZoomedCrop(
    page,
    bubbleSphere,
    path.join(dir, `in-app-animated-bee-${pose}-bubble-2x-${viewport}.png`),
  )
}

async function writeZoomedCrop(
  page: import('@playwright/test').Page,
  target: import('@playwright/test').Locator,
  dest: string,
  zoom = 2,
) {
  const box = await target.boundingBox()
  expect(box, `missing box for ${dest}`).toBeTruthy()
  const pad = 10
  const viewport = page.viewportSize()
  const clip = {
    x: Math.max(0, Math.floor(box!.x - pad)),
    y: Math.max(0, Math.floor(box!.y - pad)),
    width: Math.min(
      Math.ceil(box!.width + pad * 2),
      (viewport?.width ?? 1280) - Math.max(0, Math.floor(box!.x - pad)),
    ),
    height: Math.min(
      Math.ceil(box!.height + pad * 2),
      (viewport?.height ?? 720) - Math.max(0, Math.floor(box!.y - pad)),
    ),
  }
  expect(clip.width).toBeGreaterThan(8)
  expect(clip.height).toBeGreaterThan(8)
  const buffer = await page.screenshot({ clip, animations: 'disabled' })
  const zoomed = await page.evaluate(
    async ({ b64, scale }) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('no 2d context')
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
    },
    { b64: buffer.toString('base64'), scale: zoom },
  )
  writeFileSync(dest, Buffer.from(zoomed, 'base64'))
}

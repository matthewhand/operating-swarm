/**
 * In-app evidence for state effects: orbit, progress, radar, bang and a
 * mid-swish frame. The isolated proof page is not this evidence.
 *
 * Same ChatPage seed as the phase-1 in-app spec: an init-script fetch shim
 * answers /v1 and /chat/thread. The overlay clock is pinned through the
 * debug seam so each shot is a chosen frame, not a rAF race.
 */
import { test, expect } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { artifactsDir } from './helpers/artifacts'

const THREAD_BODY = 'The sphere is on the rail, the header pill, and this bubble.'

type EffectShot = {
  name: 'orbit' | 'progress' | 'radar' | 'bang' | 'swish'
  state: 'thinking' | 'streaming' | 'working' | 'failed'
  clockMs?: number
  swishAt?: 'start' | 'mid' | 'end'
  pulse?: 'send' | 'receive' | null
}

const EFFECTS: EffectShot[] = [
  { name: 'orbit', state: 'thinking', clockMs: 900 },
  { name: 'progress', state: 'streaming', clockMs: 1250 },
  { name: 'radar', state: 'working', clockMs: 420 },
  { name: 'bang', state: 'failed', clockMs: 180 },
  { name: 'swish', state: 'thinking', swishAt: 'mid' },
]

const SWISH_FRAMES: Array<{ at: 'start' | 'mid' | 'end'; label: string }> = [
  { at: 'start', label: 'start' },
  { at: 'mid', label: 'mid90' },
  { at: 'end', label: 'end' },
]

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

async function pinEffect(page: import('@playwright/test').Page, shot: EffectShot) {
  await page.evaluate((next) => {
    window.__osSetAvatarEffectDebug?.({
      state: next.state,
      clockMs: next.clockMs,
      swishAt: next.swishAt,
      pulse: next.pulse ?? null,
    })
  }, shot)
  const sphere = page.locator('[data-testid="selected-agent-header"] svg[data-animated-avatar]')
  await expect
    .poll(async () => (await sphere.getAttribute('data-avatar-motion-state')) || '', { timeout: 3000 })
    .toBe(shot.state)
  if (shot.name === 'orbit' || (shot.name === 'swish' && shot.swishAt !== 'start')) {
    await expect(sphere.locator('[data-orbit-dot]').first()).toBeAttached()
  }
  if (shot.name === 'progress') {
    await expect(sphere.locator('[data-progress-ring]')).toBeAttached()
  }
  if (shot.name === 'radar') {
    await expect(sphere.locator('[data-radar-ring]').first()).toBeAttached()
  }
  if (shot.name === 'bang') {
    await expect(sphere.locator('[data-bang-bar]')).toBeAttached()
    await expect(sphere.locator('[data-bang-dot]')).toBeAttached()
  }
  if (shot.swishAt === 'start') {
    await expect
      .poll(async () => Math.abs(Number(await sphere.getAttribute('data-swish-yaw'))), { timeout: 3000 })
      .toBeLessThan(8)
  }
  if (shot.swishAt === 'mid') {
    await expect
      .poll(async () => Math.abs(Number(await sphere.getAttribute('data-swish-yaw'))), { timeout: 3000 })
      .toBeGreaterThan(80)
    await expect
      .poll(async () => Math.abs(Number(await sphere.getAttribute('data-swish-yaw'))), { timeout: 3000 })
      .toBeLessThan(100)
  }
  if (shot.swishAt === 'end') {
    await expect
      .poll(async () => Math.abs(Number(await sphere.getAttribute('data-swish-yaw'))), { timeout: 3000 })
      .toBeGreaterThan(170)
  }
}

async function writeZoomedCrop(
  page: import('@playwright/test').Page,
  target: import('@playwright/test').Locator,
  dest: string,
  zoom = 2,
  pad = 10,
) {
  const box = await target.boundingBox()
  expect(box, `missing box for ${dest}`).toBeTruthy()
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

function cropPadFor(effect: string): number {
  return effect === 'bang' || effect === 'orbit' || effect.startsWith('swish') ? 36 : 10
}

async function snapCrops(
  page: import('@playwright/test').Page,
  dir: string,
  effect: string,
  viewport: string,
  theme: 'dark' | 'light',
) {
  const header = page.locator('[data-testid="selected-agent-header"]')
  const headerSphere = header.locator('svg[data-animated-avatar]')
  const bubbleSphere = page.locator('.os-chat-transcript svg[data-animated-avatar]').last()
  await expect(headerSphere).toBeVisible()
  await expect(bubbleSphere).toBeVisible()
  const pad = cropPadFor(effect)
  await writeZoomedCrop(
    page,
    header,
    path.join(dir, `in-app-effect-${effect}-header-2x-${theme}-${viewport}.png`),
    2,
    pad,
  )
  await writeZoomedCrop(
    page,
    bubbleSphere,
    path.join(dir, `in-app-effect-${effect}-bubble-2x-${theme}-${viewport}.png`),
    2,
    pad,
  )
}

async function snapRail(
  page: import('@playwright/test').Page,
  dir: string,
  effect: string,
  viewport: string,
  theme: 'dark' | 'light',
) {
  const rail = page.locator('[data-testid="os-agent-rail"]')
  const railSphere = rail.locator('svg[data-animated-avatar]').first()
  if (!(await railSphere.isVisible().catch(() => false))) return
  await writeZoomedCrop(
    page,
    railSphere,
    path.join(dir, `in-app-effect-${effect}-rail-2x-${theme}-${viewport}.png`),
    2,
    cropPadFor(effect),
  )
}

async function snapBangSurfaces(
  page: import('@playwright/test').Page,
  dir: string,
  viewport: string,
  theme: 'dark' | 'light',
) {
  await revealChrome(page)
  const surfaces: Array<[string, import('@playwright/test').Locator]> = [
    [
      'header',
      page.locator('[data-testid="selected-agent-header"] svg[data-animated-avatar]'),
    ],
    ['bubble', page.locator('.os-chat-transcript svg[data-animated-avatar]').last()],
    ['rail', page.locator('[data-testid="os-agent-rail"] svg[data-animated-avatar]').first()],
  ]
  for (const [name, target] of surfaces) {
    if (!(await target.isVisible().catch(() => false))) continue
    await writeZoomedCrop(
      page,
      target,
      path.join(dir, `in-app-effect-bang-${name}-1x-${theme}-${viewport}.png`),
      1,
      16,
    )
    await writeZoomedCrop(
      page,
      target,
      path.join(dir, `in-app-effect-bang-${name}-2x-${theme}-${viewport}.png`),
      2,
      16,
    )
  }
}

async function writeSwishStrip(
  page: import('@playwright/test').Page,
  dir: string,
  agent: 'codey' | 'stewie',
  frames: string[],
) {
  const dest = path.join(dir, `in-app-effect-swish-strip-${agent}-dark-1280x720.png`)
  const imagesB64 = frames.map((file) => readFileSync(file).toString('base64'))
  const zoomed = await page.evaluate(async (payloads) => {
    const images = await Promise.all(
      payloads.map(
        (b64) =>
          new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image()
            img.onload = () => resolve(img)
            img.onerror = () => reject(new Error('decode strip frame'))
            img.src = `data:image/png;base64,${b64}`
          }),
      ),
    )
    const gap = 8
    const width = images.reduce((sum, img) => sum + img.width, 0) + gap * (images.length - 1)
    const height = Math.max(...images.map((img) => img.height))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('no 2d context')
    ctx.fillStyle = '#18181b'
    ctx.fillRect(0, 0, width, height)
    let x = 0
    for (const img of images) {
      ctx.drawImage(img, x, Math.round((height - img.height) / 2))
      x += img.width + gap
    }
    return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length)
  }, imagesB64)
  writeFileSync(dest, Buffer.from(zoomed, 'base64'))
}

test.describe('animated avatar state-effect evidence', () => {
  test('orbit, progress, radar, bang and mid-swish at product viewports', async ({ page }) => {
    test.setTimeout(300_000)
    const ARTIFACTS = artifactsDir()
    const errors = collectPageNoise(page)
    await seedInApp(page, 'dark')
    await openChat(page, 'stewie', 'dark')

    const snap = async (name: string) => {
      await page.screenshot({
        path: path.join(ARTIFACTS, name),
        animations: 'disabled',
      })
    }

    const captureSwishStrip = async (agent: 'codey' | 'stewie') => {
      const frames: string[] = []
      for (const frame of SWISH_FRAMES) {
        await pinEffect(page, { name: 'swish', state: 'thinking', swishAt: frame.at })
        const dest = path.join(
          ARTIFACTS,
          `in-app-effect-swish-${agent}-${frame.label}-header-2x-dark-1280x720.png`,
        )
        await writeZoomedCrop(
          page,
          page.locator('[data-testid="selected-agent-header"]'),
          dest,
          2,
          cropPadFor('swish'),
        )
        frames.push(dest)
      }
      await writeSwishStrip(page, ARTIFACTS, agent, frames)
    }

    for (const effect of EFFECTS) {
      await pinEffect(page, effect)
      await snap(`in-app-effect-${effect.name}-dark-1280x720.png`)
      await snapCrops(page, ARTIFACTS, effect.name, '1280x720', 'dark')
      if (effect.name === 'bang') {
        await snapBangSurfaces(page, ARTIFACTS, '1280x720', 'dark')
      }
    }
    await captureSwishStrip('stewie')

    await page.setViewportSize({ width: 390, height: 844 })
    await revealChrome(page)
    for (const effect of EFFECTS) {
      await pinEffect(page, effect)
      await snap(`in-app-effect-${effect.name}-dark-390x844.png`)
      await snapCrops(page, ARTIFACTS, effect.name, '390x844', 'dark')
      if (effect.name === 'bang') {
        await snapBangSurfaces(page, ARTIFACTS, '390x844', 'dark')
      }
    }

    await seedInApp(page, 'dark')
    await openChat(page, 'codey', 'dark')
    await captureSwishStrip('codey')

    await seedInApp(page, 'light')
    await openChat(page, 'stewie', 'light')
    await pinEffect(page, EFFECTS[0])
    await snap('in-app-effect-orbit-light-1280x720.png')
    await snapCrops(page, ARTIFACTS, 'orbit', '1280x720', 'light')
    await pinEffect(page, { name: 'bang', state: 'failed', clockMs: 180 })
    await snapCrops(page, ARTIFACTS, 'bang', '1280x720', 'light')
    await snapBangSurfaces(page, ARTIFACTS, '1280x720', 'light')
    await page.setViewportSize({ width: 390, height: 844 })
    await revealChrome(page)
    await pinEffect(page, EFFECTS[0])
    await snap('in-app-effect-orbit-light-390x844.png')
    await snapCrops(page, ARTIFACTS, 'orbit', '390x844', 'light')
    await pinEffect(page, { name: 'bang', state: 'failed', clockMs: 180 })
    await snapCrops(page, ARTIFACTS, 'bang', '390x844', 'light')
    await snapBangSurfaces(page, ARTIFACTS, '390x844', 'light')

    expect(errors, errors.join('\n')).toEqual([])
  })
})

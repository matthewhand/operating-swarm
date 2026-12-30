/**
 * Geometry check for #2519: after the Edit Agent picker opens at 320x537,
 * Reset's full hit box must sit inside `.os-agent-editor-panels` (the clip
 * that swallowed it on a Galaxy S10e). jsdom cannot measure this.
 *
 *   npm run build && npm run serve -- --host 127.0.0.1 --port 4174
 *   BASE=http://127.0.0.1:4174 node scripts/measure-avatar-body-reset-2519.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const BASE = process.env.BASE || 'http://127.0.0.1:4174'
const OUT = process.env.OUT || resolve(fileURLToPath(new URL('.', import.meta.url)), '../dist/artifacts')
mkdirSync(OUT, { recursive: true })

const profile = {
  object: 'agent_profile',
  agent_id: 'codey',
  display_name: 'Codey',
  description: 'Writes and reviews code.',
  title: 'Engineer',
  role: 'engineer',
  avatar_shape: 'circle',
  avatar_color: '#6366f1',
  avatar_body_shape: 'star',
  avatar_path: null,
}
profile.profile = { ...profile }
profile.pack = {
  schema: 1,
  kind: 'agent_template',
  agent_id: 'codey',
  profile: { ...profile.profile },
}

function fixture(pathname, method) {
  if (pathname.startsWith('/health')) return { status: 'ok' }
  if (pathname.startsWith('/v1/blueprints') || pathname.startsWith('/v1/models')) {
    return {
      object: 'list',
      data: [
        {
          id: 'codey',
          object: 'blueprint',
          name: 'Codey',
          description: 'Writes and reviews code.',
          abbreviation: 'CDY',
          required_mcp_servers: [],
          tags: [],
          installed: true,
          compiled: true,
          rail: true,
          kind: 'blueprint',
          role: 'engineer',
        },
      ],
    }
  }
  if (pathname.startsWith('/v1/llm-profiles')) {
    return { object: 'llm_profiles', profiles: [], default_llm_profile: '' }
  }
  if (/\/v1\/agents\/[^/]+\/profile\/?$/.test(pathname)) return profile
  if (/\/v1\/agents\/[^/]+\/settings\/?$/.test(pathname)) {
    return {
      object: 'agent_settings',
      agent_id: 'codey',
      new_chat_per_task: false,
      use_suggestions: false,
      suggestions_count: 3,
      command_allowlist: { allow: [], deny: [], ask: [] },
      mcp_tool_grants: [],
      mcp_tool_grants_set: false,
      default_model_provider: '',
      default_model: '',
      profile,
    }
  }
  if (method === 'GET') return { object: 'list', data: [], results: [], profiles: [] }
  return { ok: true }
}

function edges(box) {
  return { top: box.y, right: box.x + box.w, bottom: box.y + box.h, left: box.x }
}

function fullyInside(inner, outer) {
  return (
    inner.top >= outer.top &&
    inner.bottom <= outer.bottom &&
    inner.left >= outer.left &&
    inner.right <= outer.right
  )
}

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  args: CHROMIUM_ARGS,
})
const context = await browser.newContext({
  viewport: { width: 320, height: 537 },
  colorScheme: 'dark',
  reducedMotion: 'reduce',
})
await context.addInitScript(() => {
  localStorage.setItem('swarm_theme', 'dark')
  document.documentElement.dataset.theme = 'dark'
})
const page = await context.newPage()
const errors = []
page.on('pageerror', (err) => errors.push(err.message))

await page.route('**/*', async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin !== new URL(BASE).origin) return route.abort()
  if (/^\/(v1|api|chat\/|health|accounts|team_rosters)/.test(url.pathname)) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(fixture(url.pathname, request.method())),
    })
  }
  return route.continue()
})

await page.goto(`${BASE}/chat?blueprint=codey`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => Boolean(document.getElementById('root')?.childElementCount), null, {
  timeout: 20000,
})
await page.evaluate(() => {
  document.documentElement.dataset.theme = 'dark'
  window.dispatchEvent(new CustomEvent('swarm:set-theme', { detail: 'dark' }))
  window.dispatchEvent(
    new CustomEvent('swarm:open-agent-editor', { detail: { agentId: 'codey', agentName: 'Codey' } }),
  )
})
await page.getByTestId('agent-editor-avatar-trigger').waitFor({ state: 'visible', timeout: 20000 })
await page.getByTestId('agent-editor-avatar-trigger').click()
await page.getByTestId('agent-avatar-body-dialog').waitFor({ state: 'visible' })
const scroll = page.getByTestId('agent-avatar-body-scroll')
await scroll.evaluate((node) => {
  node.scrollTop = node.scrollHeight
})
const reset = page.getByTestId('agent-avatar-body-reset')
await reset.waitFor({ state: 'visible' })

const geometry = await page.evaluate(() => {
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, w: r.width, h: r.height }
  }
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    panels: box(document.querySelector('.os-agent-editor-panels')),
    dialog: box(document.querySelector('[data-testid="agent-avatar-body-dialog"]')),
    scroll: box(document.querySelector('[data-testid="agent-avatar-body-scroll"]')),
    reset: box(document.querySelector('[data-testid="agent-avatar-body-reset"]')),
    footer: box(document.querySelector('[data-testid="agent-avatar-body-footer"]')),
  }
})

const shot = `${OUT}/edit-agent-picker-320x537-dark-reset-reachable.png`
await page.screenshot({ path: shot, fullPage: false })

const resetBox = geometry.reset
const clip = geometry.panels
if (!resetBox || !clip) {
  throw new Error('Reset or editor panels did not render')
}
const resetEdges = edges(resetBox)
const clipEdges = edges(clip)
const ok = fullyInside(resetEdges, clipEdges)
writeFileSync(
  `${OUT}/edit-agent-picker-320x537-reset-geometry.json`,
  JSON.stringify({ geometry, resetInsidePanels: ok }, null, 2),
)

await context.close()
await browser.close()

if (!ok) {
  console.error(
    `Reset ${JSON.stringify(resetEdges)} is not inside panels ${JSON.stringify(clipEdges)}`,
  )
  process.exit(1)
}
console.log(`Reset fully inside panels at 320x537; wrote ${shot}`)
if (errors.some((msg) => /avatar|picker|reset/i.test(msg))) {
  console.error(errors.join('\n'))
  process.exit(1)
}

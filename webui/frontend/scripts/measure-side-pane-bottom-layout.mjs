/**
 * Side pane bottom items — overflow and hamburger presence, MEASURED.
 *
 * jsdom cannot answer whether the footer overflows at 360/390/768/1280/1920.
 * This harness builds the real SPA (project vite.config + production
 * index.html / stylesheet) and drives Chromium against that preview the
 * same way `e2e/navbar-mobile-agentpick.spec.ts` does: real `/chat` routes,
 * real chrome, stubbed REST only.
 *
 *   node scripts/measure-side-pane-bottom-layout.mjs
 */
import { chromium } from 'playwright'
import { build } from 'vite'
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
const TMP = join(FRONTEND, '.side-pane-bottom-app')
const OUT = join(TMP, 'dist')
const ARTIFACTS = '/opt/cursor/artifacts/side-pane-bottom-app'

const VIEWPORTS = [
  { width: 360, height: 800, expectHamburger: true, name: '360' },
  { width: 390, height: 844, expectHamburger: true, name: '390' },
  { width: 768, height: 1024, expectHamburger: false, name: '768' },
  { width: 1280, height: 720, expectHamburger: false, name: '1280' },
  { width: 1920, height: 1080, expectHamburger: false, name: '1920' },
]

const CLUSTER_ROWS = [
  'os-rail-feedback-button',
  'os-rail-fleet-link',
  'rail-server-icon',
]

const PINS = [
  { id: 'os-bot', name: 'OS Bot' },
  { id: 'demo', name: 'Demo' },
  { id: 'pinned-2', name: 'Pinned 2' },
  { id: 'pinned-3', name: 'Pinned 3' },
]
const ROWS = [
  { agent_id: 'os-bot', name: 'OS Bot', kind: 'api', description: 'Talk about the other agent.' },
  { agent_id: 'demo', name: 'Demo', kind: 'api', description: 'Concurrent group.' },
  { agent_id: 'support', name: 'Support', kind: 'api', description: 'Helper' },
  { agent_id: 'codey', name: 'Codey', kind: 'api', description: 'Code assistant' },
  { agent_id: 'agent', name: 'agent', kind: 'api', description: 'Worker' },
  { agent_id: 'coder', name: 'coder', kind: 'api', description: 'Coder' },
  ...Array.from({ length: 8 }, (_, i) => ({
    agent_id: `row-${i}`,
    name: `Row ${i}`,
    kind: 'api',
    description: `Row ${i} description`,
  })),
]
const BLUEPRINTS = ROWS.map((row) => ({
  id: row.agent_id,
  object: 'blueprint',
  name: row.name,
  description: row.description,
  abbreviation: null,
  required_mcp_servers: [],
  tags: [],
  installed: true,
  compiled: true,
  rail: true,
}))
const TEAMS = [
  {
    id: 'demo-rig',
    object: 'team_roster',
    name: 'Demo Rig',
    description: 'agent · coder',
    sequential: false,
    members: [
      { id: 'agent', name: 'agent', kind: 'api', role: 'coder', source: 'blueprint:agent' },
      { id: 'coder', name: 'coder', kind: 'api', role: 'coder', source: 'blueprint:coder' },
    ],
    wires: { handoff: true, as_tool: true },
  },
]
const PREFS = {
  object: 'user_preferences',
  principal: 'session:probe',
  guest: true,
  empty: true,
  favourites: PINS.map((pin) => pin.id),
  hidden_agents: ['gate', 'skeptic'],
}
const THREAD = {
  agent_id: 'os-bot',
  conversation_id: 'side-pane-bottom',
  messages: [],
  summaries: [],
}
const LLM = {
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
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
}

function json(payload) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  }
}

function emptyList() {
  return json({ object: 'list', data: [] })
}

function fulfillApi(route) {
  const path = new URL(route.request().url()).pathname
  if (path.includes('/v1/agents/designs') || path.includes('/v1/agents/designed')) {
    return route.fulfill(json({ object: 'list', data: ROWS }))
  }
  if (path.includes('/v1/blueprints') || path.includes('/v1/models')) {
    return route.fulfill(json({ object: 'list', data: BLUEPRINTS }))
  }
  if (path.includes('/v1/preferences')) return route.fulfill(json(PREFS))
  if (path.includes('/chat/thread')) return route.fulfill(json(THREAD))
  if (path.includes('/v1/llm-profiles')) return route.fulfill(json(LLM))
  if (path.includes('/v1/cli-agents')) {
    return route.fulfill(json({ clis: [], native_consensus: {}, catalog: {}, rail: [] }))
  }
  if (path.includes('/v1/remotes')) {
    return route.fulfill(json({ object: 'list', kinds: [], configured: [], data: [] }))
  }
  if (path.includes('/v1/team-rosters') || path.includes('/team_rosters')) {
    return route.fulfill(json({ object: 'list', data: TEAMS }))
  }
  if (path.includes('/v1/teams')) return route.fulfill(emptyList())
  if (path.includes('/health')) return route.fulfill(json({ status: 'ok' }))
  if (path.includes('/v1/runtime')) {
    return route.fulfill(json({ mode: 'measure', known: true, tone: 'info', title: '', message: '' }))
  }
  if (path.startsWith('/v1/') || path.startsWith('/chat/') || path.startsWith('/api/')) {
    return route.fulfill(emptyList())
  }
  return route.continue()
}

function serve(dir) {
  const root = resolve(dir)
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    let file = join(root, normalize(decodeURIComponent(url.pathname)))
    if (!file.startsWith(root)) {
      res.writeHead(403).end('forbidden')
      return
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      file = join(root, 'index.html')
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)))
}

const INIT = (theme) => {
  class ProbeSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = 1
    onopen = null
    onmessage = null
    onclose = null
    onerror = null
    send() {}
    close() {}
    addEventListener(type, handler) {
      if (type === 'open') this.onopen = handler
    }
    removeEventListener() {}
    constructor() {
      queueMicrotask(() => {
        if (typeof this.onopen === 'function') this.onopen(new Event('open'))
      })
    }
  }
  window.WebSocket = ProbeSocket
  try {
    localStorage.setItem('swarm_pinned_agents', JSON.stringify([
      { id: 'os-bot', name: 'OS Bot' },
      { id: 'demo', name: 'Demo' },
      { id: 'pinned-2', name: 'Pinned 2' },
      { id: 'pinned-3', name: 'Pinned 3' },
    ]))
    localStorage.setItem('swarm_hidden_agents', JSON.stringify(['gate', 'skeptic']))
    localStorage.setItem('swarm_rail_width', '256')
    localStorage.setItem('swarm_theme', theme)
    localStorage.setItem('swarm_role_agent_tip_dismissed', '1')
    localStorage.setItem('swarm_default_llm_tip_dismissed', '1')
    localStorage.setItem('swarm_host_cli_tip_dismissed', '1')
  } catch {
    /* about:blank / restricted document */
  }
}

const MEASURE = `(async () => {
  const settle = async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await new Promise((r) => setTimeout(r, 280))
  }
  await settle()
  const round = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)
  const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), w: round(r.width), h: round(r.height) }
  }
  const footer = byTestId('sidebar-footer-container')
  const bottom = byTestId('os-rail-bottom')
  const hidden = byTestId('hidden-bots-row')
  const rail = byTestId('os-agent-rail')
  const more = byTestId('os-rail-footer-more')
  const settings = byTestId('os-rail-settings-button')
  const settingsLabel = settings?.querySelector('.os-settings-label') || settings
  const scroller = byTestId('rail-agent-scroller')
  const header = document.querySelector('.os-chat-header')
  const composer = document.querySelector('.os-composer')
  const composerInput = document.querySelector('.os-composer__input')
  const nativeFile = [...document.querySelectorAll('input[type="file"]')].find((el) => {
    const s = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return s.display !== 'none' && s.visibility !== 'hidden' && Number.parseFloat(s.opacity || '1') > 0.05 && r.width > 24 && r.height > 12
  })
  const composerStyle = composer ? getComputedStyle(composer) : null
  const cluster = ${JSON.stringify(CLUSTER_ROWS)}.filter((id) => Boolean(byTestId(id)))
  const bottomBox = box(bottom) || box(footer)
  const hiddenBox = box(hidden)
  const scrollerBox = box(scroller)
  const settingsBox = box(settingsLabel)
  const settingsInViewport = Boolean(
    settingsBox &&
      settingsBox.w > 0 &&
      settingsBox.h > 0 &&
      settingsBox.top >= 0 &&
      settingsBox.left >= 0 &&
      settingsBox.bottom <= window.innerHeight &&
      settingsBox.right <= window.innerWidth,
  )
  const rowHitsHidden = []
  if (hiddenBox && hiddenBox.h > 2 && hiddenBox.w > 2) {
    const samples = [
      [hiddenBox.left + 12, hiddenBox.top + 4],
      [hiddenBox.left + hiddenBox.w / 2, hiddenBox.top + Math.min(8, hiddenBox.h / 2)],
      [hiddenBox.right - 12, hiddenBox.top + 4],
    ]
    for (const [x, y] of samples) {
      const hit = document.elementFromPoint(x, y)
      const row = hit && hit.closest('[data-rail-id]')
      if (row && !hidden.contains(row)) rowHitsHidden.push(row.getAttribute('data-rail-id'))
    }
  }
  const visibleRows = [...document.querySelectorAll('[data-rail-id]')].map((el) => {
    const r = box(el)
    return { id: el.getAttribute('data-rail-id'), box: r }
  })
  const lastVisible = visibleRows
    .filter((row) => row.box && scrollerBox && row.box.bottom > scrollerBox.top && row.box.top < scrollerBox.bottom)
    .sort((a, b) => a.box.bottom - b.box.bottom)
    .at(-1)
  return {
    morePresent: Boolean(more),
    moreExpanded: more ? more.getAttribute('aria-expanded') : null,
    settingsPresent: Boolean(settings),
    settingsBox,
    settingsH: box(settings)?.h ?? null,
    settingsInViewport,
    footerBox: box(footer),
    bottomBox,
    hiddenBox,
    railBox: box(rail),
    scrollerBox,
    realHeader: Boolean(header),
    realComposer: Boolean(composer && composerInput),
    styledComposer: Boolean(
      composer &&
        composerInput &&
        !nativeFile &&
        composerStyle &&
        Number.parseFloat(composerStyle.borderRadius) >= 16,
    ),
    composerRadius: composerStyle ? composerStyle.borderRadius : null,
    nativeFileVisible: Boolean(nativeFile),
    clusterMounted: cluster,
    overlappingRows: [...new Set(rowHitsHidden)],
    lastRowClearsHidden: Boolean(
      !hiddenBox ||
        hiddenBox.h < 2 ||
        (scrollerBox && scrollerBox.bottom <= hiddenBox.top),
    ),
    lastVisibleId: lastVisible?.id ?? null,
    lastVisibleBottom: lastVisible?.box?.bottom ?? null,
    scrollerClearsBottom: Boolean(scrollerBox && bottomBox && scrollerBox.bottom <= bottomBox.top),
    documentScrollWidth: round(document.documentElement.scrollWidth),
    documentScrollHeight: round(document.documentElement.scrollHeight),
    innerWidth: round(window.innerWidth),
    innerHeight: round(window.innerHeight),
    footerOverflowX: footer ? round(footer.scrollWidth - footer.clientWidth) : null,
    railOverflowX: rail ? round(rail.scrollWidth - rail.clientWidth) : null,
    relationWrap: (() => {
      const name = document.querySelector('.os-rail-relation__name')
      if (!name) return null
      const s = getComputedStyle(name)
      return { whiteSpace: s.whiteSpace, overflow: s.overflow, textOverflow: s.textOverflow }
    })(),
  }
})()
`

const failures = []
function fail(caseName, line) {
  failures.push(`${caseName}: ${line}`)
}

async function settleChrome(page) {
  await page.waitForSelector('.os-app-viewport', { timeout: 20_000 })
  await page.waitForSelector('.os-chat-header', { timeout: 20_000 })
  await page.waitForSelector('.os-composer__input', { timeout: 20_000 })
  await page.waitForSelector('[data-testid="sidebar-footer-container"]', {
    state: 'attached',
    timeout: 20_000,
  })
  await page.evaluate(() => {
    const box = document.querySelector('.os-chat-transcript')
    if (box) {
      if (box.scrollTop === 0) box.scrollTop = 1
      box.scrollTop = 0
    }
    document.querySelector('.os-composer__input')?.blur()
    document
      .querySelector('[data-testid="role-agent-tip-dismiss"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

async function openRail(page) {
  const rail = page.locator('[data-testid="os-agent-rail"]')
  await rail.waitFor({ state: 'attached', timeout: 20_000 })
  if ((await rail.getAttribute('data-rail-open')) === 'true') {
    await page.waitForTimeout(250)
    return
  }
  const toggle = page.getByRole('button', { name: /Open agent list|Open agents sidebar/i })
  if ((await toggle.count()) > 0) {
    await toggle.first().click()
  } else {
    await page.evaluate(() => {
      const send = (type, x, y, done = false) => {
        const touch = new Touch({ identifier: 1, target: document.body, clientX: x, clientY: y })
        window.dispatchEvent(
          new TouchEvent(type, {
            bubbles: true,
            touches: done ? [] : [touch],
            changedTouches: [touch],
          }),
        )
      }
      send('touchstart', 8, 240)
      send('touchmove', 68, 244)
      send('touchend', 68, 244, true)
    })
  }
  await page.waitForFunction(
    () => document.querySelector('[data-testid="os-agent-rail"]')?.getAttribute('data-rail-open') === 'true',
    null,
    { timeout: 8_000 },
  )
  await page.waitForTimeout(280)
}

async function measurePage(page) {
  await settleChrome(page)
  await openRail(page)
  await page.waitForSelector('[data-testid="sidebar-footer-container"]', { timeout: 10_000 })
  await settleChrome(page)
  return page.evaluate(MEASURE)
}

function assertGeometry(caseName, measured) {
  if (!measured.realHeader) fail(caseName, 'real .os-chat-header is missing — this is not the app shell')
  if (!measured.realComposer) fail(caseName, 'real .os-composer__input is missing — this is not the app shell')
  if (!measured.styledComposer) {
    fail(
      caseName,
      `composer is not the styled product pill (radius=${measured.composerRadius}, nativeFile=${measured.nativeFileVisible})`,
    )
  }
  if (measured.documentScrollWidth > measured.innerWidth + 1) {
    fail(caseName, `horizontal overflow ${measured.documentScrollWidth} vs ${measured.innerWidth}`)
  }
  if (measured.footerBox && measured.footerBox.right > measured.innerWidth) {
    fail(caseName, `footer right ${measured.footerBox.right}px is past the viewport ${measured.innerWidth}px`)
  }
  if (measured.footerBox && measured.footerBox.bottom > measured.innerHeight) {
    fail(caseName, `footer bottom ${measured.footerBox.bottom}px is past the viewport ${measured.innerHeight}px`)
  }
  if (measured.bottomBox && measured.bottomBox.bottom > measured.innerHeight) {
    fail(caseName, `bottom stack bottom ${measured.bottomBox.bottom}px is past the viewport`)
  }
  if (!measured.settingsPresent) fail(caseName, 'Settings is not reachable')
  if (measured.morePresent && measured.settingsH != null && measured.settingsH < 44) {
    fail(caseName, `Settings tap target is ${measured.settingsH}px`)
  }
  if (!measured.settingsInViewport) {
    fail(
      caseName,
      `Settings label is not fully inside the viewport ${JSON.stringify(measured.settingsBox)} vs ${measured.innerWidth}x${measured.innerHeight}`,
    )
  }
  if (!measured.scrollerClearsBottom) {
    fail(
      caseName,
      `agent scroller does not clear the bottom stack (scroller ${JSON.stringify(measured.scrollerBox)}, bottom ${JSON.stringify(measured.bottomBox)})`,
    )
  }
  if (!measured.lastRowClearsHidden) {
    fail(
      caseName,
      `last visible row ${measured.lastVisibleId} bottom ${measured.lastVisibleBottom} does not clear Hidden Agents ${JSON.stringify(measured.hiddenBox)}`,
    )
  }
  if (measured.overlappingRows.length) {
    fail(caseName, `bottom group intersects agent rows: ${measured.overlappingRows.join(', ')}`)
  }
  if (measured.relationWrap && measured.relationWrap.whiteSpace !== 'nowrap') {
    fail(caseName, `group relation wraps (${JSON.stringify(measured.relationWrap)})`)
  }
}

async function capture(page, name) {
  try {
    mkdirSync(ARTIFACTS, { recursive: true })
    const path = join(ARTIFACTS, `${name}.png`)
    await page.screenshot({ path, fullPage: false })
    return path
  } catch {
    return null
  }
}

async function openApp(browser, origin, viewport, theme, layoutOverride) {
  const page = await browser.newPage({
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.width < 640,
  })
  await page.addInitScript(INIT, theme)
  if (layoutOverride) {
    await page.addInitScript((pref) => {
      localStorage.setItem('os.sidePaneBottomLayout', JSON.stringify(pref))
      localStorage.setItem(
        'os.railFooterModes',
        JSON.stringify({
          mobile: pref.mobile === 'collapsed' ? 'popout' : 'rail',
          tablet: pref.tablet === 'collapsed' ? 'popout' : 'rail',
          desktop: pref.desktop === 'collapsed' ? 'popout' : 'rail',
        }),
      )
    }, layoutOverride)
  }
  page.on('pageerror', (err) => {
    console.error(`pageerror ${viewport.name}: ${err.message}`)
  })
  await page.route((url) => {
    const path = new URL(url).pathname
    return (
      path.startsWith('/v1/') ||
      path.startsWith('/chat/') ||
      path === '/health' ||
      path.startsWith('/health/') ||
      path === '/team_rosters.json' ||
      path.startsWith('/api/')
    )
  }, fulfillApi)
  await page.goto(`${origin}/chat?blueprint=os-bot`, { waitUntil: 'domcontentloaded' })
  return page
}

async function main() {
  if (!process.env.SKIP_BUILD) {
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(OUT, { recursive: true })
    await build({
      configFile: resolve(FRONTEND, 'vite.config.ts'),
      root: FRONTEND,
      build: { outDir: OUT, emptyOutDir: true },
      logLevel: 'error',
    })
  }
  if (!existsSync(join(OUT, 'index.html'))) {
    throw new Error(`production index.html missing from ${OUT} — this is not the app shell`)
  }

  const server = await serve(OUT)
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({
    executablePath: resolveChromium(),
    args: CHROMIUM_ARGS,
  })

  const results = []
  try {
    for (const viewport of VIEWPORTS) {
      const page = await openApp(browser, origin, viewport, 'dark')
      const measured = await measurePage(page)
      const caseName = `${viewport.name}-default-dark`
      results.push({ case: caseName, viewport, ...measured })
      assertGeometry(caseName, measured)

      if (Boolean(measured.morePresent) !== viewport.expectHamburger) {
        fail(
          caseName,
          `hamburger present=${measured.morePresent}, expected ${viewport.expectHamburger}`,
        )
      }
      if (viewport.expectHamburger && measured.clusterMounted.length) {
        fail(caseName, `collapsed rows still mounted: ${measured.clusterMounted.join(', ')}`)
      }
      if (!viewport.expectHamburger && measured.clusterMounted.length < CLUSTER_ROWS.length) {
        fail(caseName, `expanded list missing rows: ${measured.clusterMounted.join(', ')}`)
      }

      if (viewport.name === '390') {
        await capture(page, '390-drawer-collapsed-dark')
        await page.evaluate(() => {
          const more = document.querySelector('[data-testid="os-rail-footer-more"]')
          if (more instanceof HTMLElement) more.click()
        })
        await page.waitForTimeout(320)
        const opened = await measurePage(page)
        if (opened.moreExpanded !== 'true') fail('390-expanded', 'hamburger did not open')
        assertGeometry('390-expanded', opened)
        await capture(page, '390-drawer-expanded-dark')
      }
      if (viewport.name === '768' || viewport.name === '1280') {
        await capture(page, `${viewport.name}-expanded-dark`)
      }
      await page.close()
    }

    for (const width of [768, 1280]) {
      const viewport = VIEWPORTS.find((row) => row.width === width)
      const page = await openApp(browser, origin, viewport, 'dark', {
        mobile: 'collapsed',
        tablet: 'collapsed',
        desktop: 'collapsed',
      })
      const measured = await measurePage(page)
      const caseName = `${width}-collapsed-override`
      if (!measured.morePresent) fail(caseName, 'hamburger missing after collapsed override')
      if (measured.clusterMounted.length) {
        fail(caseName, `collapsed rows still mounted: ${measured.clusterMounted.join(', ')}`)
      }
      assertGeometry(caseName, measured)
      await capture(page, `${width}-collapsed-dark`)
      await page.close()
    }

    const light = VIEWPORTS.find((row) => row.name === '390')
    const lightPage = await openApp(browser, origin, light, 'light')
    const lightMeasured = await measurePage(lightPage)
    assertGeometry('390-drawer-collapsed-light', lightMeasured)
    await capture(lightPage, '390-drawer-collapsed-light')
    await lightPage.close()
  } finally {
    await browser.close()
    server.close()
  }

  console.log('\nmeasure-side-pane-bottom-layout')
  for (const r of results) {
    console.log(
      `  ${r.case.padEnd(22)} hamburger=${r.morePresent} settings=${r.settingsPresent} ` +
        `styled=${r.styledComposer} settingsH=${r.settingsH} cluster=${r.clusterMounted.length} ` +
        `doc=${r.documentScrollWidth}/${r.innerWidth} settingsIn=${r.settingsInViewport}`,
    )
  }

  if (failures.length) {
    console.error('\nFAIL')
    for (const line of failures) console.error(`  - ${line}`)
    process.exitCode = 1
    return
  }

  console.log(
    `\nPASS — real built app; styled composer; no overlap; Settings label in viewport`,
  )
}

await main()

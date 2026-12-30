/**
 * Built-stylesheet geometry for the Add agent menu.
 *
 * jsdom reports 0×0 boxes, so dock overflow, row reveal and caret keys are
 * measured here in Chromium against the CSS this probe compiles from
 * `src/index.css` (the same source `npm run build` ships).
 *
 * Run from webui/frontend, after dependencies are installed:
 *   node scripts/measure-add-bot-menu.mjs
 *
 * A forced outward anchor, rail-owned clipped panel and scrollTop of 0 must go red. If any
 * control stays green, the script exits 1: a gate that cannot see the bug
 * measured nothing. The product cases must stay green in the same run.
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freemem, totalmem, loadavg } from 'node:os'
import { chromium } from 'playwright'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const FRONTEND = resolve(HERE, '..')
const TMP = join(FRONTEND, '.add-bot-menu-probe')
const OUT = join(TMP, 'build')

const PROBE_JSX = `import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import AddBotMenu from '../src/components/AddBotMenu'
import AgentSidebar from '../src/components/AgentSidebar'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { saveRailSide } from '../src/lib/railSide'

const params = new URLSearchParams(location.search)
const side = params.get('side') === 'right' ? 'right' : 'left'
const phone = params.get('phone') === '1'
const avatar = params.get('avatar') === '1'
const real = params.get('real') === '1'
const count = Number(params.get('count') || '8')
const width = phone ? '16rem' : (Number(params.get('width') || '280') + 'px')
const agents = Array.from({ length: count }, (_, i) => ({
  id: 'agent-' + i,
  label: i === 1 ? 'Codey' : 'Agent ' + i + ' with a long enough label',
}))

window.__menuActions = []
if (real) {
  localStorage.setItem('swarm_rail_side', side)
  localStorage.setItem('swarm_rail_width', String(params.get('width') || '280'))
  localStorage.setItem('swarm_pinned_agents', '[]')
  document.documentElement.setAttribute('data-viewport', phone ? 'mobile' : 'desktop')
  document.documentElement.setAttribute('data-narrow-viewport', String(phone))
  const rows = agents.map((agent) => ({ agent_id: agent.id, name: agent.label, kind: 'api' }))
  const blueprints = agents.map((agent) => ({ id: agent.id, name: agent.label, object: 'blueprint', installed: true, compiled: true, rail: true, tags: [], required_mcp_servers: [] }))
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/v1/preferences')) return json({ object: 'user_preferences', principal: 'session:probe', guest: true, empty: true, favourites: [], hidden_agents: [] })
    if (url.includes('/v1/agents/designs')) return json({ object: 'list', data: rows })
    if (url.includes('/v1/blueprints')) return json({ object: 'list', data: blueprints })
    if (url.includes('/sessions') && init?.method === 'POST') {
      const id = decodeURIComponent(url.split('/v1/agents/')[1].split('/')[0])
      window.__menuActions.push('agent:' + id)
      return json({ object: 'agent_session', id: 'fresh-' + id, conversation_id: 'fresh-' + id, agent_id: id, title: 'New session', empty: true })
    }
    if (url.includes('/sessions')) return json({ object: 'agent_session_list', sessions: [] })
    if (url.includes('/v1/cli-agents')) return json({ clis: [], native_consensus: {}, catalog: {}, rail: [] })
    if (url.includes('/v1/rooms')) return json({ rooms: [] })
    return json({ object: 'list', data: [] })
  }
}
function LocationProbe() {
  const location = useLocation()
  return <output data-testid="probe-location">{location.pathname + location.search}</output>
}
function Probe() {
  const [alive, setAlive] = useState(true)
  const [dock, setDock] = useState(side)
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  if (real) return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat?blueprint=agent-0']}>
        <div className="os-app-viewport flex min-h-0 flex-col bg-base-100 text-base-content">
          <div className={"flex min-h-0 flex-1" + (dock === "right" ? " flex-row-reverse" : "")}>
            {alive ? <AgentSidebar open narrow={phone} onClose={() => undefined} /> : null}
            <main className="min-w-0 flex-1" data-testid="page-spacer"><LocationProbe /></main>
          </div>
          <button data-testid="unmount-menu" onClick={() => setAlive(false)}>unmount</button>
          <button data-testid="change-dock" onClick={() => { const next = dock === 'left' ? 'right' : 'left'; setDock(next); saveRailSide(next) }}>dock</button>
        </div>
      </MemoryRouter>
    </QueryClientProvider>
  )
  return (
    <div>
      <button type="button" data-testid="unmount-menu" onClick={() => setAlive(false)}>
        unmount
      </button>
      <button type="button" data-testid="change-dock" onClick={() => setDock((value) => value === 'left' ? 'right' : 'left')}>dock</button>
      {alive ? (
        <aside
          className={'os-agent-sidebar os-agent-sidebar--' + dock + (avatar ? ' os-agent-sidebar--avatar-only' : '')}
          style={{
            width,
            position: 'fixed',
            top: 0,
            bottom: 0,
            left: dock === 'right' ? 'auto' : 0,
            right: dock === 'right' ? 0 : 'auto',
            transform: 'translateX(0)',
            zIndex: 40,
          }}
          data-rail-side={dock}
          data-testid="rail"
        >
          <div
            className="os-rail-search-row"
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '12px 12px 8px' }}
          >
            <button type="button" className="os-rail-search" style={{ flex: '1 1 auto', minWidth: 0 }}>Search</button>
            <AddBotMenu
              align={dock === 'right' ? 'end' : 'start'}
              agents={agents}
              triggerLabel="Add agent"
              onCreateBot={() => window.__menuActions.push('create')}
              onCreateGroupChat={() => window.__menuActions.push('group')}
              onStartChat={(id) => window.__menuActions.push('agent:' + id)}
            />
          </div>
        </aside>
      ) : (
        <p data-testid="menu-unmounted">gone</p>
      )}
      <div data-testid="page-spacer" style={{ height: '2400px' }} />
    </div>
  )
}

createRoot(document.getElementById('root')).render(<Probe />)
`

const PROBE_HTML = `<!doctype html>
<html data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <title>add agent menu probe</title>
  </head>
  <body style="margin:0">
    <div id="root"></div>
    <script type="module" src="./probe.jsx"></script>
  </body>
</html>
`

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

function serve(dir) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    let file = join(dir, normalize(decodeURIComponent(url.pathname)))
    if (!file.startsWith(dir)) {
      res.writeHead(403)
      res.end()
      return
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
    if (!existsSync(file)) {
      res.writeHead(404)
      res.end('missing')
      return
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(readFileSync(file))
  })
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen(server))
  })
}

function findHtml(dir) {
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    for (const name of readdirSafe(current)) {
      const full = join(current, name)
      if (statSync(full).isDirectory()) stack.push(full)
      else if (name === 'index.html') return full
    }
  }
  return null
}

function readdirSafe(dir) {
  return existsSync(dir) ? readdirSync(dir) : []
}

const CASES = [
  { name: 'desktop-left-normal', vw: 1440, vh: 1000, side: 'left', width: 280, count: 12 },
  { name: 'desktop-right-normal', vw: 1440, vh: 1000, side: 'right', width: 280, count: 12 },
  { name: 'desktop-left-avatar', vw: 1440, vh: 1000, side: 'left', width: 70, avatar: '1', count: 12 },
  { name: 'desktop-right-avatar', vw: 1440, vh: 1000, side: 'right', width: 70, avatar: '1', count: 12 },
  { name: 'tablet-left', vw: 768, vh: 1024, side: 'left', width: 280, count: 12 },
  { name: 'tablet-right', vw: 768, vh: 1024, side: 'right', width: 280, count: 12 },
  { name: 'phone-left-drawer', vw: 390, vh: 844, side: 'left', phone: '1', count: 12 },
  { name: 'phone-right-drawer', vw: 390, vh: 844, side: 'right', phone: '1', count: 12 },
  { name: 'short-left-avatar', vw: 1024, vh: 320, side: 'left', width: 70, avatar: '1', count: 12 },
]

function queryOf(spec) {
  const q = new URLSearchParams()
  q.set('side', spec.side)
  q.set('count', String(spec.count))
  if (spec.width) q.set('width', String(spec.width))
  if (spec.avatar) q.set('avatar', spec.avatar)
  if (spec.phone) q.set('phone', spec.phone)
  if (spec.real) q.set('real', spec.real)
  return q.toString()
}

async function readGeometry(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="os-add-bot-menu"]')
    const create = document.querySelector('[data-testid="os-add-bot-menu-create-bot"]')
    if (!panel || !create) return { missing: true }
    const box = panel.getBoundingClientRect()
    const action = create.getBoundingClientRect()
    const rail = document.querySelector('.os-agent-sidebar')
    const railBox = rail?.getBoundingClientRect()
    const hitEdges = (element) => {
      const rect = element.getBoundingClientRect()
      return [rect.left + 3, rect.left + rect.width / 2, rect.right - 3].every((x) => {
        const hit = document.elementFromPoint(x, rect.top + rect.height / 2)
        return hit && (hit === element || element.contains(hit))
      })
    }
    const firstAgent = panel.querySelector('.os-add-bot-menu__list button')
    const firstBox = firstAgent?.getBoundingClientRect()
    const scrollBox = panel.querySelector('.os-add-bot-menu__scroll').getBoundingClientRect()
    const vw = document.documentElement.clientWidth
    const vh = window.innerHeight
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(20, box.height / 2))
    const inside = (r) => r.left >= -0.5 && r.right <= vw + 0.5 && r.top >= -0.5 && r.bottom <= vh + 0.5
    return {
      missing: false,
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      width: box.width,
      vw,
      vh,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: vw,
      panelInside: inside(box),
      actionInside: inside(action),
      noHScroll: document.documentElement.scrollWidth <= vw + 1,
      hitPanel: Boolean(hit && hit.closest('[data-testid="os-add-bot-menu"]')),
      createEdgesHit: hitEdges(create),
      firstAgentEdgesHit: !firstAgent || hitEdges(firstAgent),
      firstAgentInScrollport: !firstBox || (firstBox.top >= scrollBox.top - 1 && firstBox.bottom <= scrollBox.bottom + 1),
      railScrollLeft: rail?.scrollLeft ?? 0,
      outsideRail: !rail?.contains(panel),
      railDocked: !railBox || (rail.dataset.railSide === 'right' ? Math.abs(railBox.right - vw) <= 1 : Math.abs(railBox.left) <= 1),
      align: panel.getAttribute('data-align'),
      scrollY: window.scrollY,
    }
  })
}

function geometryFailures(name, geo) {
  const problems = []
  if (!geo || geo.missing) {
    problems.push(name + ': panel missing')
    return problems
  }
  if (!geo.panelInside) problems.push(name + ': panel outside viewport left=' + geo.left + ' top=' + geo.top + ' right=' + geo.right + ' vw=' + geo.vw + ' bottom=' + geo.bottom)
  if (!geo.actionInside) problems.push(name + ': create action outside viewport')
  if (!geo.noHScroll) problems.push(name + ': document scrollWidth ' + geo.scrollWidth + ' > ' + geo.clientWidth)
  if (!geo.hitPanel) problems.push(name + ': elementFromPoint missed the panel')
  if (!geo.createEdgesHit) problems.push(name + ': create action edge hit missed')
  if (geo.firstAgentInScrollport && !geo.firstAgentEdgesHit) problems.push(name + ': visible first agent edge hit missed')
  if (geo.railScrollLeft !== 0) problems.push(name + ': rail scrolled horizontally to ' + geo.railScrollLeft)
  if (!geo.outsideRail) problems.push(name + ': panel is owned by the clipping rail')
  if (!geo.railDocked) problems.push(name + ': rail is not at its declared viewport edge')
  if (geo.scrollY !== 0) problems.push(name + ': page scrolled to ' + geo.scrollY)
  return problems
}

async function openMenu(page) {
  await page.click('[data-testid="add-bot-menu-trigger"]')
  await page.waitForSelector('[data-testid="os-add-bot-menu"]')
  await page.evaluate(() => new Promise((done) => {
    requestAnimationFrame(() => requestAnimationFrame(() => done(null)))
  }))
}

async function filterGrowthCase(page, spec) {
  const problems = []
  const search = page.locator('[data-testid="os-add-bot-menu-search"]')
  await page.keyboard.press('Alt+End')
  await search.fill('zzz-no-match')
  await page.waitForSelector('[data-testid="os-add-bot-menu-empty"]')
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  const narrowed = await readGeometry(page)
  problems.push(...await measuredGeometryFailures(page, spec.name + ' narrow filter', narrowed))
  await search.fill('')
  await page.waitForSelector('[data-testid="os-add-bot-menu-agent-agent-0"]')
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  const grown = await readGeometry(page)
  if (grown.bottom - grown.top <= narrowed.bottom - narrowed.top) problems.push(spec.name + ': filter clear did not exercise content growth')
  const active = await page.locator('[data-testid="os-add-bot-menu-create-bot"]').getAttribute('data-active')
  if (active !== 'true') problems.push(spec.name + ': clear filter did not restore the first action')
  problems.push(...await measuredGeometryFailures(page, spec.name + ' clear filter', grown))
  if (!problems.length) console.log('PASS ' + spec.name + ' filter shrink/clear growth: bounds, edge hits and rail scroll unchanged')
  return problems
}

async function clickActionEdge(page, testId, side) {
  const rect = await page.locator('[data-testid="' + testId + '"]').boundingBox()
  if (!rect) throw new Error(testId + ': no pointer target')
  // Click the edge that lies outside the rail, not a locator's auto-scrolled center.
  await page.mouse.click(side === 'left' ? rect.x + rect.width - 3 : rect.x + 3, rect.y + rect.height / 2)
}

async function revealPointerAgent(page, testId, name) {
  const problems = []
  const target = page.locator('[data-testid="' + testId + '"]')
  const rowCount = await page.locator('.os-add-bot-menu__scroll button').count()
  // Production may prepend configured/default seats. Reach the requested row
  // through the menu's own navigation rather than assuming its catalog index,
  // forcing a click, or scrolling the document with locator auto-reveal.
  await page.keyboard.press('Alt+Home')
  for (let step = 0; step < rowCount; step++) {
    if (await target.getAttribute('data-active') === 'true') break
    await page.keyboard.press('ArrowDown')
  }
  const state = await target.evaluate((row) => {
    const panel = row.closest('[data-testid="os-add-bot-menu"]')
    const scroller = row.closest('.os-add-bot-menu__scroll')
    const rail = document.querySelector('.os-agent-sidebar')
    const rect = row.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const panelBox = panel.getBoundingClientRect()
    const visibleTop = Math.max(box.top, panelBox.top, 0)
    const visibleBottom = Math.min(box.bottom, panelBox.bottom, innerHeight)
    const hitEdges = [rect.left + 3, rect.left + rect.width / 2, rect.right - 3].every((x) => {
      const hit = document.elementFromPoint(x, rect.top + rect.height / 2)
      return hit && (hit === row || row.contains(hit))
    })
    return {
      active: row.getAttribute('data-active') === 'true',
      inside: rect.top >= visibleTop - 1 && rect.bottom <= visibleBottom + 1 && rect.left >= 0 && rect.right <= document.documentElement.clientWidth,
      hitEdges,
      top: rect.top,
      bottom: rect.bottom,
      visibleTop,
      visibleBottom,
      scrollTop: scroller.scrollTop,
      railScrollLeft: rail?.scrollLeft ?? 0,
      pageScrollY: scrollY,
    }
  })
  if (!state.active || !state.inside || !state.hitEdges) problems.push(name + ': requested agent was not revealed and hittable ' + JSON.stringify(state))
  if (state.railScrollLeft !== 0 || state.pageScrollY !== 0) problems.push(name + ': agent reveal moved the rail or page ' + JSON.stringify(state))
  if (!problems.length) console.log('PASS ' + name + ' keyboard reveal before edge pointer: scrollTop=' + state.scrollTop)
  return problems
}

async function measuredGeometryFailures(page, name, geo) {
  const problems = geometryFailures(name, geo ?? await readGeometry(page))
  const first = page.locator('.os-add-bot-menu__list button').first()
  if (await first.count()) {
    const id = await first.getAttribute('data-testid')
    // A short scroller need not show its create actions and first agent at the
    // same time. Require the actual first row to be reachable and hittable,
    // then restore the create action for the next measurement or interaction.
    problems.push(...await revealPointerAgent(page, id, name + ' first agent'))
    await page.keyboard.press('Alt+Home')
  }
  return problems
}

async function pointerCase(page, spec) {
  const problems = []
  const name = spec.name + ' pointer'
  await clickActionEdge(page, 'os-add-bot-menu-create-bot', spec.side)
  await page.waitForSelector('[data-testid="os-add-bot-menu"]', { state: 'detached' })
  if (spec.real) {
    const wizard = page.locator('[data-testid="add-agent-wizard"]')
    await wizard.waitFor({ state: 'visible' })
    await wizard.getByRole('button', { name: 'Close', exact: true }).click()
    await wizard.waitFor({ state: 'hidden' })
  } else if (!(await page.evaluate(() => window.__menuActions.includes('create')))) {
    problems.push(name + ': create pointer did not reach the callback')
  }
  await openMenu(page)
  problems.push(...await revealPointerAgent(page, 'os-add-bot-menu-agent-agent-0', name))
  if (problems.length) return problems
  await clickActionEdge(page, 'os-add-bot-menu-agent-agent-0', spec.side)
  await page.waitForSelector('[data-testid="os-add-bot-menu"]', { state: 'detached' })
  await page.waitForFunction(() => window.__menuActions.includes('agent:agent-0'))
  if (spec.real) await page.waitForFunction(() => document.querySelector('[data-testid="probe-location"]')?.textContent.includes('session=fresh-agent-0'))
  await openMenu(page)
  const viewport = page.viewportSize()
  const outsidePoint = { x: spec.side === 'left' ? viewport.width - 2 : 2, y: viewport.height / 2 }
  // The fixture's unmount control is at its top-left corner. Outside dismissal
  // must hit neutral space, not run another action that also removes the menu.
  const wrongTarget = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(
    '[data-testid="unmount-menu"], [data-testid="change-dock"], [data-testid="os-add-bot-menu"], [data-testid="add-bot-menu-trigger"]',
  )?.getAttribute('data-testid'), outsidePoint)
  if (wrongTarget) throw new Error(name + ': outside-dismiss target is ' + wrongTarget)
  await page.mouse.click(outsidePoint.x, outsidePoint.y)
  if (await page.locator('[data-testid="os-add-bot-menu"]').count()) problems.push(name + ': outside pointer did not dismiss')
  if (await page.locator('[data-testid="add-bot-menu-trigger"]').count() !== 1) problems.push(name + ': outside pointer unmounted the trigger')
  if (problems.length) return problems
  await openMenu(page)
  await page.keyboard.press('Escape')
  if (await page.locator('[data-testid="os-add-bot-menu"]').count()) problems.push(name + ': Escape did not dismiss after repeated open')
  if (!(await page.locator('[data-testid="add-bot-menu-trigger"]').evaluate((el) => document.activeElement === el))) problems.push(name + ': Escape did not return focus')
  const scrollLeft = await page.locator('.os-agent-sidebar').evaluate((el) => el.scrollLeft)
  if (scrollLeft !== 0) problems.push(name + ': pointer/focus changed rail scrollLeft to ' + scrollLeft)
  if (!problems.length) console.log('PASS ' + name + ': create, cancel, new session, outside dismissal, reopen, Escape')
  return problems
}

async function resizeDockCase(page, spec) {
  const problems = []
  await openMenu(page)
  await page.setViewportSize({ width: spec.vw - 160, height: spec.vh - 120 })
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  problems.push(...await measuredGeometryFailures(page, spec.name + ' viewport resize'))
  await page.locator('.os-agent-sidebar').evaluate((el) => { el.style.width = '112px' })
  await page.waitForTimeout(260)
  problems.push(...await measuredGeometryFailures(page, spec.name + ' rail resize'))
  await page.locator('[data-testid="change-dock"]').evaluate((el) => el.click())
  await page.waitForFunction((side) => document.querySelector('[data-testid="os-add-bot-menu"]')?.getAttribute('data-align') === (side === 'left' ? 'end' : 'start'), spec.side)
  await page.waitForTimeout(260)
  const geometry = await readGeometry(page)
  problems.push(...await measuredGeometryFailures(page, spec.name + ' dock change', geometry))
  const anchor = await page.evaluate(() => {
    const trigger = document.querySelector('[data-testid="add-bot-menu-trigger"]').getBoundingClientRect()
    const panel = document.querySelector('[data-testid="os-add-bot-menu"]').getBoundingClientRect()
    return { trigger: { left: trigger.left, right: trigger.right }, panel: { left: panel.left, right: panel.right } }
  })
  const gap = spec.side === 'left' ? Math.abs(anchor.trigger.right - anchor.panel.right) : Math.abs(anchor.trigger.left - anchor.panel.left)
  if (gap > 1) problems.push(spec.name + ': panel did not follow dock edge ' + JSON.stringify(anchor))
  await page.locator('[data-testid="unmount-menu"]').evaluate((el) => el.click())
  if (await page.locator('[data-testid="os-add-bot-menu"]').count()) problems.push(spec.name + ': unmount retained the body portal')
  await page.setViewportSize({ width: spec.vw, height: spec.vh })
  await page.keyboard.press('Escape')
  if (!problems.length) console.log('PASS ' + spec.name + ' resize/dock/unmount')
  return problems
}

async function keyboardCase(page, name) {
  const problems = []
  await openMenu(page)
  const search = page.locator('[data-testid="os-add-bot-menu-search"]')
  await search.click()
  await search.fill('code')
  await search.evaluate((el) => el.setSelectionRange(2, 2))
  const scrollBefore = await page.evaluate(() => window.scrollY)
  await page.keyboard.press('Home')
  const afterHome = await search.evaluate((el) => ({ start: el.selectionStart, end: el.selectionEnd, value: el.value }))
  if (afterHome.start !== 0 || afterHome.value !== 'code') {
    problems.push(name + ': Home left caret at ' + afterHome.start + ' value=' + afterHome.value)
  }
  await page.keyboard.press('End')
  const afterEnd = await search.evaluate((el) => el.selectionStart)
  if (afterEnd !== 4) problems.push(name + ': End left caret at ' + afterEnd)
  await search.evaluate((el) => el.setSelectionRange(2, 2))
  await page.keyboard.down('Shift')
  await page.keyboard.press('Home')
  await page.keyboard.up('Shift')
  const selected = await search.evaluate((el) => ({ start: el.selectionStart, end: el.selectionEnd }))
  if (!(selected.start === 0 && selected.end === 2)) {
    problems.push(name + ': Shift+Home selection ' + selected.start + '..' + selected.end)
  }
  await search.fill('')
  await page.keyboard.press('Alt+End')
  const revealed = await page.evaluate(() => {
    const active = document.querySelector('[data-active="true"]')
    const scroller = document.querySelector('.os-add-bot-menu__scroll')
    if (!active || !scroller) return { missing: true }
    const row = active.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const cx = row.left + row.width / 2
    const cy = Math.min(box.bottom - 2, Math.max(box.top + 2, row.top + row.height / 2))
    const hit = document.elementFromPoint(cx, cy)
    return {
      missing: false,
      id: active.getAttribute('data-agent-id') || active.getAttribute('data-testid'),
      inside: row.top >= box.top - 1 && row.bottom <= box.bottom + 1,
      hit: Boolean(hit && (hit === active || active.contains(hit))),
      scrollTop: scroller.scrollTop,
      scrollY: window.scrollY,
      rowTop: row.top,
      rowBottom: row.bottom,
      boxTop: box.top,
      boxBottom: box.bottom,
    }
  })
  if (revealed.missing) problems.push(name + ': active row missing after Alt+End')
  else {
    if (!revealed.inside) problems.push(name + ': active row outside scroller ' + JSON.stringify(revealed))
    if (!revealed.hit) problems.push(name + ': hit test missed active row ' + revealed.id)
    if (!(revealed.scrollTop > 0)) problems.push(name + ': long list did not scroll, scrollTop=' + revealed.scrollTop)
    if (revealed.scrollY !== scrollBefore) problems.push(name + ': Alt+End changed scrollY to ' + revealed.scrollY)
    if (revealed.id !== 'agent-' + String(39)) problems.push(name + ': Alt+End active id ' + revealed.id)
  }
  const hidden = await page.evaluate(() => {
    const scroller = document.querySelector('.os-add-bot-menu__scroll')
    const active = document.querySelector('[data-active="true"]')
    if (!scroller || !active) return { outside: false }
    scroller.scrollTop = 0
    const row = active.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    return { outside: row.bottom > box.bottom + 1 || row.top < box.top - 1 }
  })
  if (!hidden.outside) problems.push(name + ': reveal falsifier stayed green (row still inside at scrollTop 0)')
  else console.log('FALSIFIER RED ' + name + ' reveal: last row leaves the scroller when scrollTop is forced to 0')

  await search.fill('zzz-no-match')
  const empty = await page.locator('[data-testid="os-add-bot-menu-empty"]').innerText()
  if (!empty.includes('No matching')) problems.push(name + ': filtered empty copy was ' + empty)
  await page.keyboard.press('ArrowDown')
  const filteredActive = await page.evaluate(() => document.querySelector('[data-active="true"]')?.getAttribute('data-testid'))
  if (filteredActive !== 'os-add-bot-menu-create-group') {
    problems.push(name + ': filtered ArrowDown active ' + filteredActive)
  }
  await page.keyboard.press('Enter')
  const closed = await page.locator('[data-testid="os-add-bot-menu"]').count()
  if (closed !== 0) problems.push(name + ': Enter on filtered list left the menu open')

  await openMenu(page)
  await page.keyboard.press('Escape')
  const focus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))
  const gone = await page.locator('[data-testid="os-add-bot-menu"]').count()
  if (gone !== 0) problems.push(name + ': Escape left the panel mounted')
  if (focus !== 'add-bot-menu-trigger') problems.push(name + ': Escape focus is ' + focus)

  await openMenu(page)
  await page.locator('[data-testid="unmount-menu"]').evaluate((el) => el.click())
  const unmounted = await page.locator('[data-testid="menu-unmounted"]').count()
  if (unmounted !== 1) problems.push(name + ': unmount did not remove the menu')
  await page.keyboard.press('Escape')
  return problems
}

function hostSnapshot() {
  const pressure = {}
  for (const kind of ['cpu', 'memory', 'io']) {
    try { pressure[kind] = readFileSync('/proc/pressure/' + kind, 'utf8').trim() } catch {}
  }
  let diskAvailableBytes = null
  try { const disk = statfsSync(FRONTEND); diskAvailableBytes = disk.bavail * disk.bsize } catch {}
  return { at: new Date().toISOString(), loadAverage: loadavg(), freeMemoryBytes: freemem(), totalMemoryBytes: totalmem(), diskAvailableBytes, pressure }
}

async function diagnosticDeadline(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' diagnostic deadline exceeded (5000ms)')), 5000) }),
    ])
  } finally { clearTimeout(timer) }
}

async function captureFailure(error, pages, problems, started) {
  // Outside the scratch build: a later run must not erase the failed evidence.
  const directory = join(FRONTEND, 'test-results', 'add-bot-menu', started.replace(/[:.]/g, '-') + '-' + process.pid)
  mkdirSync(directory, { recursive: true })
  const records = [...pages].map(([page, evidence]) => ({ page, record: { ...evidence, closed: page.isClosed(), url: page.url() } }))
  const report = { error: String(error?.stack || error), problems: [...problems], host: hostSnapshot(), pages: records.map(({ record }) => record) }
  const persist = () => writeFileSync(join(directory, 'failure.json'), JSON.stringify(report, null, 2))
  // Persist host-side evidence before asking a potentially unresponsive renderer.
  persist()
  console.error('ADD-BOT-MENU DIAGNOSTICS ' + directory)
  for (const { page, record } of records) {
    if (page.isClosed()) continue
    try {
      record.dom = await diagnosticDeadline(page.evaluate(() => ({
        readyState: document.readyState,
        title: document.title,
        bodyText: document.body?.innerText.slice(0, 8000),
        bodyHtml: document.body?.innerHTML.slice(0, 24000),
        activeElement: document.activeElement?.outerHTML.slice(0, 1000),
        scripts: [...document.scripts].map((script) => ({ src: script.src, type: script.type })),
        triggers: [...document.querySelectorAll('[data-testid="add-bot-menu-trigger"]')].map((element) => {
          const style = getComputedStyle(element)
          return { html: element.outerHTML, rect: element.getBoundingClientRect().toJSON(), display: style.display, visibility: style.visibility, opacity: style.opacity }
        }),
      })), 'DOM capture')
    } catch (failure) { record.domError = String(failure) }
    persist()
    try {
      record.screenshot = record.name.replace(/[^a-zA-Z0-9_-]/g, '_') + '.png'
      await page.screenshot({ path: join(directory, record.screenshot), timeout: 5000 })
    } catch (failure) { record.screenshotError = String(failure) }
    persist()
  }
  console.error(JSON.stringify(report))
}

async function main() {
  rmSync(TMP, { recursive: true, force: true })
  mkdirSync(TMP, { recursive: true })
  writeFileSync(join(TMP, 'probe.jsx'), PROBE_JSX)
  writeFileSync(join(TMP, 'index.html'), PROBE_HTML)

  await build({
    root: FRONTEND,
    configFile: resolve(FRONTEND, 'vite.config.ts'),
    base: './',
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: OUT,
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: { input: join(TMP, 'index.html') },
    },
  })

  const html = findHtml(OUT)
  if (!html) {
    console.log('NO MEASUREMENT')
    throw new Error('probe build produced no index.html')
  }
  const server = await serve(OUT)
  const port = server.address().port
  const rel = html.slice(OUT.length)
  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  const started = new Date().toISOString()
  console.log('ADD-BOT-MENU HOST ' + JSON.stringify(hostSnapshot()))
  const pages = new Map()
  const newPage = async (options, name) => {
    const page = await browser.newPage(options)
    const evidence = { name, pageErrors: [], networkErrors: [], consoleErrors: [], navigations: [], crashed: false }
    pages.set(page, evidence)
    const append = (list, value) => { if (list.length < 100) list.push(value) }
    page.on('pageerror', (error) => append(evidence.pageErrors, String(error.stack || error)))
    page.on('requestfailed', (request) => append(evidence.networkErrors, { url: request.url(), failure: request.failure() }))
    page.on('response', (response) => { if (response.status() >= 400) append(evidence.networkErrors, { url: response.url(), status: response.status() }) })
    page.on('console', (message) => { if (message.type() === 'error') append(evidence.consoleErrors, message.text().slice(0, 2000)) })
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) append(evidence.navigations, frame.url()) })
    page.on('crash', () => { evidence.crashed = true })
    return page
  }
  const problems = []
  const record = (found) => {
    problems.push(...found)
    for (const problem of found) console.log('FAIL ' + problem)
  }
  try {
    for (const spec of CASES) {
      const page = await newPage({ viewport: { width: spec.vw, height: spec.vh } }, spec.name)
      await page.goto('http://127.0.0.1:' + port + rel + '?' + queryOf(spec))
      await page.waitForSelector('[data-testid="add-bot-menu-trigger"]')
      await openMenu(page)
      const geo = await readGeometry(page)
      const found = await measuredGeometryFailures(page, spec.name, geo)
      if (found.length) record(found)
      else console.log('PASS ' + spec.name + ' right=' + geo.right.toFixed(1) + ' vw=' + geo.vw + ' align=' + geo.align)
      record(await filterGrowthCase(page, spec))
      record(await pointerCase(page, spec))
      if (spec.name === 'desktop-left-avatar') record(await resizeDockCase(page, spec))
      await page.close()
    }

    // Mount the production AgentSidebar as well, stubbing data only. This keeps
    // a simplified probe from excusing a defect in the caller's clipping shell.
    for (const base of CASES.filter((spec) => spec.avatar || spec.phone)) {
      const spec = { ...base, name: 'real-' + base.name, real: '1' }
      const page = await newPage({ viewport: { width: spec.vw, height: spec.vh } }, spec.name)
      await page.goto('http://127.0.0.1:' + port + rel + '?' + queryOf(spec))
      await page.waitForSelector('[data-testid="add-bot-menu-trigger"]')
      await openMenu(page)
      await page.waitForSelector('[data-testid="os-add-bot-menu-agent-agent-0"]')
      const found = await measuredGeometryFailures(page, spec.name)
      record(found)
      if (!found.length) console.log('PASS ' + spec.name + ' production rail geometry')
      record(await filterGrowthCase(page, spec))
      record(await pointerCase(page, spec))
      if (spec.side === 'left' && spec.avatar) record(await resizeDockCase(page, spec))
      await page.close()
    }

    for (const side of ['left', 'right']) {
      const page = await newPage({ viewport: { width: 1440, height: 1000 } }, 'keys-' + side)
      const spec = { side, count: 40, width: 280 }
      await page.goto('http://127.0.0.1:' + port + rel + '?' + queryOf(spec))
      await page.waitForSelector('[data-testid="add-bot-menu-trigger"]')
      const found = await keyboardCase(page, 'keys-' + side)
      if (found.length) record(found)
      else console.log('PASS keys-' + side)
      await page.close()
    }

    const page = await newPage({ viewport: { width: 1440, height: 1000 } }, 'anchor-falsifier')
    await page.goto('http://127.0.0.1:' + port + rel + '?' + queryOf({ side: 'right', count: 12, width: 280 }))
    await page.addStyleTag({
      content: '.os-add-bot-menu__panel{left:calc(100vw - 8px) !important;right:auto !important;width:17rem !important;}',
    })
    await page.waitForSelector('[data-testid="add-bot-menu-trigger"]')
    await openMenu(page)
    const broken = await readGeometry(page)
    const broke = geometryFailures('anchor-falsifier', broken)
    if (broke.length === 0) problems.push('anchor falsifier stayed green right=' + broken.right)
    else console.log('FALSIFIER RED anchor: ' + broke.join('; '))
    await page.close()

    const clippedPage = await newPage({ viewport: { width: 1440, height: 1000 } }, 'clipping-falsifier')
    await clippedPage.goto('http://127.0.0.1:' + port + rel + '?' + queryOf({ side: 'left', width: 70, avatar: '1', count: 12 }))
    await openMenu(clippedPage)
    await clippedPage.evaluate(() => {
      const panel = document.querySelector('[data-testid="os-add-bot-menu"]')
      document.querySelector('.os-add-bot-menu').append(panel)
      Object.assign(panel.style, { position: 'absolute', left: '0px', top: '100%' })
    })
    const clipped = await readGeometry(clippedPage)
    if (clipped.hitPanel || clipped.createEdgesHit || clipped.firstAgentEdgesHit) {
      problems.push('clipping falsifier stayed green: ' + JSON.stringify(clipped))
    } else console.log('FALSIFIER RED clipping: panel and action-edge hit tests reject the rail-owned panel')
    await clippedPage.close()

    const emptyPage = await newPage({ viewport: { width: 1440, height: 1000 } }, 'empty-catalog')
    await emptyPage.goto('http://127.0.0.1:' + port + rel + '?' + queryOf({ side: 'left', count: 0, width: 280 }))
    await emptyPage.waitForSelector('[data-testid="add-bot-menu-trigger"]')
    await openMenu(emptyPage)
    const emptyText = await emptyPage.locator('[data-testid="os-add-bot-menu-empty"]').innerText()
    if (!emptyText.includes('No agents yet')) problems.push('empty catalog copy was ' + emptyText)
    else console.log('PASS empty-catalog')
    const emptyGeo = await readGeometry(emptyPage)
    record(await measuredGeometryFailures(emptyPage, 'empty-catalog', emptyGeo))
    await emptyPage.close()
  } catch (error) {
    try { await captureFailure(error, pages, problems, started) } catch (failure) { console.error('Failure diagnostic capture failed:', failure) }
    throw error
  } finally {
    await browser.close()
    server.close()
  }

  if (problems.length) {
    console.log('ADD-BOT-MENU MEASURE FAIL')
    for (const problem of problems) console.log('  ' + problem)
    process.exit(1)
  }
  console.log('ADD-BOT-MENU MEASURE PASS')
}

main().catch((error) => {
  console.log('NO MEASUREMENT')
  console.error(error)
  process.exit(1)
})

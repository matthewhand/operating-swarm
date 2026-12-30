#!/usr/bin/env node
/** Measure the real built settings sheet, with local read-only API fixtures.
 * No copied modal markup: sizing, navigation and focus come from production React.
 * Run npm run build first. Headless geometry does not model a phone's browser bars.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { preview } from 'vite'
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const frontend = join(dirname(fileURLToPath(import.meta.url)), '..')
// Import the registry, rather than a second list of labels. Fixed properties below
// still require every destination to open and be physically reachable.
const kernelSource = readFileSync(join(frontend, 'src/components/settings/kernel.ts'), 'utf8')
const kernelJs = ts.transpileModule(kernelSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText
const { SETTINGS_NAV, SETTINGS_NAV_CATEGORIES } = await import(
  `data:text/javascript;base64,${Buffer.from(kernelJs).toString('base64')}`
)
assert.equal(SETTINGS_NAV.length, 27, 'all 27 destinations must remain available')
assert(SETTINGS_NAV.some(({ id }) => id === 'usage-quotas'), 'usage controls must be reachable')
assert.equal(SETTINGS_NAV.find(({ id }) => id === 'desktop-pool')?.audience, 'operator')
const { MOBILE_MAX_PX } = await import('../src/lib/responsivePrefs.ts')
const viewports = [
  { width: 320, height: 568 }, { width: 390, height: 844 },
  { width: 820, height: 1180 }, { width: 1440, height: 900 },
  { width: 844, height: 390 },
  { width: 390, height: 844, scale: 1.5 },
]
const empty = { object: 'list', data: [], results: [], profiles: [], warnings: [] }

/**
 * #1829 — the model-provider pane's own fixture.
 *
 * Two vendors and a CLI-namespace row, with a base URL and a credential, because
 * the things worth measuring here are the ones an empty list cannot show: a vendor
 * group header with a count, a row whose endpoint and derived request URL are on
 * the row, and rows that must not overflow a 320px viewport at 150% text.
 *
 * `owned_by` is the row's declared provider, which is what the grouping keys off.
 * The CLI row's model id names Anthropic while its namespace is `cli`: a grouping
 * that inferred the vendor from the model string would file it under the
 * Anthropic group, and a count assertion here would catch exactly that.
 */
function llmProfileRow(over) {
  return {
    object: 'llm_profile',
    source: 'config',
    namespace: 'api',
    model_type: 'chat',
    removable: true,
    connection_id: over.id,
    ...over,
  }
}
const llmProfilesPayload = {
  ...empty,
  object: 'llm_profiles',
  default_llm_profile: 'measure-openai',
  default_is_auto: false,
  override_per_task: true,
  task_llm_profiles: {
    orchestration: 'measure-openai',
    auxiliary: 'measure-mistral',
    delegation: 'measure-mistral',
  },
  task_classes: ['orchestration', 'auxiliary', 'delegation'],
  routes: {},
  auto_picks: { default: 'measure-openai' },
  model_types: ['chat', 'categorizer'],
  profiles: [
    llmProfileRow({
      id: 'measure-openai',
      owned_by: 'openai',
      model: 'gpt-4o',
      base_url: 'https://api.openai.com/v1',
      api_key_env: 'MEASURE_OPENAI_API_KEY',
      api_key_set: true,
    }),
    llmProfileRow({
      id: 'measure-openai-mini',
      owned_by: 'openai',
      model: 'gpt-4o-mini',
      base_url: 'https://api.openai.com/v1',
      api_key_env: 'MEASURE_OPENAI_API_KEY',
      api_key_set: true,
    }),
    llmProfileRow({
      id: 'measure-mistral',
      owned_by: 'mistral',
      model: 'mistral-large-latest',
      base_url: 'https://api.mistral.ai/v1',
    }),
    {
      object: 'llm_profile',
      id: 'measure-claude-sonnet',
      source: 'cli',
      namespace: 'cli',
      owned_by: 'anthropic',
      model_type: 'chat',
    },
  ],
  disabled_profiles: [],
}
/**
 * A two-vendor vendor catalogue, as `GET /v1/providers/catalog/` serves it.
 *
 * Without one, the pane's honest fallback is exercised instead: a group heading
 * reads the operator's own slug and the brand mark is the generic glyph. That is
 * the right behaviour and it is asserted by the frontend suite, but it cannot
 * measure the *registry* path this gate exists to check — that a vendor's real
 * label and brand mark reach the heading. So the catalogue is served here.
 *
 * Two vendors only. This is a fixture, deliberately not a registry: the real one
 * is `swarm.core.provider_vendors.VENDORS`, and a hand-kept third list is the
 * divergence the backend-served catalogue exists to remove.
 */
const vendorCatalogPayload = {
  object: 'provider_vendor_catalog',
  icon_fallback: 'api',
  groups: ['cloud'],
  model_types: ['chat', 'categorizer'],
  vendors: [
    {
      key: 'openai',
      label: 'OpenAI',
      icon_key: 'openai',
      group: 'cloud',
      needs_key: true,
      model_types: ['chat'],
      default_base_url: 'https://api.openai.com/v1',
      api_key_env_hint: 'MEASURE_OPENAI_API_KEY',
      model_prefixes: ['gpt-'],
      aliases: ['gpt'],
      palette_order: 0,
      enabled: true,
    },
    {
      key: 'mistral',
      label: 'Mistral',
      icon_key: 'mistral',
      group: 'cloud',
      needs_key: true,
      model_types: ['chat'],
      default_base_url: 'https://api.mistral.ai/v1',
      api_key_env_hint: 'MEASURE_MISTRAL_API_KEY',
      model_prefixes: ['mistral-'],
      aliases: [],
      palette_order: 5,
      enabled: true,
    },
  ],
}

function fixture(path) {
  if (path.includes('settings/desktop-pool')) {
    const url = 'http://127.0.0.1:8865/mcp'
    return {
      hub_url: url, saved_hub_url: null, default_hub_url: url, url_source: 'none',
      has_token: false, token_preview: '', token_source: 'none', saved_token: false,
    }
  }
  if (path.includes('providers/catalog')) return vendorCatalogPayload
  if (path.includes('llm-profiles')) return llmProfilesPayload
  if (path.includes('user-prefs') || path.includes('preferences')) {
    return {
      object: 'user_preferences',
      principal: 'session:probe',
      values: { settings_surface: 'operator' },
    }
  }
  if (path.includes('remotes')) return { ...empty, configured: [], kinds: [] }
  if (path.includes('cli-agents')) return { ...empty, installed: [], configured: [], discovered: [], catalog: {} }
  if (path.includes('thread')) return { messages: [], summaries: [], conversation_id: 'settings-measurement' }
  if (path.includes('health')) return { ...empty, status: 'ok', seats: [] }
  if (path.includes('config')) return { ...empty, config: {}, sections: {}, provenance: {} }
  return empty
}

let server, browser
let cases = 0
const failures = []
const captureRoot = process.env.OS_MEASURE_OUTPUT || process.env.OS_PROBE_EVIDENCE_DIR
const captureDir = captureRoot ? join(captureRoot, 'settings') : null
if (captureDir) mkdirSync(captureDir, { recursive: true })
async function geometry(page, indexOpen = false) {
  const measured = await page.evaluate(({ indexOpen }) => {
    const sheet = document.querySelector('.os-settings-sheet')
    const pane = document.querySelector('.os-settings-pane')
    const scroll = document.querySelector('.os-settings-nav__body')
    const search = document.querySelector('input[aria-label="Search settings"]')
      ?? Array.from(document.querySelectorAll('input')).find((node) => node.type === 'search')
    const rect = (node) => {
      if (!node) throw new Error('missing settings geometry node')
      const r = node.getBoundingClientRect()
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
    }
    const visible = (node) => {
      const r = rect(node)
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return r.width > 0 && r.height > 0 && !!hit && (hit === node || node.contains(hit))
    }
    const primary = indexOpen ? scroll : pane
    const close = Array.from(sheet.querySelectorAll('button')).find((node) => node.textContent.trim() === 'Close')
    return {
      sheet: rect(sheet), primary: rect(primary), search: rect(search), searchReachable: visible(search),
      closeReachable: visible(close),
      primaryWidth: primary.scrollWidth, primaryClientWidth: primary.clientWidth,
      documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
      viewportHeight: innerHeight, flexDirection: getComputedStyle(document.querySelector('.os-settings-shell')).flexDirection,
      navMaxHeight: getComputedStyle(scroll).maxHeight,
    }
  }, { indexOpen })
  assert(measured.sheet.width > 0 && measured.sheet.height > 0, 'sheet was not measured')
  assert(measured.sheet.x >= -1 && measured.sheet.y >= -1, 'sheet escapes top/left viewport')
  assert(measured.sheet.right <= measured.viewportWidth + 1, 'sheet escapes right viewport')
  assert(measured.sheet.bottom <= measured.viewportHeight + 1, 'sheet escapes bottom viewport')
  assert(measured.documentWidth <= measured.viewportWidth + 1, 'document horizontally overflows')
  assert(measured.primaryWidth <= measured.primaryClientWidth + 1, 'settings region horizontally overflows')
  assert.equal(measured.searchReachable, indexOpen, 'search must be reachable only in the index')
  assert.equal(await page.locator('.os-settings-pane').isVisible(), !indexOpen, 'grid and detail must be exclusive')
  assert(measured.closeReachable, 'Close is clipped or covered')
  assert(measured.primary.height >= measured.viewportHeight * 0.25, 'navigation chrome leaves less than a quarter viewport for content')
  assert.equal(measured.flexDirection, measured.viewportWidth <= MOBILE_MAX_PX ? 'column' : 'row')
  if (measured.viewportWidth >= MOBILE_MAX_PX + 1) assert.equal(measured.navMaxHeight, 'none', 'desktop index retains a picker height cap')
  return measured
}

/**
 * #1829 — the model-provider pane, measured in the built stylesheet.
 *
 * Four properties an empty list cannot show, asserted at every viewport, both
 * themes and at 150% text:
 *
 * 1. one vendor group header per vendor, each with the count its rows actually
 *    have — and the CLI-namespace row filed under CLI runtimes rather than under
 *    the vendor its model id names, which is the namespace firewall drawn as a
 *    heading;
 * 2. no group overflows its container horizontally. A row of badges and an
 *    endpoint inside a 320px pane at 150% text is exactly where `flex-wrap` gets
 *    forgotten;
 * 3. the search box reports how many rows survived the query, and a query that
 *    matches nothing says so *without* offering to add a connection;
 * 4. the per-row controls are real, hit-testable buttons with usable targets at
 *    this size, not 24px affordances an operator cannot press with a thumb.
 */

/**
 * A node is really on screen and hit-testable, not merely present in the DOM.
 *
 * `what` is required: a failure that says "a node is clipped" without saying
 * which one is a report about nothing, and the whole point of driving a real
 * renderer is that the failure names the element at the size it happened.
 */
async function assertVisible(locator, what) {
  const node = locator.first()
  await node.waitFor({ state: 'visible' })

  // Bounded retry: the pane is still settling when the first scroll is computed
  // (the vendor catalogue lands, a group heading goes from a slug to a registry
  // label, the scroll height changes), so the scroll lands against a layout that
  // no longer exists. Identical geometry passing in the light/dark twin of one
  // viewport is the signature of that race. Five attempts is enough for one
  // render; a control that genuinely cannot be brought on screen still fails, with
  // the last measurement reported.
  let report = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await node.evaluate((element) => {
      // Every scrollable ancestor, **outermost first**. Breaking after the first
      // one that moved is wrong here: a nested list is its own scroll container,
      // so scrolling it alone puts nothing on screen.
      const scrollers = []
      for (let n = element.parentElement; n && n !== document.body; n = n.parentElement) {
        const style = getComputedStyle(n)
        if (/(auto|scroll|overlay)/.test(style.overflowY) && n.scrollHeight > n.clientHeight) {
          scrollers.push(n)
        }
      }
      scrollers.reverse()
      const restore = scrollers.map((scroller) => [scroller, scroller.style.scrollBehavior])
      // `scroll-behavior: smooth` animates a programmatic scroll, so a scrollTop
      // assignment measured two frames later is caught mid-flight.
      for (const [scroller] of restore) scroller.style.scrollBehavior = 'auto'
      for (const scroller of scrollers) {
        const delta =
          element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        scroller.scrollTop +=
          delta - scroller.clientHeight / 2 + element.getBoundingClientRect().height / 2
      }
      for (const [scroller, behaviour] of restore) scroller.style.scrollBehavior = behaviour
    })
    await node.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    report = await node.evaluate((element) => {
      const r = element.getBoundingClientRect()
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      // The chain that matters: every ancestor with a box, its scroll geometry
      // and whether it actually scrolls. Without this the failure is unattributable.
      const chain = []
      for (let n = element; n && n !== document.body; n = n.parentElement) {
        const box = n.getBoundingClientRect()
        if (box.height === 0) continue
        const style = getComputedStyle(n)
        chain.push({
          node: `${n.tagName.toLowerCase()}.${(n.className || '').toString().split(' ').filter(Boolean).slice(0, 3).join('.')}`,
          top: Math.round(box.top),
          bottom: Math.round(box.bottom),
          h: Math.round(box.height),
          overflowY: style.overflowY,
          scrollable: n.scrollHeight > n.clientHeight,
          scrollTop: Math.round(n.scrollTop),
        })
      }
      return {
        hit: r.width > 0 && r.height > 0 && !!top && (top === element || element.contains(top)),
        rect: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
        },
        covering:
          top && !(top === element || element.contains(top)) ? top.tagName.toLowerCase() : null,
        viewport: { w: innerWidth, h: innerHeight },
        chain: chain.slice(0, 8),
      }
    })
    if (report.hit) return
    await node.page().waitForTimeout(150)
  }
  assert(
    report.hit,
    `${what} is clipped or covered at ${JSON.stringify(report.rect)} in ${JSON.stringify(report.viewport)}` +
      (report.covering ? ` by <${report.covering}>` : '') +
      `\n  ancestors: ${report.chain.map((c) => `${c.node} top=${c.top} bottom=${c.bottom} h=${c.h} overflowY=${c.overflowY} scrollable=${c.scrollable} scrollTop=${c.scrollTop}`).join('\n             ')}`,
  )
}

async function measureProviderPane(page, mobile) {
  const navRows = page.locator('.os-settings-nav__tab')

  await navRows.first().waitFor({ state: 'visible' })
  await page.locator('.os-settings-nav__tab[aria-label="Model providers"]').first().click()
  await page.locator('[data-testid="chat-profile-row"]').first().waitFor({ state: 'visible' })

  const groups = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-group-kind]')).map((node) => ({
      testid: node.getAttribute('data-testid'),
      kind: node.getAttribute('data-group-kind'),
      label: node.querySelector('[data-testid="llm-provider-group-label"]')?.textContent?.trim(),
      count: node.querySelector('[data-testid="llm-provider-group-count"]')?.textContent?.trim(),
      rows: node.querySelectorAll('[data-testid="chat-profile-row"]').length,
      overflow: node.scrollWidth - node.clientWidth,
      mark: node.querySelector('[data-provider-icon]')?.getAttribute('data-provider-icon') ?? null,
    })),
  )
  assert.equal(groups.length, 3, `expected two vendor groups plus the CLI-namespace group, saw ${groups.length}`)
  const openai = groups.find((group) => group.testid === 'llm-provider-group-openai')
  assert(openai, 'the openai vendor group is missing')
  assert.equal(openai.rows, 2, 'the openai group must hold both of its rows')
  assert.equal(openai.count, '2 entries', 'the provider group counts configured entries separately from verified connections')
  assert.equal(openai.label, 'OpenAI', 'the group heading must be the registry label, not the slug')
  assert.equal(openai.mark, 'openai', 'the brand mark must be the registry glyph key')
  const cli = groups.find((group) => group.kind === 'cli')
  assert(cli, 'the CLI-namespace group is missing')
  assert.equal(cli.label, 'CLI runtimes')
  // The namespace firewall as a heading: a `cli` row must not be filed under the
  // Anthropic vendor group even though its model id says `claude-sonnet`.
  assert(
    !groups.some((group) => group.testid === 'llm-provider-group-anthropic'),
    'a CLI-namespace row was filed under a vendor group',
  )
  for (const group of groups) {
    assert(group.overflow <= 1, `${group.testid} overflows by ${group.overflow}px`)
  }

  // The endpoint and the derived request URL are on the row, which is the whole
  // point of "honest status where it is set".
  const firstRow = page.locator('[data-testid="chat-profile-row"]').first()
  await assertVisible(firstRow.locator('[data-testid="chat-profile-base-url"]'), 'the row base URL')
  await assertVisible(firstRow.locator('[data-testid="chat-profile-request-url"]'), 'the derived request URL')
  const requestUrl =
    (await firstRow.locator('[data-testid="chat-profile-request-url"]').textContent()) ?? ''
  assert(
    requestUrl.includes('https://api.openai.com/v1/chat/completions'),
    `derived request URL is wrong: ${requestUrl}`,
  )

  for (const testid of [
    'llm-profile-search',
    'llm-profile-edit-measure-openai',
    'llm-profile-test-measure-openai',
  ]) {
    const control = page.getByTestId(testid)
    await assertVisible(control, testid)
    const box = await control.boundingBox()
    assert(
      box && box.width >= 24 && box.height >= 24,
      `${testid} lacks a usable hit target at ${JSON.stringify(box)}`,
    )
  }

  // The count badge follows the query, and "no match" is its own state.
  const count = page.getByTestId('llm-profile-search-count')
  assert.equal((await count.textContent())?.trim(), '3 API connections · 1 configured CLI runtime')
  await page.getByTestId('llm-profile-search').fill('mistral')
  await page.waitForFunction(() =>
    /^1/.test(document.querySelector('[data-testid="llm-profile-search-count"]')?.textContent ?? ''),
  )
  await page.getByTestId('llm-profile-search').fill('zzz-no-such-provider')
  const noMatch = page.getByTestId('llm-profiles-no-match')
  await assertVisible(noMatch, 'the no-match state')
  const noMatchLabels = await noMatch.locator('button').allTextContents()
  assert(
    noMatchLabels.every((label) => !/add llm profile/i.test(label)),
    `the no-match state must not offer to add a connection, saw ${noMatchLabels.join(', ')}`,
  )
  await page.getByTestId('llm-profiles-no-match-clear').click()
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="chat-profile-row"]').length === 4,
  )

  // The defaults block is a disclosure and starts closed: its summary is visible
  // while its controls are not, and opening it is a native toggle.
  const defaults = page.getByTestId('llm-profile-defaults-disclosure')
  await assertVisible(defaults.locator('summary'), 'the Model defaults summary')
  assert.equal(await defaults.getAttribute('open'), null, 'the defaults disclosure must start closed')
  await defaults.locator('summary').click()
  assert.notEqual(await defaults.getAttribute('open'), null, 'the defaults disclosure did not open')
  const form = await measureSharedGatewayForm(page)
  return { groups: groups.length, rows: 4, form }
}

/**
 * #1817 — the shared-endpoint correction, measured in a real renderer.
 *
 * The unit tests prove the gate; this proves the *screen*, which is where the
 * previous refusal actually did its damage: a red line on the base URL field and
 * a Save the operator could not press, on a configuration the server accepts.
 * Three properties, each asserted against real geometry at the viewport under
 * test:
 *
 *  1. a second connection on an endpoint another connection already uses shows a
 *     **warning** that names the sibling and is not marked blocking;
 *  2. Save stays enabled, and an illegal prefix is refused *before* any request
 *     leaves the browser — asserted by counting the writes, not by the absence
 *     of an error;
 *  3. the server's 409 lands **in the form**, with its own sentence, with the
 *     disclosure that holds the prefix already open and the draft intact.
 */
async function measureSharedGatewayForm(page) {
  // Registered after the catch-all, and Playwright matches the most recent
  // handler first, so this is the only write the form can make.
  const writes = []
  await page.route('**/v1/llm-profiles/', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    writes.push(route.request().postData() ?? '')
    return route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error:
          "Connection 'measure-second' would claim a model id another connection already publishes: " +
          "'gpt-4o-mini' is already claimed by profile 'measure-openai-mini'. Give one of them a distinct model id prefix.",
        code: 'model_id_collision',
      }),
    })
  })

  await page.getByRole('button', { name: 'Add LLM profile' }).first().click()
  const overlay = page.getByTestId('llm-profile-add-overlay')
  await assertVisible(overlay, 'the add/edit form')
  await page.getByLabel('Name', { exact: true }).fill('measure-second')
  await page.getByLabel('Model', { exact: true }).fill('gpt-4o-mini')
  // Under #1825, Base URL is inside Technical details
  await page.getByTestId('llm-profile-technical-details-toggle').click()
  // The same gateway two stored connections already publish.
  await page.getByTestId('llm-profile-base').fill('https://api.openai.com/v1')

  const notice = page.getByTestId('llm-profile-base-shared')
  await assertVisible(notice, 'the shared-endpoint advisory')
  assert.equal(await notice.getAttribute('data-blocking'), 'false', 'the shared-endpoint notice must not block')
  assert.equal(await notice.getAttribute('role'), 'status', 'an advisory must not demand an action')
  assert.match((await notice.textContent()) ?? '', /measure-openai/, 'the advisory must name the sibling connection')
  assert(
    (await notice.evaluate((node) => getComputedStyle(node).color)) !== '',
    'the advisory carries no computed colour',
  )
  // Every vendor this catalogue publishes has an endpoint, so an empty field
  // inherits one and the missing-endpoint warning must stay silent. A form that
  // warned here would warn on every ordinary record.
  assert.equal(
    await page.getByTestId('llm-profile-base-missing').count(),
    0,
    'the missing-endpoint warning fired for a vendor that publishes an endpoint',
  )

  const save = page.getByRole('button', { name: 'Save profile' })
  assert.equal(await save.isEnabled(), true, 'a shared endpoint disabled Save — the refusal this removed')

  // An illegal prefix is refused locally: the write count stays at zero.
  await page.getByTestId('llm-profile-prefix').fill('${MEASURE_PREFIX}')
  const prefixError = page.getByTestId('llm-profile-prefix-error')
  await assertVisible(prefixError, 'the model id prefix refusal')
  await save.click()
  await page.waitForTimeout(150)
  assert.equal(writes.length, 0, `an illegal prefix still reached the server: ${writes.join(' | ')}`)

  // A legal prefix, and then the server's own 409.
  await page.getByTestId('llm-profile-prefix').fill('measure-second')
  await save.click()
  await page.waitForFunction(() => writes.length === 1, null, { timeout: 5000 }).catch(() => {})
  assert.equal(writes.length, 1, 'a legal save on a shared gateway never reached the server')
  const conflict = page.getByTestId('llm-profile-save-conflict')
  await assertVisible(conflict, 'the server refusal inside the form')
  assert.equal(await conflict.getAttribute('data-code'), 'model_id_collision')
  assert.match(
    (await page.getByTestId('llm-profile-save-conflict-message').textContent()) ?? '',
    /already claimed by profile/,
  )
  // The remedy lives in a disclosure, so it is open — measured, not assumed.
  await assertVisible(page.getByTestId('llm-profile-prefix'), 'the prefix field behind the refusal')
  assert.equal(
    await page.getByLabel('Name', { exact: true }).inputValue(),
    'measure-second',
    'the draft did not survive the refusal',
  )
  await page.getByRole('button', { name: 'Cancel' }).first().click()
  return { writes: writes.length, blocked: false }
}

async function runCase(viewport, theme, scale = 1, layout = 'grid') {
  const label = `${viewport.width}x${viewport.height} ${theme} text=${scale} ${layout}`
  const evidence = { label, destinations: [], completed: false }
  const captureName = label.replace(/[^a-zA-Z0-9.-]+/g, '-')
  const context = await browser.newContext({ viewport, reducedMotion: theme === 'dark' ? 'reduce' : 'no-preference', colorScheme: theme })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  try {
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin) return route.abort()
      if (/^\/(v1|api|chat\/thread|health|team_rosters)/.test(url.pathname)) {
        // All fixture traffic terminates here, including POST health reads.
        // No request ever reaches a backend, and no destructive UI action is clicked.
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixture(url.pathname)) })
      }
      return route.continue()
    })
    await page.goto(`${origin}/chat?settings=general`)
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    await dialog.waitFor({ state: 'visible' })
    await page.evaluate(({ theme, scale }) => {
      document.documentElement.dataset.theme = theme
      if (scale !== 'default') document.documentElement.style.fontSize = `${16 * scale}px`
    }, { theme, scale })
    const title = page.locator('.os-settings-pane__title')
    await title.waitFor({ state: 'visible' })
    assert.equal((await title.textContent()).trim(), SETTINGS_NAV.find((item) => item.id === 'general').label, 'deep link did not select its pane')
    const headingFits = await dialog.evaluate((node) => {
      const heading = node.querySelector('h3')
      const switcher = node.querySelector('.os-settings-layout-switch')
      const range = document.createRange()
      range.selectNodeContents(heading)
      return range.getBoundingClientRect().right <= switcher.getBoundingClientRect().left
    })
    assert(headingFits, 'Settings title overlaps the layout switch')
    const initial = await geometry(page)
    const mobile = viewport.width <= MOBILE_MAX_PX
    const toggle = page.getByRole('button', { name: '← All settings', exact: true })
    await toggle.click()
    await page.getByRole('button', { name: layout === 'list' ? 'List view' : 'Grid view', exact: true }).click()
    await page.waitForFunction((expected) => document.querySelector('.os-settings-shell')?.getAttribute('data-settings-layout') === expected, layout)
    const scroll = page.locator('.os-settings-nav__scroll')
    const search = page.getByRole('searchbox', { name: 'Search settings', exact: true })
    const rows = page.locator('.os-settings-nav__tab')
    for (const item of SETTINGS_NAV) {

      await rows.first().waitFor({ state: 'visible' })
      assert.equal(await rows.count(), SETTINGS_NAV.length, 'navigation lost a destination')
      const row = rows.filter({
        has: page.locator('span', {
          hasText: new RegExp(`^${item.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
        }),
      })
      await row.scrollIntoViewIfNeeded()
      const hitArea = await row.evaluate((button) => {
        const rect = button.getBoundingClientRect()
        const body = button.closest('.os-settings-nav__body').getBoundingClientRect()
        const sheet = button.closest('.os-settings-sheet').getBoundingClientRect()
        const nav = button.closest('.os-settings-nav').getBoundingClientRect()
        const shell = button.closest('.os-settings-shell').getBoundingClientRect()
        const left = Math.max(rect.left, body.left, nav.left, shell.left, sheet.left, 0)
        const top = Math.max(rect.top, body.top, nav.top, shell.top, sheet.top, 0)
        const right = Math.min(rect.right, body.right, nav.right, shell.right, sheet.right, innerWidth)
        const bottom = Math.min(rect.bottom, body.bottom, nav.bottom, shell.bottom, sheet.bottom, innerHeight)
        const x = (left + right) / 2, y = (top + bottom) / 2
        const hit = document.elementFromPoint(x, y)
        return {
          width: right - left, height: bottom - top,
          point: { x: x - rect.left, y: y - rect.top },
          reachable: !!hit && (hit === button || button.contains(hit)),
          body: { top: body.top, bottom: body.bottom, height: body.height },
        }
      })
      evidence.destinations.push({ id: item.id, ...hitArea })
      assert(hitArea.width >= 44 && hitArea.height >= 44, `${item.id} lacks a visible 44px target: ${JSON.stringify(hitArea)}`)
      assert(hitArea.reachable, `${item.id} is covered at its visible center`)
      await geometry(page, true)
      const priorScroll = await page.locator('.os-settings-nav__body').evaluate(node => node.scrollTop)
      await row.click({ position: hitArea.point })
      await page.waitForFunction((label) => document.querySelector('.os-settings-pane__title')?.textContent.trim() === label, item.label)
      await title.waitFor({ state: 'visible' })
      const category = SETTINGS_NAV_CATEGORIES.find((group) => group.id === item.category).title
      assert.equal((await page.locator('.os-settings-pane__category').textContent()).trim(), category)
      assert.equal(await page.locator('.os-settings-nav__tab[aria-current="page"]').count(), 1)
      {
        assert.equal(await scroll.getAttribute('data-open'), 'false', 'selection did not close mobile index')
        await page.waitForFunction(() => document.querySelector('.os-settings-pane__title') === document.activeElement)
        assert(await title.evaluate((node) => node === document.activeElement), 'selection did not focus pane heading')
      }
      // Scroll the actual content region; its final child must be reachable.
      await page.locator('.os-settings-pane').evaluate((node) => { node.scrollTop = node.scrollHeight })
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await page.locator('.os-settings-pane').evaluate((node) => { node.scrollTop = node.scrollHeight })
      const bottomVisible = await page.locator('.os-settings-pane').evaluate((node) => {
        const child = node.lastElementChild
        if (!child) return false
        const r = child.getBoundingClientRect(), p = node.getBoundingClientRect()
        return r.bottom <= p.bottom + 2 && r.bottom > p.top
      })
      assert(bottomVisible, `${item.id} content bottom is clipped`)
      if (captureDir && item.id === 'workspace' && viewport.width === 844) {
        await page.screenshot({ path: join(captureDir, captureName + '-workspace.png') })
      }
      await toggle.click()
      await page.waitForFunction(() => document.activeElement?.classList.contains('os-settings-nav__tab'))
      assert(await row.evaluate(node => node === document.activeElement), 'back lost the selected card')
      assert(Math.abs(await page.locator('.os-settings-nav__body').evaluate(node => node.scrollTop) - priorScroll) < 2, 'back lost scroll')
    }
    const surface = page.getByTestId('settings-surface-toggle')
    await surface.scrollIntoViewIfNeeded()
    assert(await surface.evaluate((node) => { const r = node.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && (hit === node || node.contains(hit)) }), 'surface selector is unreachable after the last destination')
    // #1829 — the provider pane's own geometry, before the nav is put back.
    const provider = await measureProviderPane(page, mobile)
    await toggle.click()
    await search.fill('')

    // Search filters navigation without substituting a pane or stranding the user.
    const previous = await title.textContent()
    await search.fill('zzzz-no-settings-match')
    await page.getByTestId('settings-nav-empty').waitFor({ state: 'visible' })
    assert.equal(await rows.count(), 0)
    assert.equal(await title.textContent(), previous)
    await search.fill('')
    // #2193 made the rail read a DEBOUNCED copy of the query
    // (`SETTINGS_SEARCH_DEBOUNCE_MS`, 180ms) so a keystroke does not re-filter the
    // rail per character. This line used to read the count on the very next
    // protocol round-trip, which cannot outrun 180ms, so the rail was still
    // filtered and the gate read `0 !== 24` — deterministically, at every
    // desktop viewport, on a product that had already recovered.
    //
    // Waiting is the stronger assertion, not the weaker one, and it is stronger
    // in both directions. An instantaneous read of `0` can also pass *before* the
    // debounce lands, on a rail that was never filtered; an instantaneous read of
    // `24` can pass before the filter is applied. Waiting for the rail to reach
    // the state it is being asserted to be in proves the rail MOVED there and
    // STAYED there. The falsifier that keeps this honest is in this file's
    // commit: break the recovery and this line goes red rather than green.
    await page.waitForFunction(
      (expected) => document.querySelectorAll('.os-settings-nav__tab').length === expected,
      SETTINGS_NAV.length,
      { timeout: 5000 },
    )
    assert.equal(await rows.count(), SETTINGS_NAV.length, 'clearing the search did not restore the rail')
    // And the rail must not be left holding the stale filter: the search box and
    // the list are two views of one query, so an empty box over a full list is
    // the state this asserts, and a non-empty box over a full list is not.
    assert.equal(await search.inputValue(), '', 'the search box did not clear')
    await geometry(page, true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    evidence.completed = true
    cases += 1
    console.log(`${label}: ${SETTINGS_NAV.length} destinations reachable; provider pane ${provider.groups} groups / ${provider.rows} rows, shared-gateway save reached the server=${provider.form.writes}; content=${Math.round(initial.primary.height)}px`)
  } catch (error) {
    evidence.error = error.message
    failures.push(`${label}: ${error.message}`)
    if (captureDir) {
      try {
        evidence.failureGeometry = await page.evaluate(() => Object.fromEntries(
          ['.os-settings-nav', '.os-settings-nav__body', '.os-settings-nav__search', '.os-settings-nav__surface-help', '.os-settings-footer'].map((selector) => {
            const node = document.querySelector(selector)
            if (!node) return [selector, null]
            const r = node.getBoundingClientRect()
            return [selector, { x: r.x, y: r.y, width: r.width, height: r.height, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight }]
          }),
        ))
        await page.screenshot({ path: join(captureDir, captureName + '-failure.png') })
      } catch (captureError) { evidence.captureError = captureError.message }
    }
  } finally {
    if (captureDir) writeFileSync(join(captureDir, captureName + '.json'), JSON.stringify(evidence, null, 2))
    await context.close()
  }
}

let origin
try {
  // Vite serves the existing dist; this never rebuilds a different stylesheet.
  readFileSync(join(frontend, 'dist/index.html'))
  server = await preview({ root: frontend, preview: { host: '127.0.0.1', port: 0, strictPort: true, proxy: {} } })
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  await runCase({ width: 320, height: 568 }, 'dark', 1.5)
  for (const viewport of viewports) {
    const scale = viewport.scale || 1
    for (const theme of ['light', 'dark']) await runCase(viewport, theme, scale)
  }
  for (const theme of ['light', 'dark']) await runCase({ width: 844, height: 390 }, theme, 1, 'list')
  // Measure the shipped root as well as the calibrated text scales.
  for (const theme of ['light', 'dark']) await runCase({ width: 844, height: 390 }, theme, 'default')
  assert.equal(cases, 17, 'one or more viewport cases did not finish measuring')
} catch (error) {
  failures.push(error.message)
} finally {
  await browser?.close()
  if (server) {
    server.httpServer?.closeAllConnections?.()
    await server.close()
  }
}
if (failures.length) {
  console.error(`measure-settings: FAIL\n${failures.join('\n')}`)
  process.exitCode = 1
} else {
  console.log(`measure-settings: PASS — ${cases} real-browser cases, ${SETTINGS_NAV.length} destinations each`)
}

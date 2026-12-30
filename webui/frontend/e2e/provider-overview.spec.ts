/** Provider overview acceptance against the built SPA and synthetic data only. */
import { test, expect, type Page } from '@playwright/test'
import { artifactsDir } from './helpers/artifacts'

const EMPTY = { object: 'list', data: [] }

async function offlineProviders(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin
  const requests: Array<{ method: string; path: string; body?: unknown }> = []
  const blocked: string[] = []
  const socketFrames: Array<{ kind: string | null; hasMessage: boolean }> = []
  await page.exposeFunction('__providerFixtureFrame', (frame: { kind: string | null; hasMessage: boolean }) => { socketFrames.push(frame) })
  const seen = Date.now() - 5000
  const profiles = {
    object: 'llm_profiles',
    profiles: [
      { id: 'primary', name: 'Primary connection', connection_id: 'primary', namespace: 'api', source: 'config', enabled: true, health: { state: 'ok', checked_at: seen } },
      { id: 'primary/model-a', name: 'Catalog model A', connection_id: 'primary', connection_identity: 'primary::model-a', namespace: 'api', source: 'config', enabled: true },
      { id: 'primary/model-b', name: 'Catalog model B', connection_id: 'primary', connection_identity: 'primary::model-b', namespace: 'api', source: 'config', enabled: true },
      { id: 'secondary', name: 'Secondary connection', connection_id: 'secondary', namespace: 'api', source: 'config', enabled: true, health: { state: 'not_checked' } },
      { id: 'remote/catalog', namespace: 'remote', name: 'Remote catalog model' },
    ],
    disabled_profiles: [
      { id: 'disabled', name: 'Disabled connection', connection_id: 'disabled', namespace: 'api', source: 'config', enabled: false, health: { state: 'not_checked' } },
    ],
    default_llm_profile: 'primary', default_is_auto: false, override_per_task: false,
    task_llm_profiles: {}, auto_picks: {}, warnings: [], routes: {}, task_classes: [],
  }
  const remotes = {
    object: 'list',
    configured: [
      { id: 'sample-runtime', title: 'Sample runtime', kind: 'hermes', configured: true, usable: true, base_url: `${origin}/fixture/runtime`, capabilities: { health: true, send: true, sessions: true }, agents: [] },
      { id: 'inventory-runtime', title: 'Inventory runtime', kind: 'hermes', configured: true, usable: true, base_url: `${origin}/fixture/inventory`, capabilities: { health: true, send: false, sessions: false }, agents: [] },
      { id: 'orca', title: 'Local Orca', kind: 'orca', host_label: 'local Orca', configured: true, usable: true, base_url: '', capabilities: { health: true, list: false, send: false, sessions: false, agents: false }, agents: [] },
    ],
    kinds: [{ id: 'hermes', label: 'Hermes' }, { id: 'orca', label: 'Orca' }],
  }
  await page.addInitScript(() => {
    // Selection/draft acceptance excludes model-backed autocomplete.
    localStorage.setItem('os.autocompleteEnabled', '0')
    localStorage.setItem('swarm_role_agent_tip_dismissed', '1')
    localStorage.setItem('swarm_default_llm_tip_dismissed', '1')
    localStorage.setItem('swarm_host_cli_tip_dismissed', '1')
    class FixtureSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = 0
      url: string
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      constructor(url: string) {
        this.url = url
        queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event('open')) })
      }
      send(data: string) {
        let frame: Record<string, unknown> = {}
        try { frame = JSON.parse(data) } catch { frame = {} }
        const record = (window as unknown as { __providerFixtureFrame: (value: { kind: string | null; hasMessage: boolean }) => Promise<void> }).__providerFixtureFrame
        void record({ kind: typeof frame.kind === 'string' ? frame.kind : null, hasMessage: 'message' in frame || 'messages' in frame })
      }
      close(code = 1000) {
        this.readyState = 3
        this.onclose?.(new CloseEvent('close', { code }))
      }
    }
    Object.defineProperty(window, 'WebSocket', { configurable: true, writable: true, value: FixtureSocket })
  })
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    // Only the test server's documents/assets can reach a network socket.
    // API calls are fulfilled here; provider traffic can never leave the browser.
    if (url.origin !== origin) {
      blocked.push(`${request.method()} ${url.pathname}`)
      await route.abort('blockedbyclient')
      return
    }
    const path = url.pathname
    if (request.resourceType() === 'document' || path.startsWith('/assets/') || /\.(?:ico|png|svg|webp|woff2?|wasm)$/.test(path)) {
      await route.continue()
      return
    }
    let body: unknown
    try { body = request.postDataJSON() } catch { body = undefined }
    requests.push({ method: request.method(), path, body })
    const operateOp =
      request.method() === 'POST' && path === '/v1/remotes/sample-runtime/operate/'
        ? String((body as { op?: unknown } | undefined)?.op ?? '')
        : ''
    const isReadOnlyOperate = operateOp === 'list' || operateOp === 'models'
    if (!['GET', 'HEAD'].includes(request.method()) && !/^\/v1\/seats\/health\/?$/.test(path) && !isReadOnlyOperate) {
      blocked.push(`${request.method()} ${path}`)
      await route.abort('blockedbyclient')
      return
    }
    let response: unknown = EMPTY
    if (operateOp === 'list') response = { ok: true, op: 'list', agents: [], sessions: [] }
    else if (operateOp === 'models') response = { ok: true, op: 'models', data: { scope: 'remote', models: [] } }
    else if (path.startsWith('/v1/llm-profiles')) response = profiles
    else if (path.startsWith('/v1/cli-agents')) response = {
      clis: ['claude', 'grok'], installed: ['claude', 'grok'], configured: ['claude'],
      list_models: { claude: ['fixture-model'], grok: ['fixture-model'] },
    }
    else if (path.startsWith('/v1/remotes')) response = remotes
    else if (path.startsWith('/v1/preferences')) response = { object: 'preferences', values: {} }
    else if (path.startsWith('/chat/thread')) response = { agent_id: 'support', conversation_id: null, messages: [] }
    else if (path.startsWith('/v1/seats/health')) {
      const seats = (body as { seats?: Array<{ kind: string; seat_id: string }> })?.seats ?? []
      // The sidebar sends passive API status rows too. The backend must treat
      // these as metadata only, never as model calls (server regression tested).
      // Any provider dispatch / model test still fails the fixture's request gate.
      expect(seats.length).toBeGreaterThan(0)
      expect(seats.every(seat => ['remote', 'api', 'cli'].includes(seat.kind))).toBe(true)
      expect(seats.filter(seat => seat.kind === 'remote').every(seat =>
        ['sample-runtime', 'inventory-runtime', 'orca'].includes(seat.seat_id))).toBe(true)
      response = { object: 'list', checked: seats.length, broken: seats.filter(seat =>
        seat.kind === 'remote' && seat.seat_id === 'inventory-runtime').length,
        results: seats.map(seat => ({
          kind: seat.kind, seat_id: seat.seat_id,
          ...(seat.kind === 'remote' ? { remote_kind: seat.seat_id === 'orca' ? 'orca' : 'hermes' } : {}),
          ...(seat.kind === 'remote' && seat.seat_id === 'orca' ? {
            inventory: { total: 5, active: 2, idle: 1, attention: 1, complete: true, scope: 'local', reason: 'ok' },
          } : {}),
          state: seat.kind !== 'remote' ? 'unknown' :
            seat.seat_id === 'inventory-runtime' ? 'broken' : 'ok',
          broken: seat.kind === 'remote' && seat.seat_id === 'inventory-runtime',
          reason: seat.kind === 'api' ? 'API health requires an explicit test' : '',
          latency_ms: 1, checked_at: seen,
        })),
      }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) })
  })
  return { requests, blocked, socketFrames, seen }
}

for (const device of [
  { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true },
  { name: 'tablet', viewport: { width: 768, height: 1024 }, hasTouch: true },
  { name: 'desktop', viewport: { width: 1440, height: 900 }, hasTouch: false },
]) {
  test.describe(`provider overview ${device.name}`, () => {
    test.use({ viewport: device.viewport, hasTouch: device.hasTouch })
    test('shows configured connections with honest evidence and usable touch targets', async ({ page }) => {
      const evidence = await offlineProviders(page)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto('/')
      await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible()
      const tiles = page.getByTestId('provider-tile')
      await expect(tiles).toHaveCount(7)
      const ids = await tiles.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-provider-id')))
      expect(ids.sort()).toEqual(['api:disabled', 'api:primary', 'api:secondary', 'cli:claude', 'remote:inventory-runtime', 'remote:orca', 'remote:sample-runtime'].sort())
      await expect(page.locator('[data-provider-id="api:disabled"]')).toHaveAttribute('data-provider-status', 'disabled')
      await expect(page.locator('[data-provider-id="remote:sample-runtime"]')).toContainText('Online')
      await expect(page.locator('[data-provider-id="remote:inventory-runtime"]')).toHaveAttribute('data-provider-status', 'offline')
      await expect(page.locator('[data-provider-id="remote:inventory-runtime"]').getByRole('link', { name: /in chat/i })).toHaveCount(0)
      await expect(page.locator('[data-provider-id="remote:sample-runtime"]').getByRole('link', { name: /in chat/i })).toHaveCount(1)
      const orcaTile = page.locator('[data-provider-id="remote:orca"]')
      await expect(orcaTile).toHaveAttribute('data-provider-status', 'online')
      await expect(orcaTile.getByRole('link', { name: /in chat/i })).toHaveCount(0)
      await expect(orcaTile.getByText('Total agents', { exact: true }).locator('..').locator('dd')).toHaveText('5')
      await expect(orcaTile.getByText('Active agents', { exact: true }).locator('..').locator('dd')).toHaveText('2')
      await expect(orcaTile.getByText('Idle agents', { exact: true }).locator('..').locator('dd')).toHaveText('1')
      await expect(orcaTile.getByText('Needs attention', { exact: true }).locator('..').locator('dd')).toHaveText('1')
      await expect(page.locator('[data-provider-id="api:primary"]')).toHaveAttribute('data-provider-status', 'checked-ok')
      for (const tile of await tiles.all()) {
        if (await tile.getAttribute('data-provider-id') === 'remote:orca') continue
        await expect(tile.getByText('Total agents', { exact: true }).locator('..').locator('dd')).toHaveText('Unknown')
        await expect(tile.getByText('Active agents', { exact: true }).locator('..').locator('dd')).toHaveText('Unknown')
        await expect(tile.getByText('Idle agents', { exact: true }).locator('..').locator('dd')).toHaveText('Unknown')
      }
      const runtimeTimes = page.locator('[data-provider-id="remote:sample-runtime"] time')
      const observedAt = new Date(evidence.seen).toISOString()
      await expect(runtimeTimes).toHaveCount(2)
      expect(await runtimeTimes.evaluateAll(nodes => nodes.map(node => node.getAttribute('datetime')))).toEqual([observedAt, observedAt])
      const before = page.url()
      const refresh = page.getByRole('button', { name: /refresh/i }).first()
      await expect(refresh).toBeVisible()
      const refreshBox = await refresh.boundingBox()
      expect(refreshBox!.height).toBeGreaterThanOrEqual(44)
      await refresh.click()
      await expect(refresh).toBeEnabled()
      await expect(page).toHaveURL(before)
      expect(await runtimeTimes.evaluateAll(nodes => nodes.map(node => node.getAttribute('datetime')))).toEqual([observedAt, observedAt])
      const geometry = await tiles.evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect()
        return {
          id: node.getAttribute('data-provider-id'), left: box.left, right: box.right,
          controls: Array.from(node.querySelectorAll('button,a[href]')).map(control => {
            const rect = control.getBoundingClientRect()
            return { width: rect.width, height: rect.height }
          }),
        }
      }))
      for (const tile of geometry) {
        expect(tile.left).toBeGreaterThanOrEqual(0)
        expect(tile.right).toBeLessThanOrEqual(device.viewport.width + 1)
        for (const control of tile.controls) {
          expect(control.height).toBeGreaterThanOrEqual(44)
          expect(control.width).toBeGreaterThanOrEqual(44)
        }
      }
      const overflow = await page.locator('#os-main').evaluate(node => node.scrollWidth - node.clientWidth)
      expect(overflow).toBeLessThanOrEqual(1)
      expect(evidence.requests.some(request => /chat\/(?:completions|autocomplete)|\/send|\/launch|\/test(?:\/|$)|\/operate(?:\/|$)/.test(request.path))).toBe(false)
      expect(evidence.blocked.every(item => [
        'GET /repos/matthewhand/operating-swarm/releases/latest',
        'GET /repos/matthewhand/operating-swarm/tags',
      ].includes(item))).toBe(true)
      expect(evidence.socketFrames.some(frame => frame.kind === 'chat.send' || frame.hasMessage)).toBe(false)
      expect(errors).toEqual([])
      await page.screenshot({ path: `${artifactsDir()}/provider-overview-${device.name}.png`, fullPage: true })
      await test.info().attach('layout-measurement', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' })
    })
  })
}

test('query/hash entry keeps chat and observation preserves the selected chat and draft', async ({ page }) => {
  const evidence = await offlineProviders(page)
  for (const target of ['/?future_route=retained', '/#retained', '/?blueprint=support']) {
    await page.goto(target)
    await expect(page.getByRole('textbox', { name: 'Chat message' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toHaveCount(0)
  }
  await page.goto('/chat?remote=sample-runtime&session=preserved-draft')
  const input = page.getByRole('textbox', { name: 'Chat message' })
  await expect(input).toBeVisible()
  await input.fill('Synthetic draft kept during provider overview')
  const chatRoute = page.url()
  await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute('data-active-provider', 'Sample runtime')
  const fleetLink = page.getByTestId('os-rail-fleet-link')
  if (!await fleetLink.isVisible()) await page.getByTestId('os-rail-footer-more').click()
  await fleetLink.click()
  await expect(page).toHaveURL(/\/fleet$/)
  await expect(page.getByRole('heading', { name: 'Providers', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /refresh/i }).first().click()
  await page.goBack()
  await expect(page).toHaveURL(chatRoute)
  await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute('data-active-provider', 'Sample runtime')
  await expect(input).toHaveValue('Synthetic draft kept during provider overview')
  await page.reload()
  await expect(page).toHaveURL(chatRoute)
  await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute('data-active-provider', 'Sample runtime')
  await expect(input).toHaveValue('Synthetic draft kept during provider overview')
  expect(evidence.blocked.every(item => [
    'GET /repos/matthewhand/operating-swarm/releases/latest',
    'GET /repos/matthewhand/operating-swarm/tags',
  ].includes(item))).toBe(true)
  expect(evidence.socketFrames.some(frame => frame.kind === 'chat.send' || frame.hasMessage)).toBe(false)
})

async function openProviderChoices(page: Page, touch: boolean) {
  const pill = page.getByTestId('routing-pill-agent')
  await expect(pill).toBeVisible()
  if (touch) await pill.tap()
  else await pill.click()
  const picker = page.getByTestId('composer-picker')
  await expect(picker).toBeVisible()
  const back = page.getByTestId('composer-picker-breadcrumb-back')
  // Reopening paints once before its effect restores the current provider.
  // Wait for that known opening stage before using the actual breadcrumb.
  await expect(picker).toHaveAttribute('data-stage', 'options')
  await expect(back).toBeVisible()
  await back.click()
  await expect(picker).toHaveAttribute('data-stage', 'providers')
  return picker
}

function expectNoProviderDispatch(evidence: Awaited<ReturnType<typeof offlineProviders>>) {
  expect(evidence.blocked.every(item => [
    'GET /repos/matthewhand/operating-swarm/releases/latest',
    'GET /repos/matthewhand/operating-swarm/tags',
  ].includes(item))).toBe(true)
  expect(evidence.requests.some(request =>
    /chat\/(?:completions|autocomplete)|\/send|\/launch|\/test(?:\/|$)/.test(request.path) ||
    (/\/operate(?:\/|$)/.test(request.path) && !['list', 'models'].includes(String((request.body as { op?: string })?.op ?? ''))),
  )).toBe(false)
  expect(evidence.socketFrames.some(frame => frame.kind === 'chat.send' || frame.hasMessage)).toBe(false)
}

for (const device of [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, hasTouch: false },
  { name: 'tablet', viewport: { width: 768, height: 1024 }, hasTouch: true },
]) {
  test.describe('send eligibility in the actual picker ' + device.name, () => {
    test.use({ viewport: device.viewport, hasTouch: device.hasTouch })
    test('pointer and keyboard selection retain the current provider, exact route and unsent draft', async ({ page }) => {
      const evidence = await offlineProviders(page)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto('/chat?remote=sample-runtime&session=preserved-draft')
      const input = page.getByRole('textbox', { name: 'Chat message' })
      await expect(input).toBeVisible()
      await input.fill('UNSENT ordinary provider selection draft')
      const before = page.url()
      const preserved = async () => {
        await expect(page).toHaveURL(before)
        await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute('data-active-provider', 'Sample runtime')
        await expect(input).toHaveValue('UNSENT ordinary provider selection draft')
      }
      let picker = await openProviderChoices(page, device.hasTouch)
      await expect(picker.locator('[data-row-id="remote:sample-runtime"]')).toBeVisible()
      await expect(picker.locator('[data-row-id="remote:inventory-runtime"]')).toHaveCount(0)
      await expect(picker.locator('[data-row-id="remote:orca"]')).toHaveCount(0)
      const search = page.getByTestId('composer-picker-input')
      await search.fill('Local Orca')
      await search.press('Enter')
      await expect(picker).toHaveAttribute('data-stage', 'providers')
      await preserved()
      await page.keyboard.press('Escape')
      await expect(picker).toBeHidden()
      await preserved()

      picker = await openProviderChoices(page, device.hasTouch)
      const current = picker.locator('[data-testid="composer-picker-row"][data-row-id="remote:sample-runtime"]')
      if (device.hasTouch) await current.tap()
      else await current.click()
      const useDefault = picker.locator('[data-testid="composer-picker-row"][data-row-kind="default"]')
      if (device.hasTouch) await useDefault.tap()
      else await useDefault.click()
      await expect(picker).toBeHidden()
      await preserved()

      picker = await openProviderChoices(page, device.hasTouch)
      await page.getByTestId('composer-picker-input').fill('Sample runtime')
      await page.getByTestId('composer-picker-input').press('Enter')
      await expect(picker).toHaveAttribute('data-stage', 'options')
      await page.getByTestId('composer-picker-input').press('Enter')
      await expect(picker).toBeHidden()
      await preserved()
      expectNoProviderDispatch(evidence)
      expect(errors).toEqual([])
      await page.screenshot({ path: artifactsDir() + '/orca-selector-picker-' + device.name + '.png', fullPage: true })
    })
  })
}

for (const device of [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, hasTouch: false },
  { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true },
]) {
  test.describe('send eligibility in the actual agent editor ' + device.name, () => {
    test.use({ viewport: device.viewport, hasTouch: device.hasTouch })
    test('excludes inventory-only choices while opening and closing preserves the chat draft', async ({ page }) => {
      const evidence = await offlineProviders(page)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto('/chat?blueprint=support')
      const input = page.getByRole('textbox', { name: 'Chat message' })
      await expect(input).toBeVisible()
      await input.fill('UNSENT agent editor draft')
      const before = page.url()
      const edit = page.getByTestId('os-navbar-edit-seat-btn')
      if (device.hasTouch) await edit.tap()
      else await edit.click()
      const editor = page.getByTestId('os-agent-editor')
      await expect(editor).toBeVisible()
      if (device.hasTouch) await editor.getByRole('combobox', { name: 'Agent settings section' }).selectOption('model')
      else await editor.getByRole('tab', { name: 'Model / Provider' }).click()
      const options = editor.getByRole('combobox', { name: 'Add inference option' })
      await expect(options).toBeVisible()
      await expect(options.locator('option[value="remote:sample-runtime"]')).toHaveCount(1)
      await expect(options.locator('option[value="remote:inventory-runtime"]')).toHaveCount(0)
      await expect(options.locator('option[value="remote:orca"]')).toHaveCount(0)
      await expect(page).toHaveURL(before)
      await page.screenshot({ path: artifactsDir() + '/orca-selector-editor-' + device.name + '.png', fullPage: true })
      await page.keyboard.press('Escape')
      await expect(editor).toBeHidden()
      await expect(page).toHaveURL(before)
      await expect(input).toHaveValue('UNSENT agent editor draft')
      expectNoProviderDispatch(evidence)
      expect(errors).toEqual([])
    })
  })
}

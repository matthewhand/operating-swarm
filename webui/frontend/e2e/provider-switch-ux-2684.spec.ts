/**
 * #2684 — provider switching in the real composer, in a real browser.
 *
 * These are the browser-level counterparts to the jsdom tests: they drive the
 * actual `/chat` page, the real navbar routing pill and the real
 * `ComposerPickerDialog`, and assert the two properties the draft PR exists for:
 *
 *  1. switching away from a provider and back keeps the operator's unsent text,
 *     and never overwrites text that was already waiting on the destination;
 *  2. a remote provider whose LAN link is gone reads `Unavailable`, the seat
 *     stays where the operator put it, and the composer does not silently fall
 *     back to the paid API gateway.
 *
 * No live provider is called. Every `/v1` request these routes need is answered
 * by a route stub, and the LAN loss is simulated at the existing seat-health
 * boundary (`POST /v1/seats/health`) rather than by touching a network.
 *
 * Desktop and touch are the same assertions under different input media, because
 * the pill and the picker are the same DOM at both widths but are reached by
 * different pointer paths.
 */
import { test, expect, type Page } from '@playwright/test'
import { artifactsDir } from './helpers/artifacts'

const PROFILE_ROWS = {
  object: 'list',
  profiles: [
    {
      id: 'alpha',
      object: 'llm_profile',
      source: 'config',
      namespace: 'api',
      model_type: 'chat',
      owned_by: 'openai',
      name: 'Alpha chat',
      health: { state: 'ok' },
      enabled: true,
    },
    {
      id: 'beta',
      object: 'llm_profile',
      source: 'config',
      namespace: 'api',
      model_type: 'chat',
      owned_by: 'openai',
      name: 'Beta chat',
      health: { state: 'not_checked' },
      enabled: true,
    },
  ],
  default_llm_profile: 'alpha',
}

const CLI_AGENTS = {
  clis: ['claude', 'grok'],
  installed: ['claude', 'grok'],
  configured: ['claude', 'grok'],
  list_models: {
    claude: ['claude-sonnet-4-6', 'claude-opus-4-6'],
    grok: ['grok-4.6'],
  },
}

const LAN_REMOTE = {
  object: 'list',
  configured: [
    {
      id: 'lan',
      kind: 'hermes',
      title: 'LAN rig',
      source: 'config',
      configured: true,
      usable: true,
      capabilities: { agents: true, sessions: true },
      // No agents: `Use default` is the row a provider pick resolves to, and it
      // lands on the remote seat itself (`?remote=lan`).
      agents: [],
    },
    {
      id: 'lan-b',
      kind: 'hermes',
      title: 'LAN rig B',
      source: 'config',
      configured: true,
      usable: true,
      capabilities: { agents: true, sessions: true },
      agents: [],
    },
  ],
  // `data` is deliberately omitted: when it is present (even empty) the rail
  // parser prefers it over `configured`, and an empty `data` would hide the
  // very remotes this test is about.
  kinds: [{ id: 'hermes', label: 'Hermes' }],
}

const EMPTY_LIST = { object: 'list', data: [] }

/**
 * Shared boot stubs: enough for `/chat` to paint with no backend at all.
 *
 * Every pattern is rooted at a real API path (`/v1/...`) rather than a bare
 * `*health*`-style glob: the production build emits chunks whose names also
 * contain those words, and a greedy route turns a module request into a JSON
 * response — a blank page that looks like an app fault but is a harness one.
 */
async function stubBoot(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'swarm_composer_show_provider_tiers',
      JSON.stringify({ mobile: true, tablet: true, desktop: true }),
    )
    // Selection/draft acceptance excludes model-backed autocomplete.
    localStorage.setItem('os.autocompleteEnabled', '0')
    localStorage.setItem('swarm_role_agent_tip_dismissed', '1')
    localStorage.setItem('swarm_default_llm_tip_dismissed', '1')
    localStorage.setItem('swarm_host_cli_tip_dismissed', '1')

    // An open-but-silent socket is enough for the composer to be enabled: this
    // spec is about routing and drafts, not about a reply, and it must not
    // reach a real backend. The shim is local and narrow so no reply is ever
    // staged — the assertions here are about what the operator typed.
    class MockWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      url: string
      readyState = MockWebSocket.CONNECTING
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      constructor(url: string) {
        this.url = url
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN
          this.onopen?.(new Event('open'))
        })
      }
      send() {}
      close(code = 1000) {
        this.readyState = MockWebSocket.CLOSED
        this.onclose?.(new CloseEvent('close', { code }))
      }
    }
    Object.defineProperty(window, 'WebSocket', { configurable: true, writable: true, value: MockWebSocket })
  })
  // The specific synthetic API routes below take precedence. Any unmatched
  // request may reach only this test server's static document or asset.
  const origin = new URL(test.info().project.use.baseURL as string).origin
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin === origin && (
      request.resourceType() === 'document' || url.pathname.startsWith('/assets/') ||
      /\.(?:ico|png|svg|webp|woff2?|wasm)$/.test(url.pathname)
    )) await route.continue()
    else await route.abort('blockedbyclient')
  })
  await page.route('**/v1/blueprints**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(EMPTY_LIST),
    })
  })
  await page.route('**/v1/models**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(EMPTY_LIST),
    })
  })
  await page.route('**/v1/preferences**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ object: 'preferences', values: {} }),
    })
  })
  await page.route('**/v1/cli-agents**', async (route) => {
    const url = route.request().url()
    if (url.includes('/models')) {
      const cli = url.includes('grok') ? 'grok' : 'claude'
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ cli, models: CLI_AGENTS.list_models[cli] }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(CLI_AGENTS),
    })
  })
  await page.route('**/v1/llm-profiles**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(PROFILE_ROWS),
    })
  })
  await page.route('**/v1/remotes**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(LAN_REMOTE),
    })
  })
  await page.route('**/v1/teams**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(EMPTY_LIST),
    })
  })
  await page.route('**/chat/thread**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ agent_id: 'x', conversation_id: null, messages: [] }),
    })
  })
}

/** Open the provider stage of the real composer pill, wherever it starts. */
async function openProviderStage(page: Page) {
  const pill = page.getByTestId('routing-pill-agent')
  await expect(pill).toBeVisible()
  await pill.click()
  const dialog = page.getByTestId('composer-picker')
  await expect(dialog).toBeVisible()
  const back = page.getByTestId('composer-picker-breadcrumb-back')
  if (await back.count()) {
    await back.click()
  }
  await expect(dialog).toHaveAttribute('data-stage', 'providers')
  return dialog
}

function composer(page: Page) {
  return page.getByRole('textbox', { name: 'Chat message' })
}

async function shoot(page: Page, name: string) {
  await page.screenshot({ path: `${artifactsDir()}/${name}`, fullPage: true })
}

test.describe('provider switching in the real composer', () => {
  for (const device of [
    { label: 'desktop', viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false },
    // A tablet-width touch viewport: below 640 the compact composer does not
    // render the routing picker at all, so there is nothing to switch with on
    // a phone-width page. The input medium is still touch, which is what is
    // tested here; restoring the picker at phone widths is a separate change.
    { label: 'touch', viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true },
  ] as const) {
    test.describe(device.label, () => {
      test.use({ viewport: device.viewport, hasTouch: device.hasTouch, isMobile: device.isMobile })

      test('using the active remote default preserves the pinned chat and draft', async ({ page }) => {
        await stubBoot(page)
        await page.goto('/chat?remote=lan&session=pinned-draft')
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill('UNSENT PINNED DRAFT')
        const before = new URL(page.url()).searchParams
        expect(before.get('session')).toBe('pinned-draft')
        expect(before.get('remote')).toBe('lan')

        const dialog = await openProviderStage(page)
        await dialog.locator('[data-testid="composer-picker-row"][data-row-id="remote:lan"]').click()
        await dialog.locator('[data-testid="composer-picker-row"][data-row-kind="default"]').click()
        await expect(dialog).toBeHidden()

        const after = new URL(page.url()).searchParams
        expect(after.get('session')).toBe(before.get('session'))
        expect(after.get('remote')).toBe(before.get('remote'))
        await expect(input).toHaveValue('UNSENT PINNED DRAFT')
      })

      test('switch away and back keeps each seat’s own unsent draft', async ({ page }) => {
        await stubBoot(page)

        await page.goto('/chat?remote=lan')
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill('DRAFT ON LAN A')
        await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute(
          'data-active-provider',
          'LAN rig',
        )

        const pickProvider = async (rowId: string) => {
          const providers = await openProviderStage(page)
          await providers.locator(`[data-testid="composer-picker-row"][data-row-id="${rowId}"]`).click()
          const defaultRow = page.locator(
            '[data-testid="composer-picker-row"][data-row-kind="default"]',
          )
          if (await defaultRow.count()) await defaultRow.click()
        }

        // Away: pick the second remote provider.
        await pickProvider('remote:lan-b')
        await expect(page).toHaveURL(/[?&]remote=lan-b\b/)
        await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute(
          'data-active-provider',
          'LAN rig B',
        )
        // A different seat starts with its own (empty) draft, not A's text.
        await expect(input).toHaveValue('')
        await input.fill('DRAFT ON LAN B')

        // Back: A's text is still there, untouched by B's draft.
        await pickProvider('remote:lan')
        await expect(page).toHaveURL(/[?&]remote=lan\b/)
        await expect(input).toHaveValue('DRAFT ON LAN A')
        await shoot(page, `provider-switch-2684-${device.label}-switch-back.png`)

        // And B's draft survived the round trip too.
        await pickProvider('remote:lan-b')
        await expect(input).toHaveValue('DRAFT ON LAN B')
      })

      test('a cross-kind pick lands on the shared CLI blueprint, not a leftover seat', async ({
        page,
      }) => {
        await stubBoot(page)

        await page.goto('/chat?remote=lan')
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill('TAKE THIS ACROSS KINDS')

        const providers = await openProviderStage(page)
        await providers
          .locator('[data-testid="composer-picker-row"][data-row-id="cli:claude"]')
          .click()
        const defaultRow = page.locator(
          '[data-testid="composer-picker-row"][data-row-kind="default"]',
        )
        await expect(defaultRow).toBeVisible()
        await defaultRow.click()

        // The CLI host needs the shared `cli_agent` blueprint: with the default
        // `support` left in place the seat reads as an API row and the picked
        // host, its models and its conversation are all ignored.
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        await expect(page).toHaveURL(/[?&]blueprint=cli_agent\b/)
        expect(new URL(page.url()).searchParams.get('remote')).toBeNull()
        await expect(page.getByTestId('routing-pill-agent')).toContainText(/claude/i)
        // The text the operator typed before the switch is not lost.
        await expect(composer(page)).toHaveValue('TAKE THIS ACROSS KINDS')
        await shoot(page, `provider-switch-2684-${device.label}-cross-kind.png`)
      })

      test('simulated LAN loss shows unavailable and never silently re-routes', async ({ page }) => {
        await stubBoot(page)
        // The LAN link is gone: the existing seat-health probe says so.
        await page.route('**/v1/seats/health**', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              object: 'list',
              results: [
                {
                  seat_id: 'lan',
                  kind: 'remote',
                  state: 'broken',
                  reason: 'connection refused (simulated LAN loss)',
                  latency_ms: 0,
                  checked_at: Date.now(),
                  broken: true,
                },
              ],
              checked: 1,
              broken: 1,
            }),
          })
        })

        await page.goto('/chat?remote=lan')
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill('KEEP THIS DRAFT ON THE LAN SEAT')

        // The picker paints the provider unavailable from the same seat-health
        // signal that drives the seat's offline warning. (The warning banner
        // itself lives in the chat header, which is collapsed on touch, so the
        // picker mark is the assertion that holds at both widths.)
        const providers = await openProviderStage(page)
        const lanRow = providers.locator(
          '[data-testid="composer-picker-row"][data-row-id="remote:lan"]',
        )
        await expect(lanRow).toBeVisible()
        await expect(
          lanRow.getByTestId('composer-picker-provider-health'),
        ).toHaveAttribute('data-health', 'unavailable')
        await expect(lanRow.getByTestId('composer-picker-provider-health')).toHaveText(
          'Unavailable',
        )
        await shoot(page, `provider-switch-2684-${device.label}-lan-loss-picker.png`)
        await page.keyboard.press('Escape')

        // No silent switch: the seat, its chip and its draft are unchanged, and
        // the paid API gateway was not adopted in its place.
        await expect(page).toHaveURL(/[?&]remote=lan\b/)
        expect(new URL(page.url()).searchParams.get('blueprint')).not.toBe('api_agent')
        expect(new URL(page.url()).searchParams.get('model')).toBeFalsy()
        // The phone-width chip is icon-only, so the identity is read from the
        // attribute the pill carries at every density, not from its text.
        await expect(page.getByTestId('routing-pill-agent')).toHaveAttribute(
          'data-active-provider',
          'LAN rig',
        )
        await expect(composer(page)).toHaveValue('KEEP THIS DRAFT ON THE LAN SEAT')
        await shoot(page, `provider-switch-2684-${device.label}-lan-loss-stays.png`)
      })

      test("blocks tap and Enter on Unavailable, retries Unknown, and preserves draft on cancel and reopen", async ({ page }) => {
        let inferenceCalls = 0
        await stubBoot(page)
        await page.route("**/v1/chat/completions**", async (r) => { inferenceCalls++; await r.abort() })
        await page.route("**/v1/seats/health**", async (r) => {
          await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
            object: "list", results: [{ seat_id: "lan", kind: "remote", state: "broken", reason: "LAN unreachable", latency_ms: 0, checked_at: Date.now(), broken: true }], checked: 1, broken: 1
          }) })
        })
        await page.goto("/chat?blueprint=cli_agent&cli=claude")
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill("KEEP DRAFT ON CLAUDE")
        const providers = await openProviderStage(page)
        const lan = providers.locator("[data-testid=\"composer-picker-row\"][data-row-id=\"remote:lan\"]")
        await expect(lan).toBeVisible()
        await expect(lan.getByTestId("composer-picker-provider-health")).toHaveAttribute("data-health", "unavailable")
        await expect(lan).toHaveAttribute("aria-disabled", "true")
        if (device.hasTouch) { const b = (await lan.boundingBox())!; await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2) } else { await lan.click({ force: true }) }
        await expect(providers).toBeVisible()
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        const f = providers.getByTestId("composer-picker-input")
        await f.fill("LAN rig"); await f.press("Enter")
        await expect(providers).toBeVisible()
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        await page.keyboard.press("Escape")
        await expect(providers).toBeHidden()
        await expect(page.getByTestId("routing-pill-agent")).toHaveAttribute("data-active-provider", "claude")
        await expect(input).toHaveValue("KEEP DRAFT ON CLAUDE")
        await page.getByTestId("routing-pill-agent").click()
        const reopened = page.getByTestId("composer-picker")
        await expect(reopened).toBeVisible()
        const backBtn = page.getByTestId("composer-picker-breadcrumb-back")
        await expect(backBtn).toBeVisible()
        await backBtn.click()
        await expect(reopened).toHaveAttribute("data-stage", "providers")
        await expect(reopened.locator("[data-testid=\"composer-picker-row\"][data-row-kind=\"provider\"][data-row-id=\"cli:claude\"]")).toHaveAttribute("aria-current", "true")
        const grok = reopened.locator("[data-testid=\"composer-picker-row\"][data-row-id=\"cli:grok\"]")
        await expect(grok.getByTestId("composer-picker-provider-health")).toHaveAttribute("data-health", "unknown")
        if (device.hasTouch) { const b = (await grok.boundingBox())!; await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2) } else { await grok.click() }
        const defRow = page.locator("[data-testid=\"composer-picker-row\"][data-row-kind=\"default\"]")
        if (await defRow.count()) await defRow.click()
        await expect(page).toHaveURL(/[?&]cli=grok\b/)
        await expect(page.getByTestId("routing-pill-agent")).toHaveAttribute("data-active-provider", "grok")
        await expect(composer(page)).toHaveValue("")
        await page.goto("/chat?blueprint=cli_agent&cli=claude")
        await expect(composer(page)).toHaveValue("KEEP DRAFT ON CLAUDE")
        expect(inferenceCalls).toBe(0)
      })

      test("explicit Unknown Retry uses health endpoint without picking, handles pending/error, Ready recovery, and Unavailable block", async ({ page }) => {
        let inferenceCalls = 0, healthPosts = 0, phase: "init" | "err" | "broken" | "ok" = "init"
        let releaseSlow: (() => void) | null = null
        await stubBoot(page)
        await page.route("**/v1/chat/completions**", async (r) => { inferenceCalls++; await r.abort() })
        await page.route("**/v1/seats/health**", async (r) => {
          healthPosts++
          const req = JSON.parse(r.request().postData() || "{}")
          const ids = (req.seats || []).map((x: { seat_id: string }) => x.seat_id)
          if (phase === "init") {
            await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ object: "list", results: [], checked: 0, broken: 0 }) })
            return
          }
          if (phase === "err") {
            await new Promise<void>((res) => { releaseSlow = res })
            await r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "health probe timeout" }) })
            return
          }
          const st = phase === "broken" ? "broken" : "ok"
          await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
            object: "list",
            results: ids.map((id: string) => ({ seat_id: id, kind: "remote", state: st, reason: st === "broken" ? "LAN down" : "ok", latency_ms: 5, checked_at: Date.now(), broken: st === "broken" })),
            checked: ids.length, broken: st === "broken" ? ids.length : 0
          }) })
        })
        await page.goto("/chat?blueprint=cli_agent&cli=claude")
        const input = composer(page)
        await expect(input).toBeVisible()
        await input.fill("KEEP DRAFT ON CLAUDE")
        const providers = await openProviderStage(page)
        const lanRetry = providers.locator("[data-testid=\"composer-picker-provider-retry\"][data-provider-id=\"remote:lan\"]")
        await expect(lanRetry).toBeVisible()

        // 1) Pending + single in-flight + error UI; no provider/route/draft change.
        const beforeErr = healthPosts
        phase = "err"
        if (device.hasTouch) { const b = (await lanRetry.boundingBox())!; await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2) }
        else { await lanRetry.click(); await lanRetry.click({ force: true }) }
        await expect(lanRetry).toHaveAttribute("data-retry-state", "pending")
        await expect(lanRetry).toBeDisabled()
        expect(healthPosts - beforeErr).toBe(1)
        releaseSlow?.()
        await expect(providers.getByTestId("composer-picker-retry-error")).toBeVisible()
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        await expect(input).toHaveValue("KEEP DRAFT ON CLAUDE")

        // 2) Unknown -> Unavailable via keyboard Enter on Retry stays blocked on tap/click and Enter.
        phase = "broken"
        await lanRetry.focus()
        await page.keyboard.press("Enter")
        const lanRow = providers.locator("[data-testid=\"composer-picker-row\"][data-row-id=\"remote:lan\"]")
        await expect(lanRow.getByTestId("composer-picker-provider-health")).toHaveAttribute("data-health", "unavailable")
        await expect(lanRow).toHaveAttribute("aria-disabled", "true")
        if (device.hasTouch) { const b = (await lanRow.boundingBox())!; await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2) }
        else { await lanRow.click({ force: true }) }
        await expect(providers).toBeVisible()
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        const filterInput = providers.getByTestId("composer-picker-input")
        await filterInput.fill("LAN rig")
        await filterInput.press("Enter")
        await expect(providers).toBeVisible()
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        await filterInput.fill("")

        // 3) Unknown -> Ready recovery without picking, then separate valid selection picks.
        phase = "ok"
        const lanBRetry = providers.locator("[data-testid=\"composer-picker-provider-retry\"][data-provider-id=\"remote:lan-b\"]")
        await expect(lanBRetry).toBeVisible()
        await lanBRetry.focus()
        await page.keyboard.press("Enter")
        const lanBRow = providers.locator("[data-testid=\"composer-picker-row\"][data-row-id=\"remote:lan-b\"]")
        await expect(lanBRow.getByTestId("composer-picker-provider-health")).toHaveAttribute("data-health", "ready")
        await expect(page).toHaveURL(/[?&]cli=claude\b/)
        await expect(input).toHaveValue("KEEP DRAFT ON CLAUDE")
        if (device.hasTouch) { const b = (await lanBRow.boundingBox())!; await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2) } else { await lanBRow.click() }
        const defRow = page.locator("[data-testid=\"composer-picker-row\"][data-row-kind=\"default\"]")
        if (await defRow.count()) await defRow.click()
        await expect(page).toHaveURL(/[?&]remote=lan-b\b/)
        expect(inferenceCalls).toBe(0)
      })
    })
  }
})

/**
 * #2690 - 390px phone regression for discoverable Mobile opt-in, accessible
 * picker open/dismiss, and draft + provider preservation.
 *
 * Exercises the real /chat page with synthetic route fixtures (no live model
 * requests and no /v1/startup-access/ dependency).
 */
import { test, expect, type Page } from "@playwright/test"

const PROFILE_ROWS = {
  object: "list",
  profiles: [
    {
      id: "alpha",
      object: "llm_profile",
      source: "config",
      namespace: "api",
      model_type: "chat",
      owned_by: "openai",
      name: "Alpha chat",
      health: { state: "ok" },
      enabled: true,
    },
  ],
  default_llm_profile: "alpha",
}

const CLI_AGENTS = {
  clis: ["claude"],
  installed: ["claude"],
  configured: ["claude"],
  list_models: {
    claude: ["claude-sonnet-4-6"],
  },
}

const SYNTHETIC_REMOTES = {
  object: "list",
  configured: [
    {
      id: "lan",
      kind: "hermes",
      title: "LAN rig",
      source: "config",
      configured: true,
      usable: true,
      capabilities: { agents: true, sessions: true },
      agents: [],
    },
    {
      id: "lan-b",
      kind: "hermes",
      title: "LAN rig B",
      source: "config",
      configured: true,
      usable: true,
      capabilities: { agents: true, sessions: true },
      agents: [],
    },
  ],
  kinds: [{ id: "hermes", label: "Hermes" }],
}

const EMPTY_LIST = { object: "list", data: [] }

async function stubSyntheticBoot(page: Page) {
  await page.addInitScript(() => {
    localStorage.removeItem("swarm_composer_show_provider_tiers")
    localStorage.removeItem("swarm_composer_show_provider")
    localStorage.setItem("swarm_role_agent_tip_dismissed", "1")
    localStorage.setItem("swarm_default_llm_tip_dismissed", "1")
    localStorage.setItem("swarm_host_cli_tip_dismissed", "1")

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
          this.onopen?.(new Event("open"))
        })
      }
      send() {}
      close(code = 1000) {
        this.readyState = MockWebSocket.CLOSED
        this.onclose?.(new CloseEvent("close", { code }))
      }
    }
    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      writable: true,
      value: MockWebSocket,
    })
  })

  await page.route("**/v1/blueprints**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(EMPTY_LIST) }),
  )
  await page.route("**/v1/models**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(EMPTY_LIST) }),
  )
  await page.route("**/v1/preferences**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ object: "preferences", values: {} }),
    }),
  )
  await page.route("**/v1/cli-agents**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CLI_AGENTS) }),
  )
  await page.route("**/v1/llm-profiles**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(PROFILE_ROWS) }),
  )
  await page.route("**/v1/remotes**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(SYNTHETIC_REMOTES) }),
  )
  await page.route("**/v1/teams**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(EMPTY_LIST) }),
  )
  await page.route("**/chat/thread**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ agent_id: "lan", conversation_id: null, messages: [] }),
    }),
  )
}

test.describe("390px mobile provider picker opt-in (#2690)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test("hides picker by default, enables Mobile opt-in from composer + menu, opens/dismisses with accessible label, and keeps draft", async ({
    page,
  }) => {
    await stubSyntheticBoot(page)
    await page.goto("/chat?remote=lan")

    const input = page.getByRole("textbox", { name: "Chat message" })
    await expect(input).toBeVisible()
    await input.fill("KEEP THIS 390PX DRAFT")

    // 1. Default-hidden below 640px
    const pill = page.getByTestId("routing-pill-agent")
    await expect(pill).toHaveCount(0)

    // 2. Discoverable Mobile opt-in via composer + menu
    const plusButton = page.locator(".os-composer__plus button").first()
    await expect(plusButton).toBeVisible()
    await plusButton.click()

    const optIn = page.getByRole("menuitem", { name: "Show provider picker" })
    await expect(optIn).toBeVisible()
    await optIn.click()

    // 3. Picker pill mounts with accessible label inside 390px viewport
    await expect(pill).toBeVisible()
    await expect(pill).toHaveAccessibleName(/LAN rig.*Remote/i)
    const pillBox = await pill.boundingBox()
    expect(pillBox).not.toBeNull()
    expect(pillBox!.x).toBeGreaterThanOrEqual(0)
    expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(390)

    // 4. Open picker dialog, verify accessible dialog role & 390px bounds, then dismiss via Escape
    await pill.click()
    const dialog = page.getByRole("dialog", { name: /Provider picker|options/i })
    await expect(dialog).toBeVisible()
    await expect(pill).toHaveAttribute("aria-expanded", "true")

    const dialogBox = await dialog.boundingBox()
    expect(dialogBox).not.toBeNull()
    expect(dialogBox!.x).toBeGreaterThanOrEqual(0)
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(390)

    const back = page.getByTestId("composer-picker-breadcrumb-back")
    if (await back.count()) {
      await back.click()
    }
    await expect(dialog).toHaveAttribute("data-stage", "providers")
    await expect(dialog).toHaveAccessibleName("Provider picker")

    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await expect(pill).toHaveAttribute("aria-expanded", "false")

    // 5. Draft and selected provider remain intact
    await expect(page).toHaveURL(/[?&]remote=lan\b/)
    await expect(input).toHaveValue("KEEP THIS 390PX DRAFT")
  })
})

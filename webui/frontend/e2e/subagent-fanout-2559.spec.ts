/**
 * #2559 — REAL /chat route, SPA mux frames, stub lifecycle, reload.
 *
 *   PLAYWRIGHT_SKIP_WEB_SERVER=1 PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> \
 *     npx playwright test e2e/subagent-fanout-2559.spec.ts
 */
import { test, expect } from '@playwright/test'
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  FANOUT_AGENT,
  FANOUT_PARENT_FOLLOW_UP,
  createFanOutStore,
  installFanOutStub,
} from './helpers/mockFanOut2559'

const OUT = process.env.CAPTURE_OUT || '/opt/cursor/artifacts/screenshots'
const VIDEO_DIR = process.env.CAPTURE_VIDEO || '/opt/cursor/artifacts/videos'
const FAN_OUT_PROMPT =
  'Fan out three subagents in parallel now, no questions: Research — list 3 benefits of SQLite; Critique — list 3 risks; Summary — write a one-paragraph recommendation.'

test.use({
  video: { mode: 'on', size: { width: 1280, height: 720 } },
})

async function sendFanOut(page: import('@playwright/test').Page) {
  const composer = page.getByRole('textbox', { name: 'Chat message' })
  await expect(composer).toBeEnabled()
  await composer.fill(FAN_OUT_PROMPT)
  await composer.press('Enter')
}

async function expectStartedBeforeFinish(page: import('@playwright/test').Page) {
  const started = page.getByTestId('subagent-lifecycle-text').filter({
    hasText: 'Research, Critique and Summary started working',
  })
  await expect(started).toBeVisible()
  await expect(page.getByTestId('subagent-lifecycle-line').filter({ hasText: /finished/ })).toHaveCount(0, {
    timeout: 200,
  })
}

async function expectOneGroupedFinished(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('subagent-lifecycle-line').filter({ hasText: /finished/ })).toHaveCount(1)
  await expect(
    page.getByTestId('subagent-lifecycle-line').filter({
      hasText: /Research.*Critique.*Summary finished|Critique.*Summary.*Research finished|Research, Critique and Summary finished/,
    }),
  ).toBeVisible()
}

async function expectFollowUp(page: import('@playwright/test').Page) {
  await expect(page.getByText(FANOUT_PARENT_FOLLOW_UP)).toBeVisible()
  await expectOneGroupedFinished(page)
}

async function revealMobileHeader(page: import('@playwright/test').Page) {
  const log = page.getByRole('log', { name: 'Conversation' })
  await log.evaluate((node) => {
    node.scrollTop = 0
    node.dispatchEvent(new Event('scroll'))
  })
  await expect(page.locator('.os-chat-header')).not.toHaveClass(/os-chat-header--hidden/)
}

async function openSubagentsTab(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('os-navbar-subagents-btn')).toHaveCount(0)
  await revealMobileHeader(page)
  const edit = page.getByTestId('os-navbar-edit-seat-btn')
  await expect(edit).toBeVisible()
  await edit.click()
  const editor = page.getByTestId('os-agent-editor')
  await expect(editor).toBeVisible()
  const tabs = page.getByTestId('agent-editor-tabs')
  if (await tabs.isVisible()) {
    await tabs.getByRole('tab', { name: 'Subagents' }).click()
  } else {
    const section = page.getByLabel('Agent settings section')
    await expect(section).toBeVisible()
    const labels = await section.locator('option').allTextContents()
    expect(labels, 'Subagents must appear in the 320 dropdown').toContain('Subagents')
    await section.selectOption('subagents')
  }
  await expect(editor.getByTestId('subagent-history')).toBeVisible()
}

async function expectDoneThree(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('subagent-history-done')).toContainText('3')
}

async function expectRunView(page: import('@playwright/test').Page) {
  await page.getByTestId('subagent-history-row').first().click()
  const editor = page.getByTestId('os-agent-editor')
  await expect(editor.getByTestId('subagent-run-view')).toBeVisible()
  await expect(editor.getByTestId('subagent-run-view').getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Chat message' })).toHaveCount(1)
}

function copyLatestVideo(testInfo: import('@playwright/test').TestInfo, destName: string) {
  mkdirSync(VIDEO_DIR, { recursive: true })
  let files: string[] = []
  try {
    files = readdirSync(testInfo.outputDir, { recursive: true }).map((name) => String(name))
  } catch {
    return
  }
  const src = files
    .filter((name) => name.endsWith('.webm'))
    .map((name) => resolve(testInfo.outputDir, name))
    .sort()
    .at(-1)
  if (!src) return
  copyFileSync(src, resolve(VIDEO_DIR, destName))
  copyFileSync(src, resolve('/opt/cursor/artifacts', destName))
}

async function bootChat(
  page: import('@playwright/test').Page,
  store = createFanOutStore(),
) {
  await installFanOutStub(page, store)
  await page.goto(`/chat?blueprint=${FANOUT_AGENT}`)
  await expect(page.getByRole('log', { name: 'Conversation' })).toBeVisible()
  return store
}

test.describe('fan-out stub on the real chat page (1280 dark)', () => {
  test.use({
    colorScheme: 'dark',
    viewport: { width: 1280, height: 720 },
  })

  test('mux frames: started mid-run, one finished, reload, Done (3)', async ({
    page,
  }, testInfo) => {
    mkdirSync(OUT, { recursive: true })
    const store = await bootChat(page)
    await sendFanOut(page)

    await expectStartedBeforeFinish(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-1280x720-dark-mid.png'),
      fullPage: true,
    })

    await expectOneGroupedFinished(page)
    await expectFollowUp(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-1280x720-dark-done.png'),
      fullPage: true,
    })

    await page.reload()
    await expect(page.getByRole('log', { name: 'Conversation' })).toBeVisible()
    await expect(
      page.getByTestId('subagent-lifecycle-text').filter({
        hasText: 'Research, Critique and Summary started working',
      }),
    ).toBeVisible()
    await expectOneGroupedFinished(page)
    expect(store.messages.some((row) => row.kind === 'subagent_lifecycle')).toBe(true)

    await openSubagentsTab(page)
    await expectDoneThree(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-1280x720-dark-list.png'),
      fullPage: true,
    })

    await expectRunView(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-1280x720-dark-run.png'),
      fullPage: true,
    })

    copyLatestVideo(testInfo, 'fanout-e2e-2559.webm')
  })
})

test.describe('fan-out stub on the real chat page (320 dark)', () => {
  test.use({
    colorScheme: 'dark',
    viewport: { width: 320, height: 537 },
  })

  test('Edit Agent is tappable and Subagents is in the dropdown', async ({ page }) => {
    test.setTimeout(45_000)
    mkdirSync(OUT, { recursive: true })
    await bootChat(page)
    const edit = page.getByTestId('os-navbar-edit-seat-btn')
    await expect(edit).toBeVisible()
    const box = await edit.boundingBox()
    expect(box, 'Edit Agent must have a tap target at 320x537').toBeTruthy()
    expect((box?.width || 0) > 0 && (box?.height || 0) > 0).toBe(true)
    await sendFanOut(page)
    await expectStartedBeforeFinish(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-320x537-dark-mid.png'),
      fullPage: true,
    })
    await expectFollowUp(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-320x537-dark-done.png'),
      fullPage: true,
    })
    await page.reload()
    await expectOneGroupedFinished(page)
    await openSubagentsTab(page)
    await expectDoneThree(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-320x537-dark-list.png'),
      fullPage: true,
    })
    await expectRunView(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-320x537-dark-run.png'),
      fullPage: true,
    })
  })
})

test.describe('fan-out stub on the real chat page (1280 light)', () => {
  test.use({
    colorScheme: 'light',
    viewport: { width: 1280, height: 720 },
  })

  test('light: grouped finished plus parent follow-up', async ({ page }) => {
    mkdirSync(OUT, { recursive: true })
    await bootChat(page)
    await sendFanOut(page)
    await expectFollowUp(page)
    await page.screenshot({
      path: resolve(OUT, 'fanout-e2e-1280x720-light-done.png'),
      fullPage: true,
    })
  })
})

import { expect, test } from '@playwright/test'
import { installMockInference, mockInferenceState, MOCK_FAST_REPLY } from './helpers/mockInference'

test('quota controls preserve the draft and fetch the bound conversation', async ({ page }) => {
  // A static preview otherwise serves the SPA HTML for unknown API paths.
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/chat' || path.startsWith('/assets/')) return route.continue()
    return route.fulfill({ json: {} })
  })
  await installMockInference(page, { delayMs: 0, reply: MOCK_FAST_REPLY })
  const limits = {
    providers: [],
    session_limit: { max_tokens: 25, max_context_percent: null, max_usd: null, soft_warning_ratio: 0.75 },
  }
  const sessions: string[] = []
  await page.route('**/v1/usage/summary/**', route => {
    sessions.push(new URL(route.request().url()).searchParams.get('session_id') || '')
    return route.fulfill({ json: { ...limits, session: { tokens: 26 }, storage: 'shared_local' } })
  })
  await page.route('**/v1/usage/limits/**', route => route.fulfill({ json: limits }))
  await page.goto('/chat')
  const composer = page.getByRole('textbox', { name: 'Chat message' })
  await expect(composer).toBeEnabled()
  await expect(page.getByTestId('quota-blocked-banner')).toBeVisible()
  expect(sessions.some(s => s.length > 0)).toBeTruthy()

  await page.evaluate(() => {
    const closed = document.createElement('dialog')
    closed.setAttribute('aria-modal', 'true')
    closed.setAttribute('role', 'dialog')
    document.body.appendChild(closed)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })
  await page.keyboard.press('x')
  await expect(composer).toHaveValue('x')
  const button = page.getByTestId('quota-banner-open-settings')
  await button.focus()
  await page.keyboard.press('a')
  await expect(composer).toHaveValue('x')
  await page.keyboard.press('Space')
  await expect(page.getByTestId('settings-usage-quotas-pane')).toBeVisible()
  await expect(page.getByTestId('usage-storage')).toContainText('estimates')
  await expect(page.getByTestId('usage-session-max-tokens')).toHaveValue('25')
  await expect(composer).toHaveValue('x')
  expect((await mockInferenceState(page)).lastPrompt).toBeFalsy()
})

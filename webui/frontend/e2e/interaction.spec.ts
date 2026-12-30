import { test, expect } from '@playwright/test'

// A fresh browser follows the OS until the user chooses an explicit theme.
// Check the rendered theme and the saved preference separately.
test('theme follows the system and persists manual changes without JS errors', async ({ page }) => {
  const jsErrors: string[] = []
  page.on('pageerror', (e) => jsErrors.push(e.message))
  const root = page.locator('[data-theme]').first()
  const toggle = page.getByRole('button', { name: /^Switch to (light|dark) theme$/ })
  const preference = page.getByRole('combobox', { name: 'Theme', exact: true })
  const storedTheme = () => page.evaluate(() => localStorage.getItem('swarm_theme'))

  // The static preview has no thread API. Dismiss its recovery dialog as
  // a user would, even if hydration fails between the two theme changes.
  const diagnostics = page.getByTestId('generations-panel')
  await page.addLocatorHandler(diagnostics, async () => {
    await diagnostics.getByRole('button', { name: 'Close generations panel' }).click()
  })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/chat')
  await expect(page.getByRole('textbox', { name: 'Chat message' })).toBeVisible()
  await expect(root).toHaveAttribute('data-theme', 'light')
  await expect(toggle).toHaveCount(0)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveAttribute('data-theme', 'dark')
  await page.goto('/chat?settings=general')
  await expect(preference).toHaveValue('system')
  await preference.selectOption('dark')
  await expect.poll(storedTheme).toBe('dark')

  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/chat')
  await expect(root).toHaveAttribute('data-theme', 'dark')
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toHaveText(/Light|Dark/)
  for (const theme of ['light', 'dark']) {
    await toggle.click()
    await expect(root).toHaveAttribute('data-theme', theme)
    await expect.poll(storedTheme).toBe(theme)
  }
  await page.goto('/chat?settings=general')
  await preference.selectOption('system')
  await expect.poll(storedTheme).toBe('system')
  await expect(root).toHaveAttribute('data-theme', 'light')
  await expect(jsErrors).toEqual([])
})

test('stored theme preference is restored on reload', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('swarm_theme', 'light'))
  // Bare `/` renders the passive provider overview; `/chat` mounts ChatHeader with ThemeToggle.
  await page.goto('/chat')

  const root = page.locator('[data-theme]').first()
  await expect(root).toHaveAttribute('data-theme', 'light')
})

test('stored system theme preference resolves to light or dark on reload', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('swarm_theme', 'system'))
  // Bare `/` renders the passive provider overview; `/chat` mounts ChatHeader with ThemeToggle.
  await page.goto('/chat')

  const root = page.locator('[data-theme]').first()
  const theme = await root.getAttribute('data-theme')
  expect(['light', 'dark']).toContain(theme)
  expect(theme).not.toBe('system')
})

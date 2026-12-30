/**
 * Dark-mode visual proof for the agent-config effort control (REQ-866).
 *
 * Effort has no composer surface any more, so agent config is the only place an
 * operator can set it — an aesthetic claim about what a real browser paints in a
 * right-side sheet. This spec measures rather than eyeballs: it asserts the
 * control is visible, that its LABEL is visible text (so it is never colour-only
 * or an unlabelled icon), that the discovered efforts are the options offered, and
 * that the select is keyboard-focusable.
 *
 * Writes `docs/screenshots/effort-agent-config-dark.png` and copies it into
 * ARTIFACTS_DIR when that is set.
 */
import { test, expect } from '@playwright/test'
import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactsDir } from './helpers/artifacts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOCS_DIR = path.join(REPO_ROOT, 'docs', 'screenshots')
const FILE = 'effort-agent-config-dark.png'

test.describe('agent-config effort control', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test('paints a labelled effort control in dark mode', async ({ page }) => {
    const dest = path.join(DOCS_DIR, FILE)
    mkdirSync(DOCS_DIR, { recursive: true })

    await page.goto('/__proof__/effort-agent-config?theme=dark')
    await expect(page.getByTestId('effort-agent-config-proof')).toBeVisible()
    await expect(page.getByTestId('proof-url-effort')).toContainText('/__proof__/effort-agent-config')

    const pane = page.getByTestId('agent-config-sidepane')
    await expect(pane).toBeVisible()

    const control = page.getByLabel('Effort')
    await expect(control).toBeVisible()
    await expect(control).toHaveValue('medium')
    await expect(control.locator('option')).toHaveText(['low', 'medium', 'high'])

    // The label is visible text, so the control is named without relying on
    // colour, and the control itself takes keyboard focus.
    await expect(pane.getByText('Effort', { exact: true })).toBeVisible()
    await control.focus()
    await expect(control).toBeFocused()

    // Dark mode is the theme under test, not a preference left over.
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

    await page.screenshot({ path: dest, fullPage: true })
    copyFileSync(dest, path.join(artifactsDir(), FILE))
  })
})
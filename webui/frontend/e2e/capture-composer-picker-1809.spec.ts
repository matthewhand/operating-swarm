/**
 * Composer provider picker — visual proof.
 *
 * Mounts the LIVE `ComposerPickerDialog` over a payload shaped like the real
 * `/v1/llm-profiles/` one (which mixes connected CLIs and remotes in alongside
 * the API profiles), and captures one frame per success criterion. Dark mode is
 * the preferred capture and is taken first.
 *
 * Every shot asserts something load-bearing about the painted DOM, so this spec
 * fails if the picker regresses rather than merely writing a picture of whatever
 * it happened to render.
 */
import { test, expect, type Page } from '@playwright/test'
import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactsDir } from './helpers/artifacts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOCS_DIR = path.join(REPO_ROOT, 'docs', 'screenshots')
const PROOF_PATH = '/__proof__/composer-picker-1809'

async function openView(page: Page, view: string, theme: 'dark' | 'light') {
  await page.goto(`${PROOF_PATH}?theme=${theme}&view=${view}`)
  await expect(page.getByTestId('composer-picker-1809-proof')).toBeVisible()
  await expect(page.getByTestId('composer-picker')).toBeVisible()
  await expect(page.getByTestId('proof-url-1809')).toContainText(`view=${view}`)
  return page.getByTestId('composer-picker')
}

async function shoot(page: Page, file: string) {
  const dest = path.join(DOCS_DIR, file)
  mkdirSync(DOCS_DIR, { recursive: true })
  await page.screenshot({ path: dest, fullPage: true })
  copyFileSync(dest, path.join(artifactsDir(), file))
}

test.describe('composer provider picker', () => {
  // Tall enough that the upward-anchored dialog and its full list sit inside the
  // frame. At 900px the picker ran off the bottom edge, so the last provider row
  // was clipped in every shot and read as a rendering fault rather than proof.
  test.use({ viewport: { width: 1280, height: 1500 } })

  test('opens on providers, with the full-list disclosure opt-in and collapsed', async ({
    page,
  }) => {
    for (const theme of ['dark', 'light'] as const) {
      const dialog = await openView(page, 'open', theme)
      // The opening stage is providers, not a flat model mash.
      await expect(dialog).toHaveAttribute('data-stage', 'providers')
      await expect(dialog.getByTestId('composer-picker-disclosure')).toHaveAttribute(
        'aria-expanded',
        'false',
      )
      // A brand row says what it is — the CLI retag, painted.
      await expect(dialog.getByText('Claude CLI')).toBeVisible()
      await expect(dialog.getByText('API gateway')).toBeVisible()
      await shoot(page, `#1809-composer-picker-1-open-${theme}.png`)
    }
  })

  test('the disclosure reveals every provider inline, pickable without descending', async ({
    page,
  }) => {
    const dialog = await openView(page, 'disclosure', 'dark')
    await expect(dialog).toHaveAttribute('data-full-list', 'on')
    // Models and sessions are readable without descending into anything.
    await expect(dialog.getByText('claude-sonnet-4-5')).toBeVisible()
    await expect(dialog.getByText('Refactor the composer picker')).toBeVisible()
    // The providers are still there above them.
    await expect(dialog.getByText('API gateway')).toBeVisible()
    await shoot(page, '#1809-composer-picker-2-disclosure-dark.png')
  })

  test('a model typed at stage 1 keeps the provider that offers it', async ({ page }) => {
    const dialog = await openView(page, 'filtered', 'dark')
    // `o3-mini` lives under the codex CLI, so that provider survives the query.
    await expect(dialog.getByText('Codex CLI')).toBeVisible()
    await expect(dialog).not.toContainText('API gateway')
    await shoot(page, '#1809-composer-picker-3-model-query-dark.png')
  })

  test('a CLI stage 2 splits sessions from models under their own headings', async ({ page }) => {
    const dialog = await openView(page, 'nested', 'dark')
    await expect(dialog).toHaveAttribute('data-stage', 'options')
    await expect(dialog.getByTestId('composer-picker-breadcrumb')).toHaveText('Claude CLI')
    await expect(dialog.getByTestId('composer-picker-group')).toHaveText([
      'Sessions',
      'Models',
    ])
    await shoot(page, '#1809-composer-picker-4-cli-nested-dark.png')
  })

  test('the gateway stage 2 is Profiles only — no CLI or remote rows', async ({ page }) => {
    const dialog = await openView(page, 'api', 'dark')
    await expect(dialog.getByTestId('composer-picker-breadcrumb')).toHaveText('API gateway')
    await expect(dialog.getByTestId('composer-picker-group')).toHaveText(['Profiles'])
    // Declared profiles survive, one humanised from its slug.
    await expect(dialog.getByText('User chat')).toBeVisible()
    await expect(dialog.getByText('Software Dev')).toBeVisible()
    // The CLI and remote rows the payload mixes in must not appear here.
    await expect(dialog).not.toContainText('codex')
    await expect(dialog).not.toContainText('hermes')
    await shoot(page, '#1809-composer-picker-5-api-profiles-dark.png')
  })
})
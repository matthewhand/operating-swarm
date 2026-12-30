import { test, expect } from '@playwright/test'
import path from 'node:path'
import { artifactsDir } from './helpers/artifacts'

const PROOF = '/__proof__/animated-avatar'

const GAGS = [
  'phone',
  'watch',
  'squint',
  'foot-tap',
  'hack',
  'dizzy',
  'yawn',
  'flex',
  'cross',
  'spin',
  'spiral',
] as const

test.describe('avatar gag frames', () => {
  test('each gag, including the meltdown, is on the rail, the header pill and a bubble', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const ARTIFACTS = artifactsDir()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(String(error)))
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return
      const text = msg.text()
      if (/\b40[34]\b/.test(text) || /Failed to load resource/.test(text)) return
      errors.push(text)
    })

    const shots: Array<{ gag: (typeof GAGS)[number]; theme: 'dark' | 'light'; w: number; h: number; stripes?: boolean }> = []
    for (const gag of GAGS) {
      shots.push({ gag, theme: 'dark', w: 1280, h: 720 })
      shots.push({ gag, theme: 'dark', w: 390, h: 844 })
    }
    shots.push({ gag: 'phone', theme: 'light', w: 1280, h: 720, stripes: true })
    for (const gag of GAGS) {
      if (gag === 'phone') continue
      shots.push({ gag, theme: 'light', w: 1280, h: 720 })
    }

    for (const shot of shots) {
      await page.setViewportSize({ width: shot.w, height: shot.h })
      const stripes = shot.stripes ? '&stripes=1' : ''
      await page.goto(`${PROOF}?gag=${shot.gag}&theme=${shot.theme}${stripes}`)
      const root = page.getByTestId('gag-surfaces')
      await expect(root).toBeVisible()
      for (const surface of ['rail', 'header', 'bubble']) {
        const face = root.locator(`[data-surface="${surface}"] svg[data-animated-avatar="sphere"]`)
        await expect(face).toHaveAttribute('data-gag', shot.gag)
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      )
      expect(overflow, `${shot.gag} ${shot.theme} ${shot.w}x${shot.h}`).toBeLessThanOrEqual(1)
      const suffix = shot.stripes ? '-stripes' : ''
      await page.screenshot({
        path: path.join(
          ARTIFACTS,
          `avatar-gag-${shot.gag}-${shot.theme}-${shot.w}x${shot.h}${suffix}.png`,
        ),
      })
      await root.locator('[data-surface="stage"]').screenshot({
        path: path.join(
          ARTIFACTS,
          `avatar-gag-${shot.gag}-${shot.theme}-${shot.w}x${shot.h}${suffix}-stage.png`,
        ),
      })
    }

    expect(errors, errors.join('\n')).toEqual([])
  })
})

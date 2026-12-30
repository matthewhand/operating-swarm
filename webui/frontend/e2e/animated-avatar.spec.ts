import { test, expect } from '@playwright/test'
import path from 'node:path'
import { artifactsDir } from './helpers/artifacts'

const PROOF = '/__proof__/animated-avatar'

test.use({ video: { mode: 'on', size: { width: 1280, height: 720 } } })

function collectPageNoise(page: import('@playwright/test').Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (/\b40[34]\b/.test(text) || /Failed to load resource/.test(text)) return
    errors.push(text)
  })
  return errors
}

test.describe('animated avatar sphere', () => {
  test('hover moves the eyes toward the pointer and leave recentres', async ({ page }) => {
    const errors = collectPageNoise(page)

    await page.goto(`${PROOF}?pose=idle`)
    const tile = page.getByTestId('animated-avatar-hover-tile')
    await expect(tile).toBeVisible()
    const svg = tile.locator('svg[data-animated-avatar]')
    const box = await svg.boundingBox()
    expect(box).toBeTruthy()
    await page.mouse.move(box!.x + box!.width - 2, box!.y + box!.height / 2)
    await expect
      .poll(async () => Number(await svg.getAttribute('data-gaze-yaw')), { timeout: 2000 })
      .toBeGreaterThan(8)
    await page.mouse.move(0, 0)
    await expect
      .poll(async () => Math.abs(Number(await svg.getAttribute('data-gaze-yaw'))), { timeout: 2000 })
      .toBeLessThan(2)
    expect(errors, errors.join('\n')).toEqual([])
  })

  test('proof frames cover idle, gaze, spin, thinking and failed without overflow', async ({
    page,
  }) => {
    const ARTIFACTS = artifactsDir()
    const errors = collectPageNoise(page)

    const shots: Array<{ pose: string; theme: 'dark' | 'light'; w: number; h: number }> = [
      { pose: 'idle', theme: 'dark', w: 1280, h: 720 },
      { pose: 'idle', theme: 'dark', w: 390, h: 844 },
      { pose: 'gaze-left', theme: 'dark', w: 1280, h: 720 },
      { pose: 'gaze-right', theme: 'dark', w: 1280, h: 720 },
      { pose: 'gaze-up', theme: 'dark', w: 390, h: 844 },
      { pose: 'gaze-down', theme: 'dark', w: 1280, h: 720 },
      { pose: 'mid-spin', theme: 'dark', w: 1280, h: 720 },
      { pose: 'thinking', theme: 'dark', w: 1280, h: 720 },
      { pose: 'failed', theme: 'dark', w: 390, h: 844 },
      { pose: 'idle', theme: 'light', w: 1280, h: 720 },
    ]

    for (const shot of shots) {
      await page.setViewportSize({ width: shot.w, height: shot.h })
      await page.goto(`${PROOF}?pose=${shot.pose}&theme=${shot.theme}`)
      const root = page.getByTestId('animated-avatar-proof')
      await expect(root).toBeVisible()
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflow, `${shot.pose} ${shot.theme} ${shot.w}x${shot.h}`).toBeLessThanOrEqual(0)
      await page.screenshot({
        path: path.join(
          ARTIFACTS,
          `animated-avatar-${shot.pose}-${shot.theme}-${shot.w}x${shot.h}.png`,
        ),
      })
      await page.getByTestId('animated-avatar-hover-tile').screenshot({
        path: path.join(
          ARTIFACTS,
          `animated-avatar-${shot.pose}-${shot.theme}-${shot.w}x${shot.h}-tile.png`,
        ),
      })
    }
    expect(errors, errors.join('\n')).toEqual([])
  })

  test('thirty rail faces stay near 60fps', async ({ page }) => {
    const ARTIFACTS = artifactsDir()
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.goto(`${PROOF}?pose=idle&theme=dark`)
    await expect(page.getByTestId('animated-avatar-perf-rail')).toBeVisible()
    const avgMs = await page.evaluate(async () => {
      const samples: number[] = []
      let last = performance.now()
      for (let i = 0; i < 90; i += 1) {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve())
        })
        const now = performance.now()
        samples.push(now - last)
        last = now
      }
      samples.splice(0, 10)
      return samples.reduce((sum, value) => sum + value, 0) / samples.length
    })
    const note = [
      `30 compact AnimatedAvatar faces on the proof rail`,
      `average rAF interval: ${avgMs.toFixed(2)} ms`,
      `budget: 20 ms (50 fps floor); 16.7 ms is 60 fps`,
      `viewport: 1280x720`,
    ].join('\n')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path.join(ARTIFACTS, 'animated-avatar-perf-30.txt'), `${note}\n`)
    expect(avgMs, note).toBeLessThan(20)
  })

  test('hover plus poke-spin records without console errors', async ({ page }) => {
    const errors = collectPageNoise(page)
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.goto(`${PROOF}?pose=idle&theme=dark`)
    const tile = page.getByTestId('animated-avatar-hover-tile')
    const svg = tile.locator('svg[data-animated-avatar]')
    const box = await svg.boundingBox()
    expect(box).toBeTruthy()
    await page.mouse.move(box!.x + box!.width - 2, box!.y + 4)
    await page.waitForTimeout(300)
    await page.mouse.move(box!.x + 4, box!.y + box!.height - 4)
    await page.waitForTimeout(300)
    await tile.click()
    await page.waitForTimeout(950)
    expect(errors, errors.join('\n')).toEqual([])
  })
})


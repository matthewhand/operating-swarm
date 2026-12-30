import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const url = process.env.ROVER_QA_URL
if (!url) throw new Error('Set ROVER_QA_URL to the built synthetic Rover review route.')
const output = resolve(process.env.ROVER_ARTIFACT_DIR || '../../docs/proofs/rover-avatar')
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 900, height: 760 }, reducedMotion: 'no-preference' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.waitForSelector('.os-rover-sprite')
  await page.waitForFunction(() => [...document.querySelectorAll('.os-rover-avatar img')].every(img => img.complete && img.naturalWidth === 1536 && img.naturalHeight === 2288))
  const active = page.locator('[data-review-active]')
  assert.equal(await active.locator('.os-avatar--active').count(), 0, 'connected idle root must not pulse')
  assert.equal(await active.locator('[data-rover-playing]').getAttribute('data-rover-playing'), 'false')

  const expected = {
    working: { frames: 6, duration: 1200, poster: 1, row: 7, repeat: true },
    thinking: { frames: 6, duration: 1500, poster: 2, row: 8, repeat: true },
    waiting: { frames: 6, duration: 1800, poster: 0, row: 6, repeat: true },
    done: { frames: 5, duration: 800, poster: 0, row: 4, repeat: false },
    failed: { frames: 8, duration: 1200, poster: 3, row: 5, repeat: false },
  }
  const samples = {}
  for (const [state, clip] of Object.entries(expected)) {
    const sprite = page.locator(`section > div > [data-rover-state="${state}"] .os-rover-sprite`).first()
    const result = await sprite.evaluate(async (element, clip) => {
      // A one-shot may have finished while the page and atlas loaded. Restart
      // the actual stylesheet animation before setting its timeline samples.
      element.style.animation = 'none'
      element.getBoundingClientRect()
      element.style.animation = ''
      await new Promise(requestAnimationFrame)
      const animation = element.getAnimations()[0]
      if (!animation) throw new Error('Missing animation for ' + element.parentElement.dataset.roverState)
      animation.pause()
      const width = element.getBoundingClientRect().width
      const positions = []
      for (const time of [0, 100, clip.duration - 1, clip.duration, clip.duration + 1, clip.duration * 2 + 1]) {
        animation.currentTime = time
        await new Promise(requestAnimationFrame)
        const css = getComputedStyle(element)
        positions.push({ time, column: -parseFloat(css.backgroundPositionX) / width, row: -parseFloat(css.backgroundPositionY) / element.getBoundingClientRect().height })
      }
      animation.play()
      return positions
    }, clip)
    for (const sample of result) {
      const expectedColumn = !clip.repeat && sample.time >= clip.duration
        ? clip.poster : Math.floor((sample.time % clip.duration) / clip.duration * clip.frames)
      assert(Math.abs(sample.column - expectedColumn) < 0.001, state + ' wrong/frozen/sliding frame at ' + sample.time)
      assert.equal(sample.row, clip.row, state + ' wrong atlas row')
    }
    if (state === 'done' || state === 'failed') assert(Math.abs(result.at(-1).column - clip.poster) < 0.001)
    samples[state] = result
  }

  await page.getByRole('button', { name: 'working', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-review-active] [data-rover-state]')?.dataset.roverState === 'working')
  await page.screenshot({ path: resolve(output, 'desktop.png'), fullPage: true })
  await page.getByRole('button', { name: 'Motion off', exact: true }).click()
  assert.equal(await active.locator('[data-rover-animated]').getAttribute('data-rover-animated'), 'false')
  assert.equal(await active.locator('.os-avatar--active').count(), 0)
  assert.equal(await active.locator('[role="img"]').getAttribute('aria-label'), 'Review agent: Working')
  await page.getByRole('button', { name: 'Motion on', exact: true }).click()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reduced = await active.locator('.os-rover-sprite').evaluate(element => getComputedStyle(element).animationName)
  assert.equal(reduced, 'none')
  assert.equal(await active.locator('.avatar').evaluate(element => getComputedStyle(element).animationName), 'none')
  await page.screenshot({ path: resolve(output, 'reduced-motion.png'), fullPage: true })
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  await page.getByText('Existing theme settings', { exact: true }).click()
  await page.getByRole('checkbox', { name: 'Rover', exact: true }).check()
  await page.getByRole('radio', { name: 'Rover (default)', exact: true }).check()
  assert.equal(await page.evaluate(() => localStorage.getItem('swarm_avatar_theme_default')), 'rover')
  await page.reload()
  await page.getByText('Existing theme settings', { exact: true }).click()
  assert.equal(await page.getByRole('radio', { name: 'Rover (default)', exact: true }).isChecked(), true)
  await page.getByText('Existing theme settings', { exact: true }).click()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: resolve(output, 'narrow.png'), fullPage: true })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'narrow page overflows')
  await page.evaluate(() => {
    const spacer = document.createElement('div')
    spacer.id = 'qa-scroll-spacer'
    spacer.style.height = '1200px'
    document.body.append(spacer)
    scrollTo(0, document.body.scrollHeight)
  })
  await page.waitForFunction(() => document.querySelector('section [data-rover-state="working"]')?.dataset.roverPlaying === 'false')
  assert(await page.locator('section [data-rover-state="working"]').first().evaluate(element => element.getBoundingClientRect().bottom <= 0), 'pause target must be above viewport')
  const offscreen = await page.locator('section [data-rover-state="working"]').first().getAttribute('data-rover-playing')
  assert.equal(offscreen, 'false')
  await page.evaluate(() => { document.getElementById('qa-scroll-spacer')?.remove(); scrollTo(0, 0) })
  await page.waitForFunction(() => document.querySelector('section [data-rover-state="working"]')?.dataset.roverPlaying === 'true')
  await page.setViewportSize({ width: 900, height: 760 })
  await page.getByRole('button', { name: 'working', exact: true }).click()
  await mkdir(resolve(output, 'frames'), { recursive: true })
  for (let index = 0; index < 32; index++) {
    if (index === 18) await page.getByRole('button', { name: 'Motion off', exact: true }).click()
    if (index === 25) await page.getByRole('button', { name: 'idle', exact: true }).click()
    await page.screenshot({ path: resolve(output, 'frames', String(index).padStart(3, '0') + '.png') })
    await page.waitForTimeout(100)
  }
  assert.deepEqual(errors, [])
  await writeFile(resolve(output, 'browser-result.json'), JSON.stringify({
    synthetic: true, viewport: [900, 760], narrowViewport: [390, 844],
    samples, reducedMotionAnimation: reduced, offscreen, themeReload: 'rover',
    errors, verdict: 'PASS'
  }, null, 2) + '\n')
  console.log('PASS: actual built sprite boundaries, reduced motion, offscreen pause, persisted default, narrow layout, and no browser errors.')
  await context.close()
} finally {
  await browser.close()
}

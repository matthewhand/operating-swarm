import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { SPRITE_AVATAR_THEME_IDS } from '../src/lib/spriteAvatar.ts'

const url = process.env.SPRITE_QA_URL
if (!url) throw new Error('Set SPRITE_QA_URL to the built synthetic sprite review route.')
const output = resolve(process.env.SPRITE_ARTIFACT_DIR || '../../docs/proofs/sprite-avatars')
await mkdir(output, { recursive: true })
const metadata = {}
for (const id of SPRITE_AVATAR_THEME_IDS) {
  metadata[id] = JSON.parse(await readFile(resolve('src/assets', id, id + '-clips.json'), 'utf8'))
}
const browser = await chromium.launch({ headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1000, height: 850 }, reducedMotion: 'no-preference' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.waitForSelector('.os-avatar-sprite')
  await page.waitForFunction(() => [...document.querySelectorAll('.os-sprite-avatar img')].every(img => img.complete && img.naturalWidth === 1536 && img.naturalHeight === 2288))
  const active = page.locator('[data-review-active]')
  const samples = {}
  for (const id of SPRITE_AVATAR_THEME_IDS) {
    samples[id] = {}
    for (const [state, data] of Object.entries(metadata[id].clips)) {
      const sprite = page.locator(`[data-family-gallery="${id}"] [data-sprite-state="${state}"] .os-avatar-sprite`)
      if (state === 'idle') {
        assert.equal(await sprite.evaluate(element => getComputedStyle(element).animationName), 'none')
        continue
      }
      const clip = { ...data, duration: data.duration * 1000 }
      const positions = await sprite.evaluate(async (element, clip) => {
        element.style.animation = 'none'
        element.getBoundingClientRect()
        element.style.animation = ''
        await new Promise(requestAnimationFrame)
        const animation = element.getAnimations()[0]
        if (!animation) throw new Error('Missing state animation')
        animation.pause()
        const bounds = element.getBoundingClientRect()
        const positions = []
        for (const time of [0, clip.duration / 2, clip.duration - 1, clip.duration, clip.duration + 1, clip.duration * 2 + 1]) {
          animation.currentTime = time
          await new Promise(requestAnimationFrame)
          const style = getComputedStyle(element)
          positions.push({ time, column: -parseFloat(style.backgroundPositionX) / bounds.width, row: -parseFloat(style.backgroundPositionY) / bounds.height })
        }
        animation.play()
        return positions
      }, clip)
      for (const sample of positions) {
        const column = !clip.repeat && sample.time >= clip.duration ? clip.poster : Math.floor((sample.time % clip.duration) / clip.duration * clip.frames)
        assert(Math.abs(sample.column - column) < 0.001, id + '/' + state + ' incorrect/frozen/sliding frame')
        assert.equal(sample.row, clip.row)
      }
      samples[id][state] = positions
    }

    await page.getByRole('button', { name: metadata[id].name, exact: true }).click()
    await page.getByRole('button', { name: 'idle', exact: true }).click()
    assert.equal(await active.locator('[data-sprite-family]').getAttribute('data-sprite-family'), id)
    assert.equal(await active.locator('[data-sprite-playing]').getAttribute('data-sprite-playing'), 'false')
    assert.equal(await active.locator('.os-avatar--active').count(), 0)
    await page.getByRole('button', { name: 'working', exact: true }).click()
    assert.equal(await active.locator('[data-sprite-state]').getAttribute('data-sprite-state'), 'working')
    await page.getByRole('button', { name: 'Motion off', exact: true }).click()
    assert.equal(await active.locator('[data-sprite-animated]').getAttribute('data-sprite-animated'), 'false')
    const poster = await active.locator('.os-avatar-sprite').evaluate(element => -parseFloat(getComputedStyle(element).backgroundPositionX) / element.getBoundingClientRect().width)
    assert(Math.abs(poster - metadata[id].clips.working.poster) < 0.001)
    await page.getByRole('button', { name: 'Motion on', exact: true }).click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.equal(await active.locator('.os-avatar-sprite').evaluate(element => getComputedStyle(element).animationName), 'none')
    assert.equal(await active.locator('.avatar').evaluate(element => getComputedStyle(element).animationName), 'none')
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    await page.getByText('Existing theme settings', { exact: true }).click()
    const checkbox = page.getByRole('checkbox', { name: metadata[id].name, exact: true })
    if (!await checkbox.isChecked()) await checkbox.check()
    await page.getByRole('radio', { name: metadata[id].name + ' (default)', exact: true }).check()
    assert.equal(await page.evaluate(() => localStorage.getItem('swarm_avatar_theme_default')), id)
    await page.reload()
    await page.getByText('Existing theme settings', { exact: true }).click()
    assert(await page.getByRole('radio', { name: metadata[id].name + ' (default)', exact: true }).isChecked())
    await page.getByText('Existing theme settings', { exact: true }).click()
  }

  const recoveredAssets = []
  for (const id of SPRITE_AVATAR_THEME_IDS) {
    const failureContext = await browser.newContext({ viewport: { width: 1000, height: 850 } })
    const failurePage = await failureContext.newPage()
    const baseName = metadata[id].atlas.file.replace('.png', '')
    const failAtlas = route => {
      const file = new URL(route.request().url()).pathname.split('/').at(-1)
      return file.startsWith(baseName + '-') && file.endsWith('.png') ? route.abort() : route.continue()
    }
    await failurePage.route('**/*.png', failAtlas)
    await failurePage.goto(url)
    await failurePage.getByRole('button', { name: metadata[id].name, exact: true }).click()
    const failedHost = failurePage.locator('[data-review-active]')
    await failedHost.locator('[data-sprite-fallback]').waitFor()
    assert.equal(await failedHost.locator('[data-sprite-family]').getAttribute('data-sprite-family'), id)
    assert.equal(await failedHost.locator('[role="img"]').getAttribute('aria-label'), 'Review agent: Idle')
    const alternate = SPRITE_AVATAR_THEME_IDS.find(value => value !== id)
    if (alternate) {
      await failurePage.getByRole('button', { name: metadata[alternate].name, exact: true }).click()
      await failurePage.waitForFunction(() => document.querySelector('[data-review-active] img')?.naturalWidth === 1536)
      assert.equal(await failedHost.locator('[data-sprite-fallback]').count(), 0)
      await failurePage.unroute('**/*.png', failAtlas)
      await failurePage.getByRole('button', { name: metadata[id].name, exact: true }).click()
      await failurePage.waitForFunction(() => document.querySelector('[data-review-active] img')?.naturalWidth === 1536)
      assert.equal(await failedHost.locator('[data-sprite-fallback]').count(), 0)
    }
    recoveredAssets.push(id)
    await failureContext.close()
  }

  await page.screenshot({ path: resolve(output, 'desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: resolve(output, 'narrow.png'), fullPage: true })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'narrow overflow')
  const offscreenTarget = page.locator('[data-family-gallery="rover"] [data-sprite-state="working"]')
  await page.evaluate(() => {
    const spacer = document.createElement('div'); spacer.id = 'qa-spacer'; spacer.style.height = '1600px'; document.body.append(spacer)
    scrollTo(0, document.body.scrollHeight)
  })
  await page.waitForFunction(() => document.querySelector('[data-family-gallery="rover"] [data-sprite-state="working"]')?.dataset.spritePlaying === 'false')
  assert(await offscreenTarget.evaluate(element => element.getBoundingClientRect().bottom <= 0))
  await page.evaluate(() => { document.getElementById('qa-spacer')?.remove(); scrollTo(0, 0) })
  await page.waitForFunction(() => document.querySelector('[data-family-gallery="rover"] [data-sprite-state="working"]')?.dataset.spritePlaying === 'true')

  await page.setViewportSize({ width: 1000, height: 850 })
  await mkdir(resolve(output, 'frames'), { recursive: true })
  let frame = 0
  for (const id of SPRITE_AVATAR_THEME_IDS) {
    await page.getByRole('button', { name: metadata[id].name, exact: true }).click()
    await page.getByRole('button', { name: 'working', exact: true }).click()
    await active.scrollIntoViewIfNeeded()
    for (let index = 0; index < 18; index++) {
      if (index === 10) await page.getByRole('button', { name: 'Motion off', exact: true }).click()
      if (index === 14) await page.getByRole('button', { name: 'Motion on', exact: true }).click()
      await page.screenshot({ path: resolve(output, 'frames', String(frame++).padStart(3, '0') + '.png') })
      await page.waitForTimeout(100)
    }
  }
  assert.deepEqual(errors, [])
  await writeFile(resolve(output, 'browser-result.json'), JSON.stringify({
    synthetic: true, families: SPRITE_AVATAR_THEME_IDS, viewport: [1000, 850], narrowViewport: [390, 844],
    samples, recoveredAssets, reducedMotion: 'none', offscreen: 'paused', defaultReload: 'all families', errors, verdict: 'PASS'
  }, null, 2) + '\n')
  console.log('PASS: all sprite families, exact timelines/posters, reduced motion, offscreen, defaults, narrow layout and browser errors.')
  await context.close()
} finally { await browser.close() }

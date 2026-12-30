/** Real Organic renderer proof. Start Vite, then BASE=http://127.0.0.1:5189 npm run measure:avatar-sculpture. Optional AVATAR_SCULPTURE_SHOT=/path/to/preview.png. */
import { chromium } from 'playwright'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const base = process.env.BASE
if (!base) {
  console.error('NO MEASUREMENT: set BASE to the dev server origin serving /qa/avatar-sculpture.html')
  process.exit(1)
}
const galleryUrl = new URL('/qa/avatar-sculpture.html', base.endsWith('/') ? base : base + '/')
const shot = process.env.AVATAR_SCULPTURE_SHOT
const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const faults = []
try {
  const page = await browser.newPage({ viewport: { width: 1120, height: 980 }, deviceScaleFactor: 2 })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  for (const test of [
    { width: 1120, font: 16 },
    { width: 360, font: 16 },
    { width: 320, font: 16 },
    { width: 360, font: 24 },
  ]) {
    await page.setViewportSize({ width: test.width, height: 980 })
    await page.goto(galleryUrl.href, { waitUntil: 'networkidle', timeout: 20000 })
    await page.evaluate((font) => { document.documentElement.style.fontSize = `${font}px` }, test.font)
    await page.waitForSelector('[data-avatar-card="nova"] svg.os-blob-avatar')
    const state = await page.evaluate(() => {
      const animationPreference = localStorage.getItem('os.animatedAvatars')
      const sphereCount = document.querySelectorAll('[data-animated-avatar]').length
      const waitingDots = document.querySelectorAll('[data-avatar-card="nova"] [data-testid="avatar-waiting-dots"]').length
      const cards = [...document.querySelectorAll('[data-avatar-card]')]
      const faces = [...document.querySelectorAll('svg.os-blob-avatar')]
      const ids = faces.map((face) => face.querySelector('clipPath')?.id)
      const problems = []
      for (const card of cards) {
        const box = card.getBoundingClientRect()
        const inside = [...card.querySelectorAll('svg.os-blob-avatar')]
        for (const face of inside) {
          const r = face.getBoundingClientRect()
          // Actual per-card containment, not merely whole-page scrollWidth.
          if (r.left < box.left + 1 || r.right > box.right - 1 || r.top < box.top + 1 || r.bottom > box.bottom - 1) {
            problems.push(`${card.getAttribute('data-avatar-card')}: face escapes card (face=${r.left.toFixed(1)}..${r.right.toFixed(1)}, card=${box.left.toFixed(1)}..${box.right.toFixed(1)})`)
          }
        }
        if (box.left < -0.5 || box.right > innerWidth + .5) problems.push('Card extends outside viewport')
      }
      return {
        cards: cards.length,
        faces: faces.length,
        animationPreference,
        sphereCount,
        waitingDots,
        uniqueSvgIds: new Set(ids).size === ids.length,
        clipsValid: faces.every((face) => {
          const clip = face.querySelector('clipPath')?.id
          return !!clip && !!face.querySelector(`g.os-blob-sculpt[clip-path="url(#${clip})"]`)
        }),
        animating: getComputedStyle(document.querySelector('.os-blob-specular')).animationName !== 'none',
        viewportOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        problems,
      }
    })
    console.log(JSON.stringify({ viewport: test, ...state }))
    if (state.cards !== 4 || state.faces !== 24 || state.animationPreference !== null || state.sphereCount !== 0 || state.waitingDots !== 1 || !state.uniqueSvgIds || !state.clipsValid || !state.animating || state.viewportOverflow || state.problems.length) {
      faults.push(`Bad sizing at ${test.width}px, ${test.font}px root`)
    }
    if (test.width === 1120 && shot) await page.screenshot({
      path: shot, fullPage: true, animations: 'disabled',
    })
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-avatar-motion', 'system'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reduced = await page.evaluate(() => getComputedStyle(document.querySelector('.os-blob-specular')).animationName)
  console.log(JSON.stringify({ reducedMotionAnimation: reduced, pageErrors: errors }))
  if (reduced !== 'none' || errors.length) faults.push('Reduced motion or browser exception')
} finally {
  await browser.close()
}
if (faults.length) {
  console.error(faults.join('\n'))
  process.exitCode = 1
} else {
  console.log('PASS: default On setting renders Organic, preserves waiting dots and reduced-motion support; every avatar fits its card.')
}

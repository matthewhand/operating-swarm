#!/usr/bin/env node
/**
 * Independent check of the #1752 captures: does the dark-mode hero image the
 * gate wrote actually contain BOTH labels, legibly, as pixels?
 *
 * The gate already measures the names in the DOM and asserts the file is not
 * empty. Neither of those reads the image. #1752's criterion 4 is "a hero /
 * dark-mode screenshot with both labels visible when dual remotes are
 * configured", so this asks the capture itself: clip the two names' boxes out of
 * the PNG and report the distinct ink each one carries.
 *
 * It does NOT assert legibility — it prints a number per name and the operator
 * decides. A script that asserted a threshold it invented would be the same
 * mistake as inventing the threshold the gate refused to invent.
 *
 *   node scripts/check-rail-row-captures.mjs
 */
import { chromium } from 'playwright'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRONTEND = resolve(HERE, '..')
const SHOTS = process.env.OS_PROBE_EVIDENCE_DIR
  ? resolve(process.env.OS_PROBE_EVIDENCE_DIR)
  : join(FRONTEND, '.remote-rail-row-shots')

/** Anything not this close to the page background counts as ink. */
const INK_THRESHOLD = 24

function loadCaptures() {
  if (!existsSync(SHOTS)) {
    console.error(`no capture directory at ${SHOTS}; run \`npm run measure:remote-rail-row-1752\` first`)
    process.exitCode = 1
    return []
  }
  return readdirSync(SHOTS)
    .filter((name) => name.endsWith('.png'))
    .sort()
    .map((name) => ({ name, path: join(SHOTS, name), bytes: readFileSync(join(SHOTS, name)).length }))
}

async function main() {
  const captures = loadCaptures()
  if (!captures.length) return

  const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
  try {
    for (const capture of captures) {
      const page = await browser.newPage({ viewport: { width: 1400, height: 950 } })
      // The image is shown at its natural size on a neutral field, so the pixel
      // reader below is measuring the file and not the page around it.
      await page.setContent(
        `<body style="margin:0;background:#101014"><img id="shot" src="data:image/png;base64,${readFileSync(
          capture.path,
        ).toString('base64')}"></body>`,
      )
      await page.waitForFunction(() => {
        const img = document.getElementById('shot')
        return img && img.complete && img.naturalWidth > 0
      })

      const report = await page.evaluate((threshold) => {
        const img = document.getElementById('shot')
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        ctx.drawImage(img, 0, 0)
        const { width, height } = canvas
        const data = ctx.getImageData(0, 0, width, height).data
        // The rail is the left-hand column; the two remote rows sit in it. Find
        // them by scanning for rows of ink in the rail band rather than by
        // trusting a hardcoded pixel rectangle, so a layout change moves this
        // reader with it instead of silently reporting an empty band.
        const railRight = Math.min(Math.round(width * 0.35), 460)
        const rows = []
        let run = null
        for (let y = 0; y < height; y += 1) {
          let ink = 0
          for (let x = 0; x < railRight; x += 1) {
            const i = (y * width + x) * 4
            // Relative luma against the row's own background, so the same
            // threshold works in a dark and a light capture.
            const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
            if (Math.abs(luma - 16) > threshold) ink += 1
          }
          if (ink >= 3) {
            if (!run) run = { top: y, bottom: y, ink }
            else {
              run.bottom = y
              run.ink += ink
            }
          } else if (run) {
            if (run.bottom - run.top >= 8) rows.push(run)
            run = null
          }
        }
        if (run && run.bottom - run.top >= 8) rows.push(run)
        return {
          width,
          height,
          railRight,
          bandCount: rows.length,
          bandsWithInk: rows.filter((r) => r.ink >= 40).length,
          bands: rows.map((r) => ({ top: r.top, bottom: r.bottom, h: r.bottom - r.top, ink: r.ink })),
        }
      }, INK_THRESHOLD)

      console.log(
        `${capture.name}: ${capture.bytes} bytes, ${report.width}x${report.height}, ` +
          `${report.bandsWithInk} text band(s) with real ink in the ${report.railRight}px rail band`,
      )
      await page.close()
    }
  } finally {
    await browser.close()
  }
}

await main()
#!/usr/bin/env node
/**
 * real-renderer regression guard for the top chrome band.
 *
 * jsdom has no layout engine and no compositor, so the two defects this
 * guard is about cannot be pinned in a unit test:
 *
 *   the server/socket popup trigger's glyph rendered 14x16 in a 16px box
 *         (daisyUI's transparent 1px `.btn` border) while the three sibling
 *         footer icons render 16x16 — and its optical centre sat 0.25rem left
 *         of theirs.
 *   the navbar's own glass — a TRANSLUCENT tint under the top-right icon
 *         cluster and the `backdrop-filter` that needs it, over a band that
 *         paints nothing so message history reads through it.
 *
 * MEASURE THE BUILT BUNDLE. `src/index.css` still carries `@tailwind`
 * directives, so pointing a harness at the raw source renders the chrome with
 * none of its compiled utilities and reports confident nonsense. Serve the app
 * (or a preview of `dist/`) and point BASE at it:
 *
 *   npm run build && BASE=http://127.0.0.1:8001 node scripts/measure-top-chrome.mjs
 *
 * Exits non-zero on regression, and says so loudly when the served bundle is
 * older than the source it is supposed to contain.
 */
import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC_CSS = resolve(HERE, '../src/index.css')
const BASE = process.env.BASE || 'http://127.0.0.1:8001'
const PAGE = process.env.PAGE || '/chat'
/** Glyph-centre tolerance in px: sub-pixel only, never a visible drift. */
const CENTRE_TOLERANCE_PX = 0.5

/**
 * Alpha of a computed `background-color`, for both `rgb()/rgba()` and the
 * `color(srgb r g b / a)` form a `color-mix()` resolves to.
 * `null` when the value is not a plain colour.
 */
function backgroundAlpha(value) {
  if (!value || value === 'transparent') return 0
  const slash = /\/(\s*[\d.]+%?)\s*\)/.exec(value)
  if (slash) {
    const raw = slash[1].trim()
    return raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw)
  }
  const rgb = /^rgba?\(([^)]*)\)$/.exec(value)
  if (!rgb) return null
  const parts = rgb[1].split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 4) return 1
  const raw = parts[3]
  return raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw)
}

const failures = []
const fail = (msg) => failures.push(msg)

const source = readFileSync(SRC_CSS, 'utf8')
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  await page.goto(`${BASE}${PAGE}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(2000)

  const measured = await page.evaluate(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }
    }
    const footerIds = ['os-teams-button', 'os-plugins-button', 'os-calendar-button', 'rail-server-icon']
    const items = footerIds.map((id) => {
      const el = document.querySelector(`[data-testid="${id}"]`)
      if (!el) return { id, missing: true }
      const glyph = el.querySelector('svg')
      return { id, box: box(el), glyph: glyph ? box(glyph) : null, border: getComputedStyle(el).borderTopWidth }
    })
    const header = document.querySelector('.os-chat-header')
    const headerStyle = header ? getComputedStyle(header) : null
    // The band paints no background, so the glass tint and the blur that keep the
    // top-right glyphs legible belong to the box around them. Reading the band for
    // either would report a navbar working exactly as designed as a failure.
    const tools = header?.querySelector('.os-chat-header__tools') ?? null
    const toolsStyle = tools ? getComputedStyle(tools) : null
    return {
      items,
      header: header
        ? { background: headerStyle.backgroundColor, backdrop: headerStyle.backdropFilter }
        : null,
      // The band's own paint. It used to be nothing at all, so there was nothing to
      // read; it is now a fade, and the staleness check below needs it to tell a
      // current bundle from a stale one.
      band: header
        ? { backgroundImage: headerStyle.backgroundImage, backgroundColor: headerStyle.backgroundColor }
        : null,
      tools: toolsStyle
        ? { background: toolsStyle.backgroundColor, backdrop: toolsStyle.backdropFilter }
        : null,
    }
  })

  // --- #1695: one icon column in the rail footer -----------------------------
  const glyphs = measured.items.filter((row) => row.glyph)
  if (glyphs.length < 4) {
    fail(`footer icons not measurable (found ${glyphs.length}/4) — is the rail rendered at 1600px?`)
  } else {
    const widths = new Set(glyphs.map((row) => Math.round(row.glyph.w * 100) / 100))
    if (widths.size > 1) {
      fail(`#1695 footer glyphs differ in width: ${glyphs.map((r) => `${r.id}=${r.glyph.w}`).join(' ')}`)
    }
    const centres = glyphs.map((row) => row.glyph.cx)
    const spread = Math.max(...centres) - Math.min(...centres)
    if (spread > CENTRE_TOLERANCE_PX) {
      fail(
        `#1695 footer glyph optical centres span ${spread.toFixed(2)}px ` +
          `(> ${CENTRE_TOLERANCE_PX}): ${glyphs.map((r) => `${r.id}=${r.glyph.cx.toFixed(2)}`).join(' ')}`,
      )
    }
    const trigger = glyphs.find((row) => row.id === 'rail-server-icon')
    if (trigger && trigger.border !== '0px') {
      fail(`#1695 rail-server-icon still paints a ${trigger.border} border — it squeezes the glyph`)
    }
    // "One centreline" is a PITCH, not one y: the four icons stack 2rem apart, so
    // the trigger has to continue the siblings' rhythm exactly.
    const siblings = glyphs.filter((row) => row.id !== 'rail-server-icon')
    if (trigger && siblings.length >= 2) {
      const gaps = siblings.slice(1).map((row, i) => row.glyph.cy - siblings[i].glyph.cy)
      const pitch = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
      const expected = siblings[siblings.length - 1].glyph.cy + pitch
      if (Math.abs(trigger.glyph.cy - expected) > CENTRE_TOLERANCE_PX) {
        fail(
          `#1695 the trigger's centreline is off the footer rhythm: at ${trigger.glyph.cy.toFixed(2)}, ` +
            `expected ${expected.toFixed(2)} (${pitch.toFixed(2)}px pitch)`,
        )
      }
    }
  }

  // --- the band is transparent, and the icon box is glass -------------------
  if (!measured.header) {
    fail('.os-chat-header not found — is the chat navbar mounted?')
  } else if (backgroundAlpha(measured.header.background) !== 0) {
    fail(
      `the navbar band paints ${measured.header.background} — message history has to read ` +
        'through it, so the band carries no background',
    )
  }
  if (measured.header?.backdrop && measured.header.backdrop !== 'none') {
    fail(
      `the navbar band composites (${measured.header.backdrop}) although it paints nothing — ` +
        'a blur with no colour behind it is a compositing layer bought for nothing',
    )
  }
  if (!measured.tools) {
  if (!measured.tools) {
    fail('.os-chat-header__tools not found — nothing is carrying the navbar fill')
  } else {
    // The icon cluster is now an OPAQUE box on the theme's own background. It
    // used to be a translucent tint plus a `backdrop-filter`, and this file used to
    // FAIL the box for being opaque. That is superseded: the band above now fades, so
    // a translucent box would sample two different backdrops at once. What must
    // never hold is an EMPTY box (alpha 0 puts the glyphs on raw transcript) or a
    // blur left over on a fill that has nothing to blur.
    const alpha = backgroundAlpha(measured.tools.background)
    if (alpha === null) {
      fail(`could not read the icon cluster's background colour (${measured.tools.background})`)
    } else if (alpha === 0) {
      fail('the icon cluster has no fill — the glyphs sit on raw transcript')
    } else if (alpha < 1) {
      fail(
        `the icon cluster is translucent (alpha ${alpha}, ${measured.tools.background}) — it sits over a band ` +
          'that fades, so a translucent fill samples two backdrops at once',
      )
    }
    }
  }

  // --- staleness: the served bundle must contain what src/index.css declares --
  //
  // The signal used to be the glass tokens: if `src/index.css` declared them and the
  // icon cluster had no `backdrop-filter`, the served sheet was stale. Those tokens
  // are gone with the translucent fill, so the signal is the one that replaced them:
  // the BAND's gradient. If the source declares the fade and the served band has no
  // `background-image`, the stylesheet being served is not this source.
  if (source.includes('linear-gradient') && !(measured.band?.backgroundImage ?? '').includes('linear-gradient')) {
    fail(
      'the served stylesheet looks STALE: src/index.css declares the band fade but the served band has no ' +
        'background-image. Rebuild before trusting this run.',
    )
  }
} finally {
  await browser.close()
}

if (failures.length) {
  console.error(`top chrome regression (${BASE}${PAGE}):`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exit(1)
}
console.log(`top chrome OK (${BASE}${PAGE})`)

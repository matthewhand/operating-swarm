/**
 * #1761 — dark/light measurement of the Add picker's chrome.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT
 * -------------------------------
 * The picker adds **no CSS**: it composes `.os-search-palette__field`,
 * `.os-search-palette__input`, `.os-search-palette__list`, `.os-search-row`,
 * `.os-search-row--active` and `.os-search-empty`, all of which already ship in
 * `src/index.css`. The question worth answering is whether those EXISTING rules
 * actually resolve in BOTH themes — a rule that inherits `currentColor` looks
 * fine in dark and can land on a 1.3:1 contrast pair in light, and a class-name
 * assertion would call that a pass.
 *
 * So this reads COMPUTED values out of the browser for the picker's own
 * elements, under `data-theme="dark"` and `data-theme="light"`, against:
 *   - the real `.os-search-*` declarations, extracted from `src/index.css`, and
 *   - daisyUI's shipped `themes.css`, which is where `--color-base-*` comes from.
 *
 * It is NOT the built bundle and NOT a running deployment: the whole-tree
 * `npm run build` gate is the coordinator's, not this leaf's, so no `dist/` is
 * produced here. The stylesheet *source* is the repository's; the DOM is a
 * hand-written stand-in carrying the picker's exact class names. Contrast ratios
 * and colours are therefore real measurements of these rules, not of the shipped
 * app.
 *
 * Usage: node scripts/role-wiring-theme-probe.mjs
 */
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright'

const FE = new URL('..', import.meta.url).pathname
const indexCss = readFileSync(`${FE}src/index.css`, 'utf8')
const daisyThemes = readFileSync(
  `${FE}node_modules/daisyui/themes.css`,
  'utf8',
)

/** Pull the exact `.os-search-*` rule blocks out of the real stylesheet. */
function extractRules(css, names) {
  const out = []
  for (const name of names) {
    const re = new RegExp(`\\.${name}\\s*(?:,[^{]*)?\\{[^{}]*\\}`, 'g')
    const hits = css.match(re)
    if (!hits) {
      out.push({ selector: `.${name}`, css: '', missing: true })
      continue
    }
    out.push({ selector: `.${name}`, css: hits.join('\n'), missing: false })
  }
  return out
}

const WANTED = [
  'os-search-palette',
  'os-search-palette__field',
  'os-search-palette__input',
  'os-search-palette__list',
  'os-search-row',
  'os-search-row--active',
  'os-search-row__name',
  'os-search-empty',
]
const rules = extractRules(indexCss, WANTED)
const missing = rules.filter((r) => r.missing).map((r) => r.selector)
const stylesheet = [
  `:root { --os-viewport-h: 100svh; }`,
  ...rules.map((r) => r.css),
].join('\n')

const MARKUP = `
  <div class="os-search-palette__field">
    <input class="os-search-palette__input" id="q" aria-label="Search" value="eri" />
  </div>
  <ul class="os-search-palette__list" id="l">
    <li><div class="os-search-row os-search-row--active" id="active">
      <span class="os-search-row__name" id="activeName">Erin</span></div></li>
    <li><div class="os-search-row" id="idle">
      <span class="os-search-row__name" id="idleName">Grace</span></div></li>
  </ul>
  <div class="os-search-empty" id="empty">No matching agents.</div>
`

const page_html = (theme) => `<!doctype html>
<html data-theme="${theme}"><head><meta charset="utf-8">
<style>${daisyThemes}</style>
<style>${stylesheet}</style>
<style>
  html,body{margin:0}
  .os-search-palette{position:relative;padding:0.5rem}
</style>
</head><body>
  <div class="os-search-palette" id="palette">${MARKUP}</div>
</body></html>`

/* WCAG relative luminance + contrast. The colours the browser reports are
 * `oklch(...)` / `color(srgb ...)`, so they are resolved to sRGB bytes first —
 * inside the page, on a canvas, which is the only conversion here that is not a
 * hand-rolled guess. Alpha is composited over the surface actually behind it,
 * because `.os-search-row--active` is a 10% overlay, not an opaque colour. */
const channel = (v) => {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = ([r, g, b]) =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

console.log(`rules requested: ${WANTED.join(', ')}`)
console.log(`rules missing from src/index.css: ${missing.length ? missing.join(', ') : 'none'}`)
for (const r of rules) {
  console.log(`  ${r.selector.padEnd(28)} ${r.missing ? 'MISSING' : `${r.css.length} bytes`}`)
}

const browser = await chromium.launch()
const report = {}

for (const theme of ['dark', 'light']) {
  const page = await browser.newPage()
  await page.setContent(page_html(theme))
  const measured = await page.evaluate(() => {
    /* Resolve any CSS colour string to sRGB bytes, compositing translucent
     * layers over whatever is behind them. This runs in the page because the
     * conversion belongs to the browser's own colour engine. */
    const canvas = document.createElement('canvas')
    canvas.width = 8
    canvas.height = 8
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const toSrgb = (color, behind = null) => {
      ctx.clearRect(0, 0, 8, 8)
      if (behind) {
        ctx.fillStyle = behind
        ctx.fillRect(0, 0, 8, 8)
      }
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 8, 8)
      const d = ctx.getImageData(0, 0, 1, 1).data
      return [d[0], d[1], d[2], d[3] / 255]
    }
    const read = (id, props) => {
      const el = document.getElementById(id)
      if (!el) return null
      const cs = getComputedStyle(el)
      const out = {}
      for (const p of props) out[p] = cs.getPropertyValue(p)
      return out
    }
    const body = getComputedStyle(document.body)
    const palette = getComputedStyle(document.getElementById('palette'))
    const frameCss = palette.backgroundColor
    const frame = toSrgb(frameCss)
    return {
      baseContentRaw: body.getPropertyValue('--color-base-content').trim(),
      base100Raw: body.getPropertyValue('--color-base-100').trim(),
      frameCss,
      frameSrgb: frame,
      frameAlpha: frame[3],
      activeNameSrgb: toSrgb(read('activeName', ['color']).color, frameCss),
      idleNameSrgb: toSrgb(read('idleName', ['color']).color, frameCss),
      inputColorSrgb: toSrgb(read('q', ['color']).color, frameCss),
      inputBackgroundCss: read('q', ['background-color'])['background-color'],
      emptySrgb: toSrgb(read('empty', ['color']).color, frameCss),
      activeRowRaw: read('active', ['background-color'])['background-color'],
      /* The active row's 10% overlay, resolved over the frame it sits on. */
      activeRowSrgb: toSrgb(read('active', ['background-color'])['background-color'], frameCss),
      activeNameWeight: read('activeName', ['font-weight'])['font-weight'],
      listOverflowY: getComputedStyle(document.getElementById('l')).overflowY,
      paletteBorderCss: palette.borderColor,
    }
  })
  await page.close()

  const frame = measured.frameSrgb
  report[theme] = {
    ...measured,
    contrast_active_name: Number(contrast(measured.activeNameSrgb, frame).toFixed(2)),
    contrast_idle_name: Number(contrast(measured.idleNameSrgb, frame).toFixed(2)),
    contrast_empty_text: Number(contrast(measured.emptySrgb, frame).toFixed(2)),
    contrast_input_text: Number(contrast(measured.inputColorSrgb, frame).toFixed(2)),
    /* How far the highlighted row moves from the frame it is drawn on. A row
     * highlight nobody can see is not a highlight. */
    delta_e_active_row: Number(
      (
        Math.abs(measured.activeRowSrgb[0] - frame[0]) +
        Math.abs(measured.activeRowSrgb[1] - frame[1]) +
        Math.abs(measured.activeRowSrgb[2] - frame[2])
      ).toFixed(1),
    ),
  }
  console.log(`\n== ${theme} ==`)
  for (const [k, v] of Object.entries(report[theme])) console.log(`  ${k} = ${JSON.stringify(v)}`)
}

await browser.close()

const flat = (t) => report[t]
const problems = []
for (const theme of ['dark', 'light']) {
  const r = flat(theme)
  // 4.5:1 is the WCAG AA floor for body text at these sizes.
  for (const key of ['contrast_active_name', 'contrast_idle_name', 'contrast_input_text']) {
    if (r[key] < 4.5) problems.push(`${theme}: ${key} = ${r[key]} (< 4.5)`)
  }
  if (r.contrast_empty_text < 3) problems.push(`${theme}: contrast_empty_text = ${r.contrast_empty_text} (< 3)`)
  if (r.listOverflowY !== 'auto') problems.push(`${theme}: list overflow-y = ${r.listOverflowY}`)
  if (r.inputBackgroundCss !== 'rgba(0, 0, 0, 0)') {
    problems.push(`${theme}: input background is not transparent (${r.inputBackgroundCss})`)
  }
  if (r.frameAlpha !== 1) problems.push(`${theme}: palette frame is not opaque (alpha ${r.frameAlpha})`)
  // The active-row highlight has to actually move the pixels, or the keyboard
  // cursor position is invisible.
  if (r.delta_e_active_row < 6) problems.push(`${theme}: active row barely differs from the frame (Δ ${r.delta_e_active_row})`)
}

console.log(`\nthemes_distinct_base100 = ${flat('dark').base100Raw !== flat('light').base100Raw}`)
console.log(`themes_distinct_base_content = ${flat('dark').baseContentRaw !== flat('light').baseContentRaw}`)
if (missing.length) problems.push(`missing rules: ${missing.join(', ')}`)
console.log(`THEME_PROBLEMS = ${problems.length ? problems.join(' | ') : 'none'}`)
console.log(`VERDICT_THEMES = ${problems.length ? 'FAILED' : 'OK'}`)
process.exit(problems.length ? 1 : 0)

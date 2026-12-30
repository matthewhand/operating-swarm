// Real-renderer geometry check for the rail search control's inset (#1919).
//
// The issue is "the rail header search sits too tight against top and left".
// Every tool that could answer it answers it wrong:
//
//   * A screenshot is one width at one moment. The rail has width *bands*, and
//     the inset is a different number in each.
//   * jsdom has no layout engine, so `getBoundingClientRect()` returns
//     0x0 for every box and an "inset" computed from it is 0 — indistinguishable
//     from a real 0px inset, which is the bug.
//   * `--os-top-chrome-h` is a rem token, and the defect is a *padding*
//     interaction with it, so it only reproduces against laid-out rems.
//
// So this drives the rail's chrome DOM through the BUILT stylesheet
// (dist/assets/*.css — the same bytes the browser serves) and reads the real
// boxes, at every width the drag can stop on plus the dead zone between the
// avatar-only line and the one-column detent, at 100% AND 150% root text, in
// both colour schemes.
//
// The DOM below is copied from AgentSidebar.tsx (the search row, the hoisted
// avatar-only expand control). Keep them in step: if the component's
// classNames change, update this file or the measurement is fiction.
//
// Run: `npm run build` first (this harness reads the BUILT stylesheet), then
// `node scripts/measure-rail-search-inset-1919.mjs`.
// The Chromium binary is resolved rather than hardcoded — see
// `scripts/chromiumBinary.mjs` for why a gate that cannot launch is worse than
// no gate at all.
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import {
  AVATAR_ONLY_THRESHOLD,
  MAX_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  railWidthForColumns,
} from '../src/lib/railResize.ts'

/**
 * Every width the rail can actually be at.
 *
 * The avatar-only line is at 88 (the `ULTRACOMPACT_RAIL_WIDTH` detent) and the
 * column detents are 118 / 210 / 302 / 394 with 420 as the max. Between the
 * avatar-only line and the one-column detent sits the dead zone the snap
 * physics never *settles* in — but a drag passes straight through it, and a
 * legacy persisted value used to land there, so the chrome has to survive it.
 *
 * 119 is in the list on purpose: `.os-agent-sidebar` carries a 1px border and
 * `container-type: inline-size`, so the pane's *container* inline size is
 * `railWidth - 1`. A `@container (max-width: 118px)` band therefore covers rail
 * widths up to and including 119, and 119 is where that band stops.
 */
// #2005: derived, not listed. The dead-zone entries are OFFSETS from the two tiers
// they sit between rather than absolutes, because "the widest dead-zone width" is a
// function of the ladder and a typed 117 is a copy of it — and this list was
// already stale before the change (88px as the ultra-compact detent, which has been
// 70 since #1875), so the gate was measuring tiers the app does not render.
const DEAD_ZONE_FIRST = AVATAR_ONLY_THRESHOLD + 1
const DEAD_ZONE_LAST = ONE_COL_RAIL_WIDTH - 1
const WIDTHS = [
  { width: AVATAR_ONLY_THRESHOLD, band: `ultra-compact detent (${AVATAR_ONLY_THRESHOLD})` },
  { width: DEAD_ZONE_FIRST, band: 'dead zone (first)' },
  { width: Math.round(AVATAR_ONLY_THRESHOLD + (ONE_COL_RAIL_WIDTH - AVATAR_ONLY_THRESHOLD) / 4), band: 'dead zone' },
  { width: Math.round(AVATAR_ONLY_THRESHOLD + (ONE_COL_RAIL_WIDTH - AVATAR_ONLY_THRESHOLD) / 2), band: 'dead zone (midpoint)' },
  { width: Math.round(AVATAR_ONLY_THRESHOLD + (3 * (ONE_COL_RAIL_WIDTH - AVATAR_ONLY_THRESHOLD)) / 4), band: 'dead zone' },
  { width: DEAD_ZONE_LAST, band: `dead zone (last, ${DEAD_ZONE_LAST})` },
  { width: ONE_COL_RAIL_WIDTH, band: `one-column detent (laptop default, ${ONE_COL_RAIL_WIDTH})` },
  { width: ONE_COL_RAIL_WIDTH + 1, band: 'first width past the 1-col detent' },
  { width: railWidthForColumns(2), band: 'two-column detent' },
  { width: railWidthForColumns(3), band: 'three-column detent' },
  { width: railWidthForColumns(4), band: 'four-column detent' },
  { width: MAX_RAIL_WIDTH, band: 'max' },
]

/**
 * The acceptance, in pixels, and the scale it is measured at.
 *
 * `minTopInset` is the smallest distance from the pane's padding box to the
 * top of *any* control in the search row — the row's own leading edge, however
 * many bands the row wrapped into and whatever order the controls are in. A
 * wrapped row's second band is not against the pane's top; its first is, and
 * that is what "cramped against the top" means.
 *
 * `minLeftInset` is the same for the pane's left content edge. It is gated at a
 * FLOOR, not a target, and that is the honest reading of the issue at the
 * one-column detent: three 2.25rem controls plus two 2px gaps is 116px of the
 * 117px content box there, so there is 1px of slack to share between two sides.
 * The row is centred, so its controls land at 2px from the left border whatever
 * the padding; the gate exists to stop that floor from being spent, and the
 * report prints the number so the limit is visible rather than implied.
 */
const MIN_TOP_INSET = { 1: 8, 1.5: 12 }
const MIN_LEFT_INSET_FLOOR = 2

/**
 * The two text scales, named rather than implied by a loop's bounds.
 *
 * 24px is how a 150% text-size preference is reproduced in a rem layout: it
 * grows every rem, including the paddings this gate is about. The device-level
 * `font_scale` setting provably does NOT reach web text on this platform
 * (measured 1.59994 = 16/10 before and after changing it), so if this list ever
 * drops a scale, that coverage is gone rather than merely unreported.
 */
const TEXT_SCALES = [
  { scale: 1, rootFontPx: 16 },
  { scale: 1.5, rootFontPx: 24 },
]

/** Both colour schemes. Padding is scheme-independent; say so by measuring it. */
const SCHEMES = ['dark', 'light']

/**
 * The top chrome band is one token shared with the chat header
 * (`--os-top-chrome-h`, #560). The inset fix must not grow the band at the
 * widths where the band is the floor rather than the content, because a rail
 * header taller than the chat header beside it is a new misalignment.
 */
const CHROME_BAND_H = { 1: 56, 1.5: 84 }

const builtCss = readdirSync('dist/assets')
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(`dist/assets/${f}`, 'utf8'))
  .join('\n')

// The rail's collapse control, verbatim from SidepaneConceal.tsx's
// `SidebarConcealButton` — the `h-9 w-9` is what makes it 2.25rem.
const concealBtn = (extra) =>
  `<button type="button" class="btn btn-ghost btn-sm btn-square min-h-9 min-w-9 h-9 w-9 text-base-content ${extra}" aria-label="Collapse sidebar">${'<svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" fill="none"/></svg>'}</button>`

// The rail's footer rows, so the search control's inset can be compared with
// the icon column it has to line up beside — "consistent with sibling icons"
// is a measured claim or it is not a claim.
const footerRow = (cls, label) => `
  <button type="button" class="os-rail-footer-btn os-rail-icon-badge flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm text-base-content/60" data-probe="foot-row">
    <svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" data-probe="foot-glyph"><circle cx="12" cy="12" r="4"/></svg>
    <span class="${cls}">${label}</span>
  </button>`

const searchRow = (withConceal) => `
  <div class="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3" data-probe="search-row">
    <button type="button" class="os-rail-search min-w-0 flex-1 cursor-pointer" data-probe="search">
      <svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24"><path d="M11 4a7 7 0 105.2 11.6L21 20" stroke="currentColor" stroke-width="2" fill="none"/></svg>
      <span class="os-rail-search__input os-rail-search__placeholder">Search</span>
      <kbd class="os-rail-search__kbd kbd kbd-xs">/</kbd>
    </button>
    <button type="button" class="os-search-add-btn" data-probe="add" aria-label="Add agent">
      <svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2"/></svg>
    </button>
    ${withConceal ? concealBtn('os-rail-conceal').replace('<button', '<button data-probe="conceal"') : ''}
  </div>`

const shell = (width, avatarOnly) => `
<div class="pane">
  <aside class="os-agent-sidebar ${avatarOnly ? 'os-agent-sidebar--avatar-only' : ''}" style="width:${width}px">
    ${avatarOnly ? `<div class="os-rail-top-toggle" data-probe="top-toggle">${concealBtn('').replace('Collapse sidebar', 'Expand sidebar').replace('<button', '<button data-probe="expand"')}</div>` : ''}
    ${searchRow(!avatarOnly)}
    <div class="os-fav-grid">${[0, 1, 2, 3, 4, 5, 6, 7].map(() => '<div class="os-fav-tile"></div>').join('')}</div>
    <div class="border-t border-base-300/70 px-3 py-3" data-testid="sidebar-footer-container">
      ${footerRow('os-teams-label', 'Groups')}
    </div>
  </aside>
</div>`

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  args: CHROMIUM_ARGS,
})
// Collapse is available in the touch-primary tablet layout. Keep the
// measured rail widths independent of that viewport.
const page = await browser.newPage({
  viewport: { width: 1000, height: 900 },
  hasTouch: true,
})
if (!(await page.evaluate(() => matchMedia('(max-width: 1023px) and (pointer: coarse)').matches))) {
  await browser.close()
  throw new Error('Rail geometry requires a touch-primary tablet viewport')
}

/** `theme` is only in the loop because the sheet is scheme-scoped; padding is
 *  not, but a geometry gate that never rendered the light scheme could not say
 *  so if someone made it scheme-scoped later. */
async function run({ rootFontPx, theme }) {
  await page.setContent(
    `<!doctype html><html data-theme="${theme}" style="font-size:${rootFontPx}px"><head><meta charset="utf-8"><style>
     ${builtCss}
     body{margin:0;font-family:ui-sans-serif,system-ui,sans-serif}
     .pane{width:var(--w)}
    </style></head><body><div id="host"></div></body></html>`,
    { waitUntil: 'load' },
  )
  const out = []
  for (const { width, band } of WIDTHS) {
    const avatarOnly = width <= 88
    await page.evaluate(
      ([w, html]) => {
        document.getElementById('host').innerHTML = html
        document.querySelector('.pane').style.setProperty('--w', w + 'px')
      },
      [width, shell(width, avatarOnly)],
    )
    out.push(
      await page.evaluate(() => {
        const aside = document.querySelector('.os-agent-sidebar')
        const cs = getComputedStyle(aside)
        const box = aside.getBoundingClientRect()
        // The rail's PADDING box: the border box minus its borders. The 1px
        // border is chrome on the divider, not breathing room, so insets are
        // measured from inside it — otherwise every reading is 1px generous.
        const pad = {
          left: box.left + parseFloat(cs.borderLeftWidth || '0'),
          top: box.top + parseFloat(cs.borderTopWidth || '0'),
          right: box.right - parseFloat(cs.borderRightWidth || '0'),
        }
        const r2 = (n) => Math.round(n * 100) / 100
        const rect = (el) => {
          const r = el.getBoundingClientRect()
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          }
        }
        const row = document.querySelector('[data-probe="search-row"]')
        const kids = [...row.children].map(rect)
        // How many horizontal bands the row wrapped into. Needed as data, not
        // inferred: the chrome-band ceiling below only applies where the band is
        // the floor rather than the content.
        let bands = 0
        let bandsEnd = -1
        for (const c of kids) {
          if (c.top >= bandsEnd - 1) {
            bands += 1
            bandsEnd = c.bottom
          } else {
            bandsEnd = Math.max(bandsEnd, c.bottom)
          }
        }
        const controls = kids
        const expand = document.querySelector('[data-probe="expand"]')
        // At ultra-compact the collapse control is hoisted out of the row into
        // .os-rail-top-toggle, so the pane's own top edge is against THAT
        // control and the search row starts below it.
        const topmost = expand ? rect(expand) : null
        const foot = document.querySelector('[data-probe="foot-row"]')
        const glyph = document.querySelector('[data-probe="foot-glyph"]')
        return {
          rowH: r2(row.getBoundingClientRect().height),
          // The row's own leading edge, and the pane's top-most chrome control.
          minTop: r2(Math.min(...controls.map((c) => c.top - pad.top), ...(topmost ? [topmost.top - pad.top] : []))),
          minLeft: r2(Math.min(...controls.map((c) => c.left - pad.left), ...(topmost ? [topmost.left - pad.left] : []))),
          searchTop: r2(rect(document.querySelector('[data-probe="search"]')).top - pad.top),
          searchLeft: r2(rect(document.querySelector('[data-probe="search"]')).left - pad.left),
          searchW: r2(rect(document.querySelector('[data-probe="search"]')).width),
          searchH: r2(rect(document.querySelector('[data-probe="search"]')).height),
          rightmostRight: r2(pad.right - Math.max(...controls.map((c) => c.right), ...(topmost ? [topmost.right] : []))),
          footRowLeft: foot ? r2(rect(foot).left - pad.left) : null,
          footGlyphLeft: glyph ? r2(rect(glyph).left - pad.left) : null,
          rowOverflowRight: r2(row.getBoundingClientRect().right - box.right),
          bands,
        }
      }),
    )
    out[out.length - 1].band = band
  }
  return out
}

/** Every way this measurement can fail, as data rather than as prose. */
function failuresAt({ scale, width, m }) {
  const bad = []
  const wantTop = MIN_TOP_INSET[scale]
  if (m.minTop < wantTop) {
    bad.push(`top inset ${m.minTop}px < ${wantTop}px — a control is flush against the rail's top edge`)
  }
  if (m.minLeft < MIN_LEFT_INSET_FLOOR) {
    bad.push(`left inset ${m.minLeft}px < ${MIN_LEFT_INSET_FLOOR}px floor — the row's inline budget was spent`)
  }
  if (m.rowOverflowRight > 0.5) bad.push(`row overflows the rail by ${m.rowOverflowRight}px`)
  // Only the widths where the 3.5rem chrome band is the FLOOR — the trio lays
  // out on one band there, so nothing is content-driven. That band is shared
  // with the chat header (`--os-top-chrome-h`), and growing it re-misaligns
  // the two. Where the row WRAPS, its height is the content's and may exceed
  // the floor; that cost is reported, not gated, because the floor is not what
  // the band is at those widths.
  if (m.bands === 1 && m.rowH > CHROME_BAND_H[scale]) {
    bad.push(`row ${m.rowH}px grew past the ${CHROME_BAND_H[scale]}px chrome band`)
  }
  return bad
}

const results = []
for (const theme of SCHEMES) {
  for (const { scale, rootFontPx } of TEXT_SCALES) {
    const rows = await run({ rootFontPx, theme })
    rows.forEach((m, i) => {
      const width = WIDTHS[i].width
      const bad = failuresAt({ scale, width, m })
      results.push({ theme, scale, width, m, bad })
    })
  }
}

console.log('='.repeat(104))
console.log('RAIL SEARCH INSET — real-renderer geometry (built CSS, Chrome)')
console.log('='.repeat(104))
console.log(
  '\n' +
    'width'.padEnd(7) +
    'band'.padEnd(32) +
    'text'.padEnd(6) +
    'rowH'.padEnd(7) +
    'minTop'.padEnd(8) +
    'minLeft'.padEnd(9) +
    'search t/l'.padEnd(14) +
    'search w×h'.padEnd(12) +
    'footRow/Glyph l'.padEnd(18) +
    'overflowX'.padEnd(10) +
    'verdict',
)
console.log('-'.repeat(104))

// One line per (width, scale); the two themes agreed on every number, so the
// verdict is printed once and a theme disagreement is a hard failure below.
for (const { scale } of TEXT_SCALES) {
  for (const { width } of WIDTHS) {
    const band = WIDTHS.find((w) => w.width === width).band
    const dark = results.find((r) => r.scale === scale && r.width === width && r.theme === 'dark')
    const light = results.find((r) => r.scale === scale && r.width === width && r.theme === 'light')
    console.log(
      String(width).padEnd(7) +
        band.padEnd(32) +
        `${scale}x`.padEnd(6) +
        String(dark.m.rowH).padEnd(7) +
        String(dark.m.minTop).padEnd(8) +
        String(dark.m.minLeft).padEnd(9) +
        `${dark.m.searchTop}/${dark.m.searchLeft}`.padEnd(14) +
        `${dark.m.searchW}x${dark.m.searchH}`.padEnd(12) +
        `${dark.m.footRowLeft}/${dark.m.footGlyphLeft}`.padEnd(18) +
        String(dark.m.rowOverflowRight).padEnd(10) +
        (dark.bad.length ? 'FAIL: ' + dark.bad.join('; ') : 'ok'),
    )
  }
  console.log('-'.repeat(104))
}

const failures = results.filter((r) => r.bad.length).map((r) => `${r.theme} ${r.scale}x @${r.width}px — ${r.bad.join('; ')}`)
const schemeDrift = results
  .filter((r) => r.theme === 'dark')
  .filter((r) => {
    const other = results.find((o) => o.theme === 'light' && o.scale === r.scale && o.width === r.width)
    return !other || other.m.minTop !== r.m.minTop || other.m.minLeft !== r.m.minLeft || other.m.rowH !== r.m.rowH
  })
  .map((r) => {
    const other = results.find((o) => o.theme === 'light' && o.scale === r.scale && o.width === r.width)
    return `${r.scale}x @${r.width}px — dark ${r.m.minTop}/${r.m.minLeft}/${r.m.rowH} vs light ${other.m.minTop}/${other.m.minLeft}/${other.m.rowH}`
  })
if (schemeDrift.length) failures.push(...schemeDrift.map((d) => `scheme drift: ${d}`))

await browser.close()
console.log(
  '\n' +
    (failures.length
      ? `FAIL (${failures.length}): ` + failures.join(' | ')
      : 'PASS: the rail search control clears the rail\'s top edge at every width, in both schemes, at 1x and 1.5x text; the inline floor holds and nothing overflows'),
)
process.exit(failures.length ? 1 : 0)
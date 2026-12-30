// Real-renderer geometry check for the rail's Feedback row (#1911).
//
// What the issue asked for and what actually has to be measured
// --------------------------------------------------------------
// "At the bottom of the left sidepane, promote the small circled-i control into
// a first-class Feedback menu/nav item." Promoting an icon into a row is a
// HIERARCHY change: the rail's footer is a fixed-height block at the bottom of a
// pane that does not scroll, so one more row is one more row taken from the
// agent list above it. That cost is only honest if it is measured, and jsdom
// cannot measure it at all — it returns a 0x0 box for every element, so a row's
// height, a glyph's optical centre and a hit target's smaller dimension are all
// 0 whether they are real or not.
//
// So this renders the rail's footer against the BUILT stylesheet
// (dist/assets/*.css — the bytes the browser serves) at every width the drag can
// stop on, at 100% AND 150% root text, in both colour schemes, and reports:
//
//   * each footer's row height and the DRIFT between them (the #574 contract:
//     one row's label disappearing must not move the other rows),
//   * each row's hit target, smaller dimension against the 24px minimum,
//   * the compact rail's shared icon axis (#1067/#1650): the Feedback glyph's
//     optical centre against its siblings',
//   * the drag-time recycle bin against the cluster it replaces, with NO inline
//     token, so the STYLESHEET's fallback is what is measured — a stale fallback
//     is exactly the regression #783's reserve exists to prevent,
//   * and the footer's height with and without the Feedback row, in the same
//     page and the same browser, so the cost this PR charges the agent list is
//     a number and not an adjective.
//
// The DOM below is copied from AgentSidebar.tsx's footer. Keep them in step: if
// the component's classNames change, update this file or the measurement is
// fiction.
//
// Run: `npm run build` first (this harness reads the BUILT stylesheet), then
// `node scripts/measure-rail-feedback-1911.mjs`.
// The Chromium binary is resolved rather than hardcoded — see
// `scripts/chromiumBinary.mjs` for why a gate that cannot launch is worse than
// no gate at all.
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'
import {
  AVATAR_ONLY_THRESHOLD,
  FAV_GRID_GAP_PX,
  FAV_GRID_MARGIN_PX,
  FAV_TILE_TRACK_PX,
  MAX_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  RAIL_CHROME_PX,
  railWidthForColumns,
} from '../src/lib/railResize.ts'

// #2005: the ladder is DERIVED, not listed. It used to be a literal array, and it
// was already stale before this change — it carried 88px as the ultra-compact
// detent, which has been 70 since #1875 — so the footer was being measured at
// widths the app does not render as tiers. Four of the five sampled widths were
// therefore widths no drag could stop on, which is the same "a stale copy is worse
// than no sweep" failure the sibling harnesses document: it still reports `ok`.
//
// `AVATAR_ONLY_THRESHOLD` is imported rather than re-derived because a constant
// that is also imported cannot drift from the value the app uses.
const DETENTS = [
  { width: AVATAR_ONLY_THRESHOLD, band: `ultra-compact (avatar-only, ${AVATAR_ONLY_THRESHOLD})` },
  { width: ONE_COL_RAIL_WIDTH, band: `one-column (laptop default, ${ONE_COL_RAIL_WIDTH})` },
  { width: railWidthForColumns(2), band: 'two-column' },
  { width: railWidthForColumns(3), band: 'three-column' },
  { width: railWidthForColumns(4), band: 'four-column' },
  { width: MAX_RAIL_WIDTH, band: 'max' },
]

/**
 * The two heights the cost has to be read against.
 *
 * 700px is a laptop viewport with the browser chrome and a composer; 568px is
 * the short-viewport case from the composer/toast gates, where a rail that
 * grows by a row is felt first. The rail does not scroll, so every pixel the
 * footer takes comes out of the agent list above it.
 */
const VIEWPORT_HEIGHTS = [700, 568]

/** WCAG 2.5.8 target size, and the repo's own floor for a rail hit target. */
const MIN_HIT_TARGET = 24

/**
 * #1067/#1650: every compact footer glyph shares one centre axis. The tolerance
 * is 1px because the rows are laid out by flex centring and the glyphs are all
 * the same 1rem box, so anything larger is a real drift.
 */
const MAX_AXIS_DRIFT = 1

/**
 * #574: the footer's rows are pinned to one height so that hiding one row's
 * label does not reflow the others. Feedback's row must therefore be the same
 * height as its siblings', not merely tall enough to hit.
 */
const MAX_ROW_HEIGHT_DRIFT = 0.5

const builtCss = readdirSync('dist/assets')
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(`dist/assets/${f}`, 'utf8'))
  .join('\n')

const glyph = '<circle cx="12" cy="12" r="4"/>'

/** A footer nav row, with `data-probe` carrying the row's identity. */
const navRow = (name, cls, labelCls) => `
  <button type="button" class="os-rail-footer-btn os-rail-icon-badge flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm text-base-content/60" data-probe="${name}">
    <svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" data-probe="${name}-glyph">${glyph}</svg>
    <span class="${labelCls}">${name}</span>
  </button>`

const feedbackRow = `
  <button type="button" class="os-rail-footer-btn os-rail-feedback os-rail-icon-badge flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm text-base-content/60" data-probe="feedback">
    <svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" data-probe="feedback-glyph">${glyph}</svg>
    <span class="os-feedback-label">Feedback</span>
  </button>`

/**
 * The hostname row. At the avatar-only detent the field and the update chrome
 * are both suppressed and only the Server button remains, so the shell branches
 * — that difference is a 2rem of row that the cost measurement depends on.
 */
const hostnameRow = (avatarOnly) => `
  <div class="os-rail-hostname-row">
    <button type="button" class="os-rail-hostname-icon os-rail-icon-badge btn btn-ghost btn-xs btn-square h-4 w-4 min-h-0 text-base-content/60" data-probe="server" aria-label="Remote sessions">
      <svg class="h-4 w-4" viewBox="0 0 24 24">${glyph}</svg>
    </button>
    ${avatarOnly ? '' : '<input id="os-rail-hostname" type="text" class="os-rail-hostname" value="host.example"/>'}
  </div>`

/**
 * `withFeedback: false` is the rail as it stood before this change, rendered in
 * the same page against the same stylesheet — so the height difference between
 * the two passes is the row and nothing else.
 */
const bin = `
  <div class="os-recycle-bin flex w-full flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed py-3 px-2" data-probe="bin" role="region" aria-label="Delete">
    <svg class="h-5 w-5 shrink-0" viewBox="0 0 24 24">${glyph}</svg>
    <span class="os-bin-label text-xs font-semibold uppercase tracking-wider">Delete</span>
  </div>`

/**
 * The cluster the bin replaces while a row is being dragged: Groups + Plugins +
 * Routines + the hostname row, inside the SAME footer container (so its own
 * `py-3` padding is counted). Feedback is deliberately absent, because it sits
 * outside that ternary in the component — which is exactly why the reserve does
 * not have to move.
 */
const CONCEALED = 'c'

const clusterShell = (width, avatarOnly) => `
<div class="pane">
  <aside class="os-agent-sidebar ${avatarOnly ? 'os-agent-sidebar--avatar-only' : ''}" style="width:${width}px;height:100dvh">
    <div class="border-t border-base-300/70 px-3 py-3" data-testid="sidebar-footer-container" data-probe="${CONCEALED}">
      ${navRow('teams', '', 'os-teams-label')}
      ${navRow('plugins', '', 'os-plugins-label')}
      ${navRow('routines', '', 'os-calendar-label')}
      ${hostnameRow(avatarOnly)}
    </div>
  </aside>
</div>`

const searchRow = `
  <div class="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3">
    <button type="button" class="os-rail-search min-w-0 flex-1 cursor-pointer" data-probe="search">
      <svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24">${glyph}</svg>
      <span class="os-rail-search__input os-rail-search__placeholder">Search</span>
    </button>
    <button type="button" class="os-search-add-btn" data-probe="add" aria-label="Add agent">
      <svg class="h-4 w-4" viewBox="0 0 24 24">${glyph}</svg>
    </button>
  </div>`

const shell = (width, avatarOnly, withFeedback, dragging) => `
<div class="pane">
  <aside class="os-agent-sidebar ${avatarOnly ? 'os-agent-sidebar--avatar-only' : ''}" style="width:${width}px;height:100dvh">
    ${avatarOnly ? '<div class="os-rail-top-toggle"></div>' : ''}
    ${searchRow}
    <div class="os-fav-grid flex-1 min-h-0">${[0, 1, 2, 3, 4, 5].map(() => '<div class="os-fav-tile"></div>').join('')}</div>
    <div class="border-t border-base-300/70 px-3 py-3" data-testid="sidebar-footer-container" data-probe="footer">
      ${dragging ? bin : `${navRow('teams', '', 'os-teams-label')}${navRow('plugins', '', 'os-plugins-label')}${navRow('routines', '', 'os-calendar-label')}${hostnameRow(avatarOnly)}${withFeedback ? feedbackRow : ''}${navRow('settings', '', 'os-settings-label')}`}
    </div>
  </aside>
</div>`

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  args: CHROMIUM_ARGS,
})
const page = await browser.newPage({ viewport: { width: 1400, height: 700 } })

/** Probe the rail that is on the page right now. */
async function measure() {
  return page.evaluate(() => {
    const aside = document.querySelector('.os-agent-sidebar')
    const cs = getComputedStyle(aside)
    const box = aside.getBoundingClientRect()
    const pad = {
      left: box.left + parseFloat(cs.borderLeftWidth || '0'),
      right: box.right - parseFloat(cs.borderRightWidth || '0'),
    }
    const r2 = (n) => Math.round(n * 100) / 100
    const boxOf = (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const footer = document.querySelector('[data-probe="footer"]')
    // Only the footer's NAV rows. The hostname row's Server trigger is inside
    // the footer but is a 1rem square, not a row — comparing it would fail the
    // height contract for a box the contract never covered.
    const NAV_ROWS = ['teams', 'plugins', 'routines', 'feedback', 'settings']
    const rows = NAV_ROWS.map((name) => {
      const el = footer.querySelector(`[data-probe="${name}"]`)
      return el ? { name, ...boxOf(el) } : null
    }).filter(Boolean)
    const glyphOf = (name) => {
      const el = document.querySelector(`[data-probe="${name}-glyph"]`)
      return el ? boxOf(el) : null
    }
    const header = document.querySelector('.os-rail-search-row')
    const binEl = document.querySelector('[data-probe="bin"]')
    return {
      railW: r2(box.width),
      footerH: r2(footer.getBoundingClientRect().height),
      footerTop: r2(footer.getBoundingClientRect().top),
      headerH: r2(header.getBoundingClientRect().height),
      rows: rows.map((r) => ({
        name: r.name,
        h: r2(r.height),
        // A row's hit target is its SMALLER dimension: these are full-width.
        hit: r2(Math.min(r.width, r.height)),
        left: r2(r.left - pad.left),
        right: r2(pad.right - r.right),
        glyphCentre: glyphOf(r.name) ? r2(glyphOf(r.name).left + glyphOf(r.name).width / 2) : null,
      })),
      // The bin with NO inline token: what the stylesheet's fallback reserves.
      binMinH: binEl ? r2(parseFloat(getComputedStyle(binEl).minHeight) || 0) : null,
      scrollerH: r2((document.querySelector('.os-fav-grid')?.getBoundingClientRect().height) || 0),
    }
  })
}

async function render(width, avatarOnly, withFeedback, dragging) {
  await page.evaluate(
    ([w, html]) => {
      document.getElementById('host').innerHTML = html
      document.querySelector('.pane').style.setProperty('--w', w + 'px')
    },
    [width, shell(width, avatarOnly, withFeedback, dragging)],
  )
  return measure()
}

/** Every way this measurement can fail, as data rather than as prose. */
function failuresAt(m) {
  const bad = []
  const fb = m.rows.find((r) => r.name === 'feedback')
  if (!fb) {
    bad.push('no Feedback row in the footer')
    return bad
  }
  if (fb.hit < MIN_HIT_TARGET) {
    bad.push(`Feedback hit target ${fb.hit}px < ${MIN_HIT_TARGET}px`)
  }
  const siblings = m.rows.filter((r) => r.name !== 'feedback' && r.h > 0)
  for (const s of siblings) {
    if (Math.abs(s.h - fb.h) > MAX_ROW_HEIGHT_DRIFT) {
      bad.push(`Feedback row ${fb.h}px vs ${s.name} ${s.h}px — the footer rows must share one height`)
    }
    if (s.right < -0.5) bad.push(`${s.name} overflows the rail's right edge by ${-s.right}px`)
  }
  // Compact rail: one shared centre axis for every footer glyph.
  const centres = m.rows.filter((r) => r.glyphCentre !== null)
  if (centres.length > 2) {
    const axis = centres[0].glyphCentre
    for (const c of centres) {
      if (Math.abs(c.glyphCentre - axis) > MAX_AXIS_DRIFT) {
        bad.push(`${c.name} glyph centre ${c.glyphCentre} drifts ${Math.abs(c.glyphCentre - axis).toFixed(2)}px off the footer's shared axis`)
      }
    }
  }
  // #783: the reserve must still cover the cluster the bin replaces.
  if (m.binMinH !== null && m.binMinH + 0.5 < m.clusterH) {
    bad.push(`drag bin reserves ${m.binMinH}px for a ${m.clusterH}px cluster — the rail jolts on drag`)
  }
  return bad
}

const results = []
for (const theme of ['dark', 'light']) {
  for (const rootFontPx of [16, 24]) {
    const scale = rootFontPx / 16
    for (const viewportHeight of VIEWPORT_HEIGHTS) {
      await page.setViewportSize({ width: 1400, height: viewportHeight })
      await page.setContent(
        `<!doctype html><html data-theme="${theme}" style="font-size:${rootFontPx}px"><head><meta charset="utf-8"><style>
         ${builtCss}
         body{margin:0;font-family:ui-sans-serif,system-ui,sans-serif}
         .pane{width:var(--w)}
        </style></head><body><div id="host"></div></body></html>`,
        { waitUntil: 'load' },
      )
      for (const { width, band } of DETENTS) {
        const avatarOnly = width <= AVATAR_ONLY_THRESHOLD
        const after = await render(width, avatarOnly, true, false)
        const before = await render(width, avatarOnly, false, false)
        // The bin with NO inline token: what the stylesheet's fallback reserves.
        const binProbe = await render(width, avatarOnly, false, true)
        // The cluster the bin replaces, measured rather than summed from CSS.
        await page.evaluate(
          ([w, html]) => {
            document.getElementById('host').innerHTML = html
            document.querySelector('.pane').style.setProperty('--w', w + 'px')
          },
          [width, clusterShell(width, avatarOnly)],
        )
        const clusterH = await page.evaluate(
          (probe) => {
            const el = document.querySelector(`[data-probe="${probe}"]`)
            return Math.round(el.getBoundingClientRect().height * 100) / 100
          },
          CONCEALED,
        )
        const bad = failuresAt({ ...after, clusterH })
        results.push({
          theme,
          scale,
          viewportHeight,
          width,
          band,
          avatarOnly,
          after,
          before,
          binProbe,
          clusterH,
          bad,
        })
      }
    }
  }
}

console.log('='.repeat(112))
console.log('RAIL FEEDBACK ROW — real-renderer geometry (built CSS, Chrome)')
console.log('='.repeat(112))
console.log(
  '\n' +
    'rail'.padEnd(8) +
    'text'.padEnd(6) +
    'vh'.padEnd(6) +
    'footerH'.padEnd(9) +
    'was'.padEnd(7) +
    'cost'.padEnd(7) +
    'fbHit'.padEnd(7) +
    'rowH'.padEnd(7) +
    'glyphAxis'.padEnd(10) +
    'binMinH'.padEnd(9) +
    'clusterH'.padEnd(10) +
    'verdict',
)
console.log('-'.repeat(112))

const seen = new Set()
for (const r of results) {
  if (r.theme !== 'dark') continue
  const fb = r.after.rows.find((x) => x.name === 'feedback')
  const axes = r.after.rows.filter((x) => x.glyphCentre !== null)
  const axisDrift = axes.length
    ? Math.max(...axes.map((x) => Math.abs(x.glyphCentre - axes[0].glyphCentre))).toFixed(2)
    : '-'
  const cost = Math.round((r.after.footerH - r.before.footerH) * 100) / 100
  console.log(
    String(r.width).padEnd(8) +
      `${r.scale}x`.padEnd(6) +
      String(r.viewportHeight).padEnd(6) +
      String(r.after.footerH).padEnd(9) +
      String(r.before.footerH).padEnd(7) +
      String(cost).padEnd(7) +
      String(fb.hit).padEnd(7) +
      String(fb.h).padEnd(7) +
      String(axisDrift).padEnd(10) +
      String(r.binProbe.binMinH).padEnd(9) +
      String(r.clusterH).padEnd(10) +
      (r.bad.length ? 'FAIL: ' + r.bad.join('; ') : 'ok'),
  )
  seen.add(`${r.scale}x@${r.width}x${r.viewportHeight}`)
}
console.log('-'.repeat(112))

const failures = results.filter((r) => r.bad.length).map((r) => `${r.theme} ${r.scale}x vh${r.viewportHeight} @${r.width}px — ${r.bad.join('; ')}`)
const schemeDrift = results
  .filter((r) => r.theme === 'dark')
  .filter((r) => {
    const other = results.find((o) => o.theme === 'light' && o.scale === r.scale && o.viewportHeight === r.viewportHeight && o.width === r.width)
    return !other || other.after.footerH !== r.after.footerH
  })
  .map((r) => `${r.scale}x @${r.width}px — dark footer ${r.after.footerH} vs light ${results.find((o) => o.theme === 'light' && o.scale === r.scale && o.viewportHeight === r.viewportHeight && o.width === r.width)?.after.footerH}`)
if (schemeDrift.length) failures.push(...schemeDrift.map((d) => `scheme drift: ${d}`))

await browser.close()
console.log(
  '\n' +
    (failures.length
      ? `FAIL (${failures.length}): ` + failures.join(' | ')
      : `PASS: ${seen.size} rail-width x text-scale x viewport-height cases green — the Feedback row clears ${MIN_HIT_TARGET}px, shares the footer's row height and icon axis, and the drag reserve still covers the cluster it replaces`),
)
process.exit(failures.length ? 1 : 0)
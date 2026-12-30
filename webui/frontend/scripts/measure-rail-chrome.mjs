// Real-renderer geometry check for the rail: its top chrome AND its pinned tile.
//
// jsdom has no layout engine, so it cannot answer "does the collapse control
// end up below the Add button", and it cannot answer "does the tile fit the
// rail" at all. This renders the rail's chrome DOM against the BUILT stylesheet
// (dist/assets/*.css -- the same bytes the browser serves) at each detent width
// and reports the actual box geometry.
//
// The DOM below is copied from AgentSidebar.tsx (the search row, the hoisted
// avatar-only expand control, the pinned-tile grid). Keep them in step: if the
// component's classNames change, update this file or the measurement is fiction.
//
// It measures boxes AND their horizontal order. Boxes alone are not enough for
// this row: below the one-column detent the trio wraps, and above it the trio
// shares one band, so at every width either a band or a plain box says nothing
// about which control the #1711 reorder moved. Only x does. `measure()` therefore
// returns each control's rendered x and `failuresAt` compares the left-to-right
// order against the width it is supposed to hold.
//
// #2005 adds a second axis: TEXT SCALE. Everything above sweeps width at one
// root size, which cannot see the tile fit, because `FAV_TILE_TRACK_PX` is a rem
// length and `ONE_COL_RAIL_WIDTH` is a px number — they scale by different rules,
// so a pass at 1.0x says almost nothing about 1.5x. The tile section below runs
// at both, emulating 1.5x the way `measure-mobile-chrome-1917.mjs` does: an inline
// `font-size` on <html> after load, which re-resolves every rem in the compiled
// cascade. An OS-level `font_scale` is not available — the on-device measurement
// recorded 1.59994 (16/10) before AND after setting the device scale to 2.0 — so
// there is no free OS-level large-text run and the root-size lever is the only
// faithful one.
//
// Run: `npm run build` first (this harness reads the BUILT stylesheet), then
// `node scripts/measure-rail-chrome.mjs`.
// The Chromium binary is resolved rather than hardcoded — see
// `scripts/chromiumBinary.mjs` for why a gate that cannot launch is worse than
// no gate at all.
import { railSnapPointsForPins } from '../src/lib/railResize.ts'
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RAIL_RESIZE_TS = join(HERE, '..', 'src', 'lib', 'railResize.ts')

/**
 * The rail's own geometry, read out of `railResize.ts` rather than copied here.
 *
 * Every width below is a fact about the app, and this harness used to be a
 * second copy of it. A copy goes stale silently and a stale copy is worse than
 * no sweep at all, because it still reports `ok`:
 *
 *   - It listed the ultra-compact detent at 88px. #1875 shaved
 *     `AVATAR_ONLY_THRESHOLD` 88 -> 70, so `isAvatarOnlyWidth()` stopped being
 *     true at 88 and the harness went on probing a state the app does not
 *     render -- at exactly the widths where the row's shape changes.
 *   - It sampled the dead zone at five widths. The defect it was written to catch
 *     turned out to span 71..89, so four of the nine widths that were broken
 *     were never measured.
 *
 * So the detents are derived, and the dead zone is swept at every whole pixel.
 * A missing constant THROWS: a geometry gate that cannot read the geometry it
 * claims to sweep is a failure, never a skip.
 */
function railConstant(name) {
  const src = readFileSync(RAIL_RESIZE_TS, 'utf8')
  // `exec`, not `match`: this needs the capture groups, and a regex written for
  // one constant name has to stay anchored so `RAIL_CHROME_PX` cannot be read
  // out of `SOMETHING_CHROME_PX`.
  const match = new RegExp(`^export const ${name} = ([0-9]+)[ \\t]*$`, 'm').exec(src)
  if (!match) {
    throw new Error(
      `${RAIL_RESIZE_TS} no longer exports a numeric ${name}; this harness cannot ` +
        'sweep a rail whose geometry it is unable to read',
    )
  }
  return Number(match[1])
}

const MIN_RAIL_WIDTH = railConstant('MIN_RAIL_WIDTH')
const MAX_RAIL_WIDTH = railConstant('MAX_RAIL_WIDTH')
const AVATAR_ONLY_WIDTH = railConstant('AVATAR_ONLY_THRESHOLD')
const FAV_TILE_TRACK_PX = railConstant('FAV_TILE_TRACK_PX')
const FAV_GRID_GAP_PX = railConstant('FAV_GRID_GAP_PX')
const FAV_GRID_MARGIN_PX = railConstant('FAV_GRID_MARGIN_PX')
const RAIL_CHROME_PX = railConstant('RAIL_CHROME_PX')

/** `railWidthForColumns(n)` from railResize.ts, re-derived rather than imported. */
function railWidthForColumns(columns) {
  const cols = Math.max(1, Math.floor(columns))
  const gridContent = cols * FAV_TILE_TRACK_PX + (cols - 1) * FAV_GRID_GAP_PX
  return Math.ceil(gridContent + FAV_GRID_MARGIN_PX + RAIL_CHROME_PX)
}

// The one-column detent, cross-checked against the constant the app exports as
// `railWidthForColumns(1)` -- so a divergence between the two fails here rather
// than silently shifting every detent in the sweep.
const ONE_COL_RAIL_WIDTH = railWidthForColumns(1)

/**
 * Every width the drag can stop on.
 *
 * #1683 took the ladder to FOUR columns — `railWidthForColumns(4)` fits inside
 * `MAX_RAIL_WIDTH`, so the 4-column width is a real detent and the chrome has to
 * survive it. The ladder is derived rather than listed so a new column detent
 * arrives here without an edit.
 */
const DETENTS = [
  { name: `ultra-compact (${AVATAR_ONLY_WIDTH})`, width: AVATAR_ONLY_WIDTH },
  { name: `1 wide (${ONE_COL_RAIL_WIDTH})`, width: ONE_COL_RAIL_WIDTH },
  { name: '2 wide', width: railWidthForColumns(2) },
  { name: '3 wide', width: railWidthForColumns(3) },
  { name: '4 wide', width: railWidthForColumns(4) },
  { name: `max (${MAX_RAIL_WIDTH})`, width: MAX_RAIL_WIDTH },
]

/**
 * The gap the user reported: every whole pixel between the avatar-only line and
 * the one-column detent.
 *
 * These are only reachable mid-drag -- the snap physics settle at 70 or 118 -- but
 * a resize observer, a restored legacy value, or a trackpad that never snaps pass
 * straight through, and the row's shape changes TWICE inside this range: below 79px
 * not even two 2.25rem controls fit on one line, and at 79..89 the leading pair is
 * `collapse + Search`. A five-width sample found neither boundary, which is how a
 * defect spanning 71..89 sat in the tree red, half-measured, all day.
 *
 * Every integer, because the boundaries are where the defect lives and a
 * five-sample list has no reason to include a boundary it did not already know
 * about.
 */
const DEAD_ZONE = Array.from(
  { length: ONE_COL_RAIL_WIDTH - AVATAR_ONLY_WIDTH - 1 },
  (_, i) => AVATAR_ONLY_WIDTH + 1 + i,
)

/**
 * #2005: the one-column detent BEFORE the narrowing, kept only as the baseline
 * the 1.5x tile overflow is compared against.
 *
 * A literal, and deliberately so. It is a historical MEASUREMENT, not a second
 * source of truth for the current geometry: nothing here derives from it, it
 * never places a control, and the geometry above is derived from `railResize.ts`
 * in both this file and the app. Its only job is to let the 1.5x report say which
 * direction the number moved — the difference between "this is broken" and "this
 * change made it worse".
 */
const PREVIOUS_ONE_COL_RAIL_WIDTH = 118

/**
 * #2005: the two text scales the TILE fit is measured at.
 *
 * 1.5x is a mainstream Android accessibility setting and nothing upstream runs it.
 * `font_scale` does not reach web text on the test device (measured 1.59994 =
 * 16/10 before and after setting the device scale to 2.0), so the root size is
 * the lever: 188 `font-size` declarations in this app, only 4 of them px-based,
 * so the rest resolve against it.
 */
const TEXT_SCALES = [
  { scale: 1, root: 16 },
  { scale: 1.5, root: 24 },
]

/**
 * #2005: the three-control row's inline budget, read out of the BUILT
 * stylesheet rather than typed here.
 *
 * The band that reorders the collapse control has to switch at exactly the width
 * where the row stops fitting on one line, so the gate needs that width. Writing
 * it down would be the same class of mistake this file already documents twice —
 * a second copy of a stylesheet fact, which goes stale silently and still reports
 * `ok`. So it is parsed out of the compiled CSS, from the two rules that hold the
 * budget between them: the control size the #2005 rule sets from the
 * `--os-rail-onetrio-control` custom property, and the row's own gap and side
 * padding.
 *
 * A parse failure THROWS. A gate that cannot read the geometry it sweeps is a
 * failure and never a skip, and a default here would quietly grade the wrong rule
 * — which is the failure mode of a whole file of hand-copied numbers.
 */
function trioBudgetFromCss(css) {
  const control = /--os-rail-onetrio-control:\s*([\d.]+)rem/.exec(css)
  if (!control) {
    throw new Error(
      'the built stylesheet no longer sets --os-rail-onetrio-control, so this gate ' +
        'cannot read the three-control size it sweeps the wrap boundary against',
    )
  }
  const row =
    /\.os-agent-sidebar \.os-rail-search-row:has\(>:nth-child\(3\)\)\s*\{([^}]*)\}/.exec(css)
  if (!row) {
    throw new Error(
      'the built stylesheet no longer has a .os-rail-search-row:has(> :nth-child(3)) ' +
        'rule, so this gate cannot read the trio budget',
    )
  }
  const px = (value, what) => {
    const rem = /^([\d.]+)rem$/.exec(value.trim())
    if (rem) return Number(rem[1]) * 16
    const abs = /^([\d.]+)px$/.exec(value.trim())
    if (abs) return Number(abs[1])
    throw new Error(`the trio's ${what} is ${JSON.stringify(value)}, which is neither rem nor px`)
  }
  // The minifier drops the leading zero and the space inside `:has( … )`, so
  // `.125rem` and `0.125rem` both appear. Read the number, not the literal text.
  const num = (value) => Number.parseFloat(value)
  const gap = /(?:^|;)\s*gap:\s*([^;]+)/.exec(row[1])
  const padL = /(?:^|;)\s*padding-left:\s*([^;]+)/.exec(row[1])
  if (!gap || !padL) {
    throw new Error(
      `the trio rule is missing a gap or a padding-left, so its content box cannot be ` +
        `computed: ${row[1].trim()}`,
    )
  }
  // Three controls and the two gaps between them. The side padding is NOT in this
  // number: the wrap is compared against the row's CONTENT box, which already has
  // the padding subtracted. Adding it here counted the same 4px twice, which put
  // the predicted boundary 4px above the measured one and made the gate report a
  // phantom drift at four widths. The boundary this produces — a 100px content box
  // is the first that fits, so a 103px container inline size (104px of rail) is the
  // last that wraps — is the number `@container (max-width: 103px)` states.
  return 3 * num(control[1]) * 16 + 2 * px(gap[1], 'gap')
}

const builtCss = readdirSync('dist/assets')
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(`dist/assets/${f}`, 'utf8'))
  .join('\n')

/** #2005: the trio's inline budget, read from the sheet this file just loaded. */
const TRIO_BUDGET_PX = trioBudgetFromCss(builtCss)

// The rail's collapse control, verbatim from SidepaneConceal.tsx's
// `SidebarConcealButton` — the `h-9 w-9` is what makes it 2.25rem, and the
// `os-rail-conceal` hook is what the 1-col search row reorders. Measuring a
// stand-in `btn-xs` here would understate the row by 2px per control, which is
// exactly the budget #1711 spends.
const concealBtn = (extra) =>
  `<button type="button" class="btn btn-ghost btn-sm btn-square min-h-9 min-w-9 h-9 w-9 text-base-content ${extra}" aria-label="Collapse sidebar">${'<svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" fill="none"/></svg>'}</button>`

const searchRow = (withConceal, wrapAdd) => `
  <div class="os-rail-search-row flex items-center gap-1.5 px-3 pb-2 pt-3">
    <button type="button" class="os-rail-search min-w-0 flex-1 cursor-pointer" data-probe="search">
      <svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24"><path d="M11 4a7 7 0 105.2 11.6L21 20" stroke="currentColor" stroke-width="2" fill="none"/></svg>
      <span class="os-rail-search__input os-rail-search__placeholder">Search</span>
      <kbd class="os-rail-search__kbd kbd kbd-xs">/</kbd>
    </button>
    ${wrapAdd ? '<div class="os-add-bot-menu os-rail-add-menu" data-probe="add">' : ''}
    <button type="button" class="os-search-add-btn" data-probe="add" aria-label="Add agent">
      <svg class="h-4 w-4" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2"/></svg>
    </button>
    ${wrapAdd ? '</div>' : ''}
    ${withConceal ? concealBtn('os-rail-conceal').replace('<button', '<button data-probe="conceal"') : ''}
  </div>`

const shell = (width, avatarOnly, wrapAdd = false) => `
<div class="pane" data-width="${width}">
  <aside class="os-agent-sidebar ${avatarOnly ? 'os-agent-sidebar--avatar-only' : ''}" style="width:${width}px" data-avatar-only="${avatarOnly}">
    ${avatarOnly ? `<div class="os-rail-top-toggle" data-probe="top-toggle" data-rail-side="left">${concealBtn('').replace('Collapse sidebar', 'Expand sidebar').replace('<button', '<button data-probe="expand"')}</div>` : ''}
    ${searchRow(!avatarOnly, wrapAdd)}
    <div class="os-fav-grid" data-probe="fav-grid">
      ${[0, 1, 2, 3, 4, 5, 6, 7].map(() => '<div class="os-fav-tile"></div>').join('')}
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
  viewport: { width: 1000, height: 700 },
  hasTouch: true,
})
if (!(await page.evaluate(() => matchMedia('(max-width: 1023px) and (pointer: coarse)').matches))) {
  await browser.close()
  throw new Error('Rail geometry requires a touch-primary tablet viewport')
}
await page.setContent(
  `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>
   ${builtCss}
   body{margin:0;font-family:ui-sans-serif,system-ui,sans-serif}
   .pane{width:var(--w)}
  </style></head><body><div id="host"></div></body></html>`,
  { waitUntil: 'load' },
)

async function measure(width, wrapAdd = false) {
  // `isAvatarOnlyWidth()` in railResize.ts, not a threshold of this file's own.
  // Below the line the collapse control is hoisted out of the row into
  // `.os-rail-top-toggle`, so the row carries two children and the three-control
  // gates below correctly have no subject.
  const avatarOnly = width <= AVATAR_ONLY_WIDTH
  await page.evaluate(
    ([w, html]) => {
      document.getElementById('host').innerHTML = html
      document.querySelector('.pane').style.setProperty('--w', w + 'px')
    },
    [width, shell(width, avatarOnly, wrapAdd)],
  )
  return page.evaluate(
    ([wantAvatarOnly, wantWidth, oneCol]) => {
      const ONE_COL = oneCol
      const pane = document.querySelector('.pane')
      const paneW = pane.getBoundingClientRect().width
      const row = document.querySelector('.os-rail-search-row')
      const rowBox = row.getBoundingClientRect()
      // #2005: the row's own CONTENT box — its border-box width minus its side
      // padding — which is the number the trio's budget has to be compared
      // against. Read from computed values rather than derived from `paneW`, so
      // the wrap-boundary assertion below is measured and not restated.
      const rowCs = getComputedStyle(row)
      const contentBox =
        rowBox.width - parseFloat(rowCs.paddingLeft) - parseFloat(rowCs.paddingRight)
      const kids = [...row.children].map((c) => {
        const r = c.getBoundingClientRect()
        return {
          probe: c.dataset.probe || c.className.slice(0, 22),
          y: Math.round(r.y * 10) / 10,
          bottom: Math.round(r.bottom * 10) / 10,
          x: Math.round(r.x * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          overflowsRight: Math.round((r.right - paneW) * 10) / 10,
        }
      })
      // A "band" is one horizontal strip of the row. Compare vertical
      // INTERVALS, not top edges: `items-center` gives children of different
      // heights different y for the same line, so a 6px y delta is alignment,
      // not a wrap. Two controls share a band when their vertical extents
      // overlap.
      //
      // Bands are then put in READING order -- top band first -- not in DOM
      // order. DOM order and visual order are the whole subject of this harness,
      // so a band list sorted by DOM would silently re-assert the thing being
      // measured. It is the third time in this file that "sort by the thing you
      // did not mean to sort by" has been the bug.
      const bands = []
      for (const k of kids) {
        const hit = bands.find((b) => k.y < b.bottom - 1 && k.bottom > b.y + 1)
        if (hit) {
          hit.y = Math.min(hit.y, k.y)
          hit.bottom = Math.max(hit.bottom, k.bottom)
          hit.members.push(k.probe)
        } else {
          bands.push({ y: k.y, bottom: k.bottom, members: [k.probe] })
        }
      }
      bands.sort((a, b) => a.y - b.y)
      const stacked = bands.length > 1
      const byProbe = Object.fromEntries(kids.map((k) => [k.probe, k]))
      // #1711: the acceptance is that the collapse control is never a control
      // alone on a band -- "alongside Search and +, or with Search alone when
      // they wrap", never a third circle under `+`. `+` wrapping away to a
      // band of its own IS blessed (the issue says so); the collapse control
      // is not, so the orphan gate below is scoped to it.
      //
      // Scoped by GEOMETRY, not by a width. Below 79px two 2.25rem controls plus
      // a gap do not fit, so the row puts one control per line and no band had
      // room for anything; that is the shape, not a decision, and a gate that
      // called it an orphan would be unsatisfiable across the narrowest 8px of
      // the dead zone and would train a reader to ignore it. So the two claims
      // below -- "shares a band with Search" and "is alone on one" -- are only
      // about widths where SOME band is shared, which is exactly where a bad
      // ordering decision can show up.
      const anyBandShared = bands.some((b) => b.members.length > 1)
      const concealBand = byProbe.conceal && bands.find((b) => b.members.includes('conceal'))
      const sharesSearch =
        !byProbe.conceal ||
        !byProbe.search ||
        !anyBandShared ||
        (concealBand?.members.includes('search') ?? false)
      const orphans =
        byProbe.conceal && anyBandShared
          ? bands.filter((b) => b.members.length < 2 && b.members.includes('conceal')).map((b) => b.members[0])
          : []
      // The 1-col detent itself must be a SINGLE band: at the detent the three
      // 2.25rem controls fit one line, so the header matches the wide detents'
      // 56px chrome strip instead of growing into a second row.
      const singleBandAtOneCol = wantWidth === ONE_COL ? bands.length === 1 : null
      // VISUAL reading order, band by band, against SOURCE order.
      //
      // Every other read here is a box or a band, and a band cannot see an
      // order: at the one-column detent the three controls share one band, so
      // "did the reorder fire" is invisible to bands.length, to rowH and to the
      // overflow checks. Only the rendered x can tell -- and it was the one
      // thing the harness had and did not ask.
      //
      // Ordering has to be done PER BAND, not across the row: once the row
      // wraps, a control on the second line has an x that says nothing about
      // where it reads, and a flat x-sort of all three produces an order nobody
      // sees. `search add | conceal` and `search conceal | add` are the same
      // left edge either way.
      //
      // `getComputedStyle().order` is not the answer either: it reports what the
      // STYLESHEET asked for, which is the same number whether or not the query
      // matched. x and y are what the renderer did with it.
      const bandOrder = bands
        .map((b) => b.members.slice().sort((p, q) => byProbe[p].x - byProbe[q].x).join(' '))
        .join('|')
      return {
        paneW,
        avatarOnly: wantAvatarOnly,
        rowH: Math.round(rowBox.height * 10) / 10,
        rowRightOverflow: Math.round((rowBox.right - paneW) * 10) / 10,
        contentBox: Math.round(contentBox * 10) / 10,
        kids,
        bands: bands.map((b) => `${b.members.join(' + ')} @y${b.y}`),
        stacked,
        anyBandShared,
        sharesSearch,
        orphans,
        singleBandAtOneCol,
        bandOrder,
        sourceOrder: kids.map((k) => k.probe).join(' '),
      }
    },
    [avatarOnly, width, ONE_COL_RAIL_WIDTH],
  )
}

/**
 * The visual reading order the row is allowed to have, as a function of width.
 *
 * ONE rule, and it has no floor: the collapse control LEADS the row at every
 * width below the one-column detent, and TRAILS it at the detent and above.
 *
 * Below the detent the row cannot always hold the trio on one line, so something
 * has to give, and the two options are not equal. `+` wrapping away to a band of
 * its own is the outcome #1711 blesses, and it is also the one that leaves the
 * collapse control welded to Search. The collapse control wrapping away instead
 * is the orphan #1711 exists to prevent -- a third circle under Search, on the
 * pane's only route back. So the control that leads is the one that must not be
 * the one left alone.
 *
 * Above the detent nothing wraps, so the reorder buys nothing and only moves the
 * pane's three primary controls away from source order -- one pixel from a width
 * that does keep them. That half is the one no band count can see: at the detent
 * all three controls share one band, so `bands.length`, the row height and the
 * overflow checks all pass while the order is wrong.
 *
 * There is deliberately no FLOOR here either, because there is none in
 * `index.css`. The stylesheet scopes the reorder with `:has(> :nth-child(3))` --
 * the row actually carrying three children -- rather than with a width, and at
 * the ultra-compact tier the collapse control is hoisted out of the row entirely,
 * so the row carries two and the rule cannot match however narrow the rail gets.
 * A floor in either place is a second copy of that fact, and the copy that was a
 * pixel out is exactly what this gate spent the day red on.
 *
 * The claim is WHICH CONTROL LEADS, not where the wrap falls: at 117 the trio
 * fits one line and at 79..116 it does not, so "collapse leads" has to read the
 * same at both or the gate is measuring a coincidence.
 */

/** Every way this measurement can fail, as data rather than as prose. */
function failuresAt(width, m) {
  const bad = []
  if (m.rowRightOverflow > 0.5) bad.push('row overflows the rail')
  // At ultra-compact the collapse control is hoisted out of the row into
  // `.os-rail-top-toggle`, so the row legitimately carries two controls.
  if (m.kids.some((k) => k.probe === 'conceal')) {
    if (!m.sharesSearch) bad.push('collapse is NOT on the search band')
    if (m.orphans.length) bad.push(`collapse orphaned: ${m.orphans.join(', ')}`)
    if (m.singleBandAtOneCol === false) bad.push('1-col detent is not a single band')

    // #2005: WHERE THE TRIO WRAPS, asserted against the row's own budget.
    //
    // This used to be implied rather than checked. The leader rule below said
    // "below the one-column detent the collapse control leads", which is a proxy
    // for "wherever the row wraps, the collapse control leads" — and the two are
    // only the same rule while the wrap boundary happens to sit at the detent.
    //
    // #2005 broke that coincidence. The one-column band now sizes its three
    // controls at 2rem, so the trio's budget is 3x32 + 2x2 + 2x2 = 104px, and the
    // last rail width at which the row still wraps is 104 (a 103px content box) —
    // SEVEN pixels below the 112px detent. At 105..111 the row fits one line, the
    // reorder correctly does not apply, and the controls read in source order.
    //
    // So the boundary is now measured and compared to the budget. Two things are
    // asserted, and neither is a relaxation of the old one:
    //
    //   1. the measured wrap boundary equals the budget's, so a control size, gap
    //      or padding that drifts moves this gate rather than silently widening
    //      the band;
    //   2. wherever the row DOES wrap, the collapse control leads — which is the
    //      orphan invariant, and it is now checked at the widths that wrap rather
    //      than at a width range that used to coincide with them.
    //
    // `stacked` is read from measured band geometry (vertical extents of the
    // rendered boxes), which the `order` property does not influence, so this is
    // not a checker comparing its input against its own output: an `order` that
    // stopped being applied would still be measured as "wrapped".
    const shouldWrap = m.contentBox < TRIO_BUDGET_PX
    if (m.stacked !== shouldWrap) {
      bad.push(
        `${width}px: the row ${m.stacked ? 'wraps' : 'fits on one line'} but its ${m.contentBox}px ` +
          `content box says it should ${shouldWrap ? 'wrap' : 'fit'} against the ${TRIO_BUDGET_PX}px ` +
          'three-control budget — a control size, gap or padding has drifted',
      )
    }

    // Visual reading order, read off x band by band. This is the assertion the
    // band-count checks above cannot make: at every width where all three
    // controls share one band, a reorder there changes nothing a band can see.
    const leader = m.bandOrder.split('|')[0].split(' ')[0]
    // The collapse control leads exactly where the row wraps and the `+` does not
    // — which is the whole point of the reorder, and is checked at every
    // REACHABLE width rather than a range chosen to match one geometry.
    const wantLeader = shouldWrap ? 'conceal' : 'search'
    if (leader !== wantLeader) {
      bad.push(
        `${width}px leads with ${leader}, not ${wantLeader} — where the trio wraps the ` +
          'collapse control has to lead, because it is the control that must not be ' +
          'left alone on a band, and where it does not wrap the reorder buys nothing ' +
          'and has to leave source order alone',
      )
    }
    if (!shouldWrap && m.bandOrder !== 'search add conceal') {
      bad.push(
        `${width}px reads ${m.bandOrder} end to end, not source order (search add conceal) — ` +
          'the reorder buys nothing where nothing wraps',
      )
    }
  }
  return bad
}

console.log('='.repeat(108))
console.log('RAIL TOP CHROME — real-renderer geometry (built CSS, Chrome)')
console.log('='.repeat(108))
console.log(
  '\n' +
    'detent'.padEnd(24) +
    'avatarOnly'.padEnd(12) +
    'bands'.padEnd(46) +
    'rowH'.padEnd(8) +
    'overflowX'.padEnd(11) +
    'reading order'.padEnd(24) +
    'verdict',
)
console.log('-'.repeat(108))

const failures = []
// The shipped rail skips the single-column band. Exercise every reachable
// snap point at the shipped text size, with the real add-menu wrapper.
const rootPx = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
if (!(rootPx > 0)) throw new Error('Could not measure the rail root font size')
for (const width of railSnapPointsForPins(4, 2, rootPx).filter((w) => w > 0)) {
  const m = await measure(width, true)
  const bad = failuresAt(width, m)
  if (bad.length) failures.push({ d: `current rail ${width}px`, bad })
  console.log(`current rail ${width}px, root ${rootPx}px: ${m.bandOrder}`)
}
// Keep the original 16px calibration and every intermediate wrap assertion.
// Its fixed detents and trioBudgetFromCss both use this same reference size.
await page.evaluate(() => { document.documentElement.style.fontSize = '16px' })
for (const d of DETENTS) {
  const m = await measure(d.width)
  const bad = failuresAt(d.width, m)
  if (bad.length) failures.push({ d: d.name, bad })
  console.log(
    d.name.padEnd(24) +
      String(m.avatarOnly).padEnd(12) +
      (m.stacked ? m.bands.join(' | ') : 'one band').padEnd(46) +
      String(m.rowH).padEnd(8) +
      String(m.rowRightOverflow).padEnd(11) +
      m.bandOrder.padEnd(26) +
      (bad.length ? 'FAIL: ' + bad.join('; ') : 'ok'),
  )
  for (const k of m.kids) {
    console.log(
      '    '.padEnd(24) +
        `${k.probe}: y=${k.y} x=${k.x} w=${k.w}` +
        (k.overflowsRight > 0.5 ? `  overflows rail by ${k.overflowsRight}px` : ''),
    )
  }
}

console.log('\n' + '='.repeat(96))
console.log(
  `DEAD ZONE — ${DEAD_ZONE[0]}..${DEAD_ZONE[DEAD_ZONE.length - 1]}px (every whole pixel ` +
    `above the ${AVATAR_ONLY_WIDTH}px avatar-only line, below the ${ONE_COL_RAIL_WIDTH}px detent)`,
)
console.log('='.repeat(108))
console.log(
  'width'.padEnd(9) +
    'avatarOnly'.padEnd(12) +
    'bands'.padEnd(46) +
    'rowH'.padEnd(8) +
    'overflowX'.padEnd(11) +
    'reading order'.padEnd(24) +
    'verdict',
)
for (const w of DEAD_ZONE) {
  const m = await measure(w)
  const bad = failuresAt(w, m)
  if (bad.length) failures.push({ d: `${w}px dead zone`, bad })
  console.log(
    String(w).padEnd(9) +
      String(w <= AVATAR_ONLY_WIDTH).padEnd(12) +
      (m.stacked ? m.bands.join(' | ') : 'one band').padEnd(46) +
      String(m.rowH).padEnd(8) +
      String(m.rowRightOverflow).padEnd(11) +
      m.bandOrder.padEnd(26) +
      (bad.length ? 'FAIL: ' + bad.join('; ') : 'ok'),
  )
}

/**
 * #2005 — does the pinned TILE fit, at 1.0x and 1.5x text?
 *
 * A second, separate measurement because it is a different question with a
 * different failure mode. The row above asks "in what ORDER do three controls
 * read" and answers it from x. This asks "does the 5.25rem tile fit inside a
 * px-wide rail", and the answer depends on the TEXT SCALE, which nothing above
 * varies.
 *
 * The scale axis is not decoration. `FAV_TILE_TRACK_PX` is a rem length and
 * `ONE_COL_RAIL_WIDTH` is a px number, so the two obey different rules: the tile
 * is 84px at a 16px root and 126px at a 24px one, while the rail stays 112px.
 * A sweep at 1.0x therefore cannot see the 1.5x case at all, and a 1.5x case
 * measured by rescaling a 1.0x number would be fiction — which is why the root
 * size is set on <html> after load, re-resolving every rem in the compiled
 * cascade, the same lever `measure-mobile-chrome-1917.mjs` uses.
 *
 * THE DOM IS THE RAIL'S OWN, and getting that wrong is not cosmetic: the grid is
 * a direct flex child of `.os-agent-sidebar`, NOT inside `.os-rail-scroller`
 * (RailSections.tsx renders the grid as a sibling of the scroller's wrapper).
 * A probe that nests it in the scroller adds that scroller's `px-2` and its
 * `scrollbar-gutter: stable` reserve to the chrome, and then measures a 27px
 * chrome where the app has 1px — and "fixes" a problem that does not exist. The
 * `shell()` above already nests it correctly and this reuses it.
 */
async function measureTile(width, root) {
  await page.evaluate((r) => {
    document.documentElement.style.fontSize = `${r}px`
  }, root)
  await page.evaluate(
    ([w, html]) => {
      document.getElementById('host').innerHTML = html
    },
    // `false` for avatarOnly: the tile section is about the ONE-COLUMN and wider
    // tiers, and the ultra-compact tier replaces the tile's own box with a
    // 2.25rem row rhythm (see `.os-agent-sidebar--avatar-only .os-fav-tile`),
    // so measuring it here would grade a different component.
    [width, shell(width, false)],
  )
  return page.evaluate(() => {
    const aside = document.querySelector('.os-agent-sidebar')
    const grid = document.querySelector('.os-fav-grid')
    const tile = grid.querySelector('.os-fav-tile')
    const ab = aside.getBoundingClientRect()
    const gb = grid.getBoundingClientRect()
    const tb = tile.getBoundingClientRect()
    const cs = getComputedStyle(grid)
    const tracks = cs.gridTemplateColumns.split(' ').filter(Boolean)
    return {
      root: parseFloat(getComputedStyle(document.documentElement).fontSize),
      railW: +ab.width.toFixed(1),
      gridContentW: +gb.width.toFixed(1),
      cols: tracks.length,
      tile: +tb.width.toFixed(1),
      tileH: +tb.height.toFixed(1),
      // Positive = the tile's right edge is PAST the rail's right edge.
      overRail: +(tb.right - ab.right).toFixed(1),
      overGrid: +(tb.right - gb.right).toFixed(1),
      squareDelta: +Math.abs(tb.width - tb.height).toFixed(2),
    }
  })
}

console.log('\n' + '='.repeat(108))
console.log(
  '#2005 PINNED TILE FIT — real-renderer geometry (built CSS, Chrome), 1.0x AND 1.5x text',
)
console.log('='.repeat(108))
console.log(
  `\ngeometry: track=${FAV_TILE_TRACK_PX} margin=${FAV_GRID_MARGIN_PX} chrome=${RAIL_CHROME_PX} ` +
    `oneCol=${ONE_COL_RAIL_WIDTH}px (was ${PREVIOUS_ONE_COL_RAIL_WIDTH}px)`,
)

const reported = []
for (const { scale, root } of TEXT_SCALES) {
  console.log(
    `\n${'-'.repeat(108)}\ntext ${scale}x — root ${root}px, so the tile is 5.25rem = ${5.25 * root}px ` +
      `while the rail is a px width\n${'-'.repeat(108)}`,
  )
  console.log(
    'railW'.padEnd(9) +
      'tier'.padEnd(16) +
      'gridContent'.padEnd(13) +
      'cols'.padEnd(6) +
      'tile'.padEnd(8) +
      'square?'.padEnd(9) +
      'overRail'.padEnd(10) +
      'overGrid'.padEnd(9) +
      'verdict',
  )
  for (const d of DETENTS) {
    // The ULTRA-COMPACT tier is excluded, and not by skipping: at that tier the
    // app REPLACES the tile's box rather than sizing it.
    // `.os-agent-sidebar--avatar-only .os-fav-tile` sets `width: auto; height:
    // 2.25rem; padding: 0` and hides the name, so the element measured there is a
    // row-rhythm avatar, not the labelled pinned tile this section is about.
    // Grading it against the 5.25rem fit would report a failure for a component
    // the app has already restyled — which is how a gate starts crying wolf. The
    // row sweep above already covers the ultra-compact tier's own geometry, and
    // `measure-rail-tier.mjs` sweeps that tier's contents.
    if (d.width <= AVATAR_ONLY_WIDTH) {
      console.log(
        String(d.width).padEnd(9) +
          d.name.split(' ')[0].padEnd(16) +
          '—'.padEnd(13) +
          '—'.padEnd(6) +
          '—'.padEnd(8) +
          '—'.padEnd(9) +
          '—'.padEnd(10) +
          '—'.padEnd(9) +
          'n/a — the avatar-only tier restyles the tile to a 2.25rem row rhythm',
      )
      continue
    }
    const m = await measureTile(d.width, root)
    const bad = []
    // The SQUARE is checked first, and at both scales, because it is what a
    // track-or-tile clamp breaks: `min(5.25rem, 100%)` on the tile renders it
    // 84x67.8 at 1.0x, i.e. no longer a square, at EVERY width. That was
    // measured in this file's own terms rather than assumed, and it is why the
    // 1.5x overflow below is reported rather than clamped away.
    if (m.squareDelta > 0.5) bad.push(`tile is not square (${m.tile}x${m.tileH})`)
    const fits = m.overRail <= 0
    if (scale === 1 && !fits) {
      // At 1.0x the fit is real and a narrowing can genuinely break it, so it
      // GATES.
      bad.push(`tile overflows the rail by ${m.overRail}px at 1.0x text`)
    }
    if (scale === 1.5 && !fits) {
      // At 1.5x the tile is 126px and the rail is 112px: the tile cannot fit at
      // ANY rail width below 126 + margins + chrome, so this is arithmetic, not
      // a consequence of the narrowing. Measured on PRISTINE origin/main at the
      // old 118px detent the same overflow is +26px, so the narrowing moved an
      // already-broken number by exactly the 6px it removed.
      //
      // Reported rather than failed, and reporting is not passing: the number is
      // printed with the baseline it regressed from on every run. Gating it would
      // mean a red gate for a defect this issue does not claim to fix, and
      // "fixing" it with a clamp costs the tile's squareness — a documented
      // do-not-regress item. That tradeoff is stated rather than taken silently.
      reported.push(
        `root ${root}px @ ${m.railW}px rail: tile ${m.tile}px overflows the rail by ` +
          `${m.overRail}px (pre-existing; the ${PREVIOUS_ONE_COL_RAIL_WIDTH}px detent overflowed ` +
          'by 26px on pristine origin/main)',
      )
    }
    if (bad.length) failures.push({ d: `${d.name} tile @${scale}x`, bad })
    console.log(
      String(m.railW).padEnd(9) +
        d.name.split(' ')[0].padEnd(16) +
        String(m.gridContentW).padEnd(13) +
        String(m.cols).padEnd(6) +
        String(m.tile).padEnd(8) +
        (m.squareDelta <= 0.5 ? 'yes' : 'NO').padEnd(9) +
        String(m.overRail).padEnd(10) +
        String(m.overGrid).padEnd(9) +
        (bad.length ? 'FAIL: ' + bad.join('; ') : fits ? 'fits' : 'overflows (reported)'),
    )
  }
}

if (reported.length) {
  console.log(`\n${'='.repeat(108)}`)
  console.log('PRE-EXISTING 1.5x TILE OVERFLOW — reported on every run, not passed, and not fixed here:')
  for (const r of reported) console.log(`  ${r}`)
  console.log(
    '\n  WHY IT IS NOT CLAMPED AWAY. The tile is `5.25rem` and the rail is a px width,\n' +
      '  so at a 24px root the tile is 126px and the one-column rail is 112px: the\n' +
      '  tile cannot fit at any width below 126 + margins + chrome. Measured in this\n' +
      '  harness at both scales and every detent, `min(5.25rem, 100%)` on the TRACK\n' +
      '  alone changes nothing (the tile\'s own `width: 5.25rem` wins over its track),\n' +
      '  and on the TILE it renders 84x67.8 at 1.0x — no longer a square, at every\n' +
      '  width, which is a documented do-not-regress item. So the square is kept and\n' +
      '  the overflow is reported with its baseline. Closing it properly means\n' +
      '  stating the tile track in px rather than rem, which is a separate change\n' +
      '  with its own acceptance — not something to smuggle into a width change.',
  )
}

await browser.close()
console.log(
  '\n' +
    (failures.length
      ? `FAIL (${failures.length}): ` + failures.map((f) => `${f.d} — ${f.bad.join('; ')}`).join(' | ')
      : 'PASS: the collapse control shares a band with Search at every width, no band is an orphan, the controls read in the order their width calls for, no row overflows the rail, and the pinned tile is a square that fits inside the rail at 1.0x text at every detent (the 1.5x overflow above is reported, and is pre-existing)'),
)
process.exit(failures.length ? 1 : 0)

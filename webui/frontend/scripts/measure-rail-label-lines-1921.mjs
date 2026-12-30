#!/usr/bin/env node
/**
 * #1921 — a rail agent label occupies exactly ONE line box, at every tier.
 *
 * The ticket asks for "no orphan last letter": an agent name under a rail icon
 * must never wrap mid-word — either it truncates with an ellipsis or it wraps
 * only on whitespace. This measures the wrap, in real Chromium, at every width
 * the rail can actually rest at.
 *
 * ## What the report said, and what is there
 *
 * Not reproducible, and the measurement is the answer rather than a fix. Every
 * rail label surface — the row name (`.os-rail-row-name`, on the agent, team
 * and remote rows alike), the pinned tile's name (`.os-fav-tile__name`) and the
 * section header's name (`.os-rail-section-name`) — carries
 * `white-space: nowrap` + `text-overflow: ellipsis` + `overflow: hidden`, so a
 * long name TRUNCATES. Line-box counts below are 1 for every name at every
 * width, including a 34-character unbreakable token, and every truncated label
 * reports `scrollWidth > clientWidth` with `text-overflow: ellipsis`.
 *
 * The two mechanisms that could produce a mid-word break both lived on the
 * pinned tile and both are gone:
 *
 *   - `word-break: break-word` (#1071), which breaks a token with no spaces in
 *     it so it fits a box — on a 5.25rem tile that is a mid-word break by
 *     construction;
 *   - the `-webkit-line-clamp: 2` box (#934), which is what gave the tile a
 *     second line to break into.
 *
 * #1898 removed them (`display: block` + `nowrap` + `ellipsis`, the same cut the
 * row already had), and that change landed AFTER this report was filed: the
 * issue is timestamped 01:37Z and the two rail truncation fixes merged later
 * the same day. So the report described a real state of the sheet that the rail
 * no longer has. This file is what keeps it that way — the same sheet, the same
 * DOM, at every tier, is a cheap thing to re-run after the next rail edit.
 *
 * ## Which widths, and why each one
 *
 * The widths are the resizer's own detent ladder — `RAIL_SNAP_POINTS` from
 * `src/lib/railResize.ts` is imported, not retyped, so a tier that moves cannot
 * quietly drop out of this measurement. Read against that module:
 *
 *   0    COLLAPSED_RAIL_WIDTH   — no rail
 *   52   COLLAPSE_SNAP_THRESHOLD — the frontier of the collapse zone; a drag
 *        releases to 0 below it and to the ultra-compact tier at or above it
 *   70   AVATAR_ONLY_THRESHOLD  — the ultra-compact tier: the label is gone
 *   88   the pre-#1875 tier. No longer reachable (`loadRailWidth` lifts every
 *        stored width in (70, 118) to 118) but `isAvatarOnlyWidth(88)` is false,
 *        so if the snap physics ever changes this is a live labelled width and
 *        the narrowest one — the name sits on its 2.5rem floor here
 *   118  ONE_COL_RAIL_WIDTH     — the one-column detent, the narrowest width a
 *        drag or a restored width can settle on with a label rendered
 *   210 / 302 / 394             — the 2/3/4-column pinned-grid detents
 *   420  MAX_RAIL_WIDTH         — the free-track ceiling
 *
 * MEASURE THE BUILT BUNDLE (`src/index.css` still carries `@tailwind`, so a
 * harness pointed at the raw source reports confident nonsense):
 *
 *   npm run build && node scripts/measure-rail-label-lines-1921.mjs
 *
 * Exits non-zero on any label that occupies more than one line box, or that
 * truncates without an ellipsis, and prints `OS_1921_JSON=` for cross-build
 * comparison, the same contract `measure-rail-tier.mjs` uses.
 *
 * ── PHASE 2 — #2047: the discussion index drawn on a rail row's seat face ──
 *
 * A chat is its own rail row (`railChatRows.ts`), so a seat with several
 * discussions is several adjacent rows carrying the same face, and
 * `lib/seatInstances` numbers the secondary ones. That numeral is painted on
 * the avatar slot's bottom-right corner — the corner the #1726 chat glyph
 * already held, which the number replaces rather than stacks with — and NONE of
 * that is decidable in jsdom or in a declaration:
 *
 *   - the overlay is `position: absolute`, so where it lands depends on a
 *     containing block that only a layout engine resolves. If
 *     `.os-agent-row__avatar-slot` stopped being the positioning context, the
 *     badge would silently re-anchor to `.os-agent-row-wrap` and sit on the
 *     row's corner instead of the face's, and every other assertion here would
 *     still pass;
 *   - the face is a FIXED 32px (`AVATAR_SIZE_PX.sm` in
 *     `components/AgentAvatar.tsx`) while the slot around it is `rem`-based, so
 *     the overlay's share of the face changes with the text scale. The row in
 *     this phase uses the real 32px rather than the `2rem` the label fixture
 *     uses, because the two differ by half at 1.5× and this is the measurement
 *     where that difference is the answer;
 *   - `#12` is the worst case, not a hypothetical: it is the widest numeral a
 *     single seat can produce, and it is the one nobody draws by hand.
 *
 * So phase 2 asserts, at every reachable tier × both text scales × both
 * schemes: the overlay stays inside the pane and inside the row's own band; it
 * never reaches the name; the row is exactly as wide with `#12` as with the
 * glyph it replaced (the overlay is width-neutral by construction, and a
 * numeral that took width from the name would be a #1309 regression); the row
 * keeps a >=24px hit target; `.os-agent-row:focus-visible` still paints a ring
 * that a real engine reports; and the numeral's own contrast clears 4.5:1 in
 * both schemes.
 *
 * WHY THIS FILE AND NOT A NEW HARNESS
 * -----------------------------------
 * `measureGates.mjs` holds the accounting, and
 * `tests/unit/test_measure_gate_registry.py` fails when a `measure-*.mjs` on
 * disk is in neither `GATES` nor `MANUAL` — so a new harness cannot honestly be
 * registered without editing the registry, which is another lane's file. Phase 2
 * therefore lives inside a gate that already runs on every `npm run measure:ci`,
 * which is the stronger place for it: a measurement in a gate nobody invokes is
 * the failure mode that file documents at length.
 */
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

import {
  AVATAR_ONLY_THRESHOLD,
  COLLAPSE_SNAP_THRESHOLD,
  MAX_RAIL_WIDTH,
  ONE_COL_RAIL_WIDTH,
  RAIL_SNAP_POINTS,
  isAvatarOnlyWidth,
} from '../src/lib/railResize.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIST = resolve(HERE, '../dist/assets')

/**
 * `supercalifragilisticexpialidocious` is the load-bearing name: 34 characters
 * with no whitespace anywhere in it, so any `word-break: break-*` or
 * `overflow-wrap: anywhere` on the label shows up as a mid-word break rather
 * than as a legal wrap. `OpenMousBot` is the reported name; the rest bracket
 * it (a name that fits, a name with a space, a name long enough to need the
 * truncation path at every tier).
 */
const NAMES = [
  'OpenMousBot',
  'Operating Swarm (release)',
  'Ana',
  'Engineering Lead',
  'supercalifragilisticexpialidocious',
]

/** The pre-#1875 tier, which the snap physics no longer reaches. */
const PREVIOUS_TIER = 88

/**
 * The widths, read off the resizer's own detent ladder
 * (`RAIL_SNAP_POINTS`) rather than a list written here, so a tier that moves
 * cannot quietly drop out of this measurement. Two widths are added: the
 * collapse frontier (52), which is the boundary the ladder steps across, and
 * the pre-#1875 tier (88), the narrowest width that is not avatar-only —
 * unreachable today, because `loadRailWidth` lifts every stored width in
 * (70, 118) to 118, but live the moment that changes, and at 88 the name sits
 * on the 2.5rem floor of the label column.
 */
const TIER_LABELS = new Map([
  [COLLAPSE_SNAP_THRESHOLD, 'collapse frontier'],
  [PREVIOUS_TIER, 'pre-#1875 tier'],
  [ONE_COL_RAIL_WIDTH, 'one-column'],
  [MAX_RAIL_WIDTH, 'ceiling'],
])
const WIDTHS = [
  [COLLAPSE_SNAP_THRESHOLD, 'collapse frontier'],
  [PREVIOUS_TIER, 'pre-#1875 tier'],
  ...RAIL_SNAP_POINTS.map((width) => [
    width,
    TIER_LABELS.get(width) ??
      (width === 0 ? 'collapsed' : width <= AVATAR_ONLY_THRESHOLD ? 'ultra-compact' : `${width}px detent`),
  ]),
]

const builtCss = readdirSync(DIST)
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(resolve(DIST, f), 'utf8'))
  .join('\n')

const face = `<span class="os-agent-avatar" style="border-radius:999px;background:var(--color-base-300);width:2rem;height:2rem"></span>`

/**
 * The rail's DOM, copied from `sidebar/RailSections.tsx`,
 * `sidebar/rowsRender.tsx` and `components/RailSectionHeader.tsx`. Keep them in
 * step: if the components' classNames change, update this file or the
 * measurement is fiction.
 */
const rail = (width, names) => `
<div class="pane" style="width:${width}px">
  <aside class="os-agent-sidebar ${isAvatarOnlyWidth(width) ? 'os-agent-sidebar--avatar-only' : ''}" data-width="${width}"
         style="width:${width}px;height:900px;position:relative;display:flex;flex-direction:column">
    <div class="relative min-h-0 flex-1 flex flex-col">
      <nav class="os-rail-scroller min-h-0 flex-1 overflow-y-auto px-2 pb-4" data-probe="scroller">
        <div class="os-agent-list" data-probe="list">
          <div class="os-fav-grid" data-probe="fav-grid">
            ${names
              .map(
                (n) => `<div class="os-fav-tile" data-probe="fav-tile">
                  <span class="os-fav-tile__face" style="width:2.25rem;height:2.25rem">${face}</span>
                  <span class="os-fav-tile__name" title="${n}" data-label="pin">${n}</span>
                </div>`,
              )
              .join('')}
          </div>
          <ul class="os-rail-sections space-y-1">
            <li class="os-rail-section" data-probe="section">
              <div class="os-rail-section-header group/section" data-testid="rail-section-header">
                <button type="button" class="os-rail-section-header__btn" aria-expanded="true" aria-label="Collapse Engineering (5)">
                  <span class="os-rail-section-name" data-testid="rail-section-name" data-label="section">${names[0]}</span>
                  <span class="os-rail-section-tail" data-testid="rail-section-tail">5</span>
                </button>
              </div>
              <ul class="os-agent-list">
                ${names
                  .map(
                    (n) => `<li><div class="os-agent-row-wrap" data-role="skeptic">
                  <a href="#x" class="os-agent-row group/row" data-agent-id="x" title="${n}">
                    <span class="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">${face}</span>
                    <span class="os-agent-row__label-col min-w-0 flex-1">
                      <span class="flex min-w-0 flex-col gap-0.5">
                        <span class="os-rail-name-line text-sm font-semibold leading-5">
                          <span class="os-rail-row-name" title="${n}" data-testid="rail-agent-name" data-label="row">${n}</span>
                        </span>
                      </span>
                    </span>
                  </a>
                </div></li>`,
                  )
                  .join('')}
              </ul>
            </li>
          </ul>
        </div>
      </nav>
    </div>
  </aside>
</div>`

/* ── phase 2 (#2047): the discussion index on a rail row's seat face ────── */

/**
 * The seat face's real size. `components/AgentAvatar.tsx` resolves `sm` through
 * `AVATAR_SIZE_PX` to an inline pixel width, so the face does NOT scale with the
 * root the way the `rem` slot around it does. The label fixture above uses a
 * `2rem` face, which is the same number at 1.0x and half the truth at 1.5x;
 * this fixture states the real one, because the overlay's share of the face is
 * the measurement.
 */
const SEAT_FACE_PX = 32

/**
 * The marks a phase-2 row can carry: the #1726 glyph, which the index
 * REPLACES rather than joins, and the widest numeral one seat's live chats can
 * produce. `#12` is not a hypothetical — it is the two-digit case that covers a
 * third of a 32px face, and the one nobody draws by hand.
 */
const INDEX_CASES = [
  { id: 'glyph', index: null, text: null },
  { id: 'index-2', index: '2', text: '#2' },
  { id: 'index-12', index: '12', text: '#12' },
]

/** The #1726 chat glyph, verbatim from `sidebar/rowsRender.tsx`. */
const CHAT_GLYPH = `
<span class="os-rail-chat-badge pointer-events-none absolute -bottom-0.5 -right-0.5 z-10 inline-flex items-center justify-center rounded-full bg-base-100 text-base-content ring-1 ring-base-300"
      data-testid="rail-chat-badge" aria-hidden="true">
  <svg class="h-2.5 w-2.5" stroke-width="2.5" width="10" height="10" viewBox="0 0 24 24" fill="none"
       stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
</span>`

/** The index overlay, verbatim from `components/SeatInstanceBadge.tsx`. */
const SEAT_INSTANCE = (index, text) => `
<span class="pointer-events-none absolute -bottom-0.5 -right-0.5 z-10">
  <span aria-hidden="true" data-testid="os-seat-instance-badge" data-seat-instance="${index}"
        data-seat-instance-total="12"
        class="block rounded-full border border-base-100 bg-base-content px-1 text-[9px] font-semibold leading-tight text-base-100">${text}</span>
  <span class="sr-only" data-testid="os-seat-instance-label">Alpha — discussion ${index} of 12</span>
</span>`

/**
 * One CHAT row, copied from `sidebar/rowsRender.tsx`'s `renderAgentRow`. Kept in
 * step with that component: if its classNames change, update this file or the
 * measurement is fiction. `rail(width, names)` above is the seat-row fixture;
 * this is the row the #2047 change is about.
 *
 * The long unbreakable session title is the load-bearing string, for the reason
 * `NAMES` states: it is the case where the name would be cut if the overlay had
 * taken any width from it.
 */
const chatRail = (width, indexCase) => `
<div class="pane" style="width:${width}px">
  <aside class="os-agent-sidebar ${isAvatarOnlyWidth(width) ? 'os-agent-sidebar--avatar-only' : ''}" data-width="${width}"
         style="width:${width}px;height:900px;position:relative;display:flex;flex-direction:column">
    <div class="relative min-h-0 flex-1 flex flex-col">
      <nav class="os-rail-scroller min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <div class="os-agent-list"><ul class="os-agent-list"><li>
          <div class="os-agent-row-wrap" data-role="default">
            <a href="/chat?blueprint=alpha&amp;session=s2" class="os-agent-row group/row"
               data-agent-id="chat:alpha:s2" data-chat-row="true"
               aria-label="Chat with Alpha: supercalifragilisticexpialidocious, discussion ${indexCase.index ?? ''} of 12"
               tabindex="0">
              <span class="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">
                ${indexCase.index ? SEAT_INSTANCE(indexCase.index, indexCase.text) : CHAT_GLYPH}
                <span class="os-agent-avatar" data-probe="face"
                      style="border-radius:999px;background:var(--color-base-300);width:${SEAT_FACE_PX}px;height:${SEAT_FACE_PX}px"></span>
              </span>
              <span class="os-agent-row__label-col min-w-0 flex-1">
                <span class="flex min-w-0 flex-col gap-0.5">
                  <span class="os-rail-name-line text-sm font-semibold leading-5">
                    <span class="os-rail-row-name" title="supercalifragilisticexpialidocious">supercalifragilisticexpialidocious</span>
                    <span class="os-rail-slot relative flex shrink-0 items-center" data-testid="rail-row-slot">
                      <span class="os-rail-timestamp os-rail-slot__time" data-testid="rail-row-timestamp">4m</span>
                    </span>
                  </span>
                </span>
                <span class="mt-0.5 flex min-w-0 items-center justify-between gap-1.5 text-xs text-base-content/45">
                  <span class="block truncate min-w-0 flex-1">Chat with Alpha — the last message in this thread</span>
                </span>
              </span>
            </a>
          </div>
        </li></ul></div>
      </nav>
    </div>
  </aside>
</div>`

/**
 * One measurement of the overlay's geometry, contrast and focus ring.
 *
 * A real function, not a template string, because `page.evaluate` serialises a
 * function's SOURCE and calls it in the page — a string would be evaluated as an
 * expression and hand back the function itself. Everything it needs is therefore
 * declared inside it: Playwright sends the body, not this module's scope.
 *
 * The contrast maths is WCAG relative luminance, read from the browser's own
 * computed colours. The numeral is `text-base-100` on a `bg-base-content` pill —
 * the same pair the transcript's overlay uses — and measuring it here is what
 * says the rail did not reach for a raw hex on the way.
 */
const OVERLAY_PROBE = () => {
  const parse = (value) => {
    const nums = value.match(/-?[\d.]+/g)
    if (!nums || nums.length < 3) return null
    return nums.slice(0, 3).map((n) => parseFloat(n))
  }
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((c) => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a, b) => {
    const la = lum(a)
    const lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      left: +r.left.toFixed(2), right: +r.right.toFixed(2),
      top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2),
      w: +r.width.toFixed(2), h: +r.height.toFixed(2),
    }
  }
  const pane = document.querySelector('.os-agent-sidebar')
  const row = document.querySelector('.os-agent-row')
  const slot = document.querySelector('.os-agent-row__avatar-slot')
  const face = document.querySelector('[data-probe="face"]')
  const mark =
    document.querySelector('[data-testid="os-seat-instance-badge"]') ||
    document.querySelector('[data-testid="rail-chat-badge"]')
  const name = document.querySelector('.os-rail-row-name')
  const labelCol = document.querySelector('.os-agent-row__label-col')
  const markStyle = mark ? getComputedStyle(mark) : null
  const markBg = markStyle ? parse(markStyle.backgroundColor) : null
  const markFg = markStyle ? parse(markStyle.color) : null
  // The focus ring is only real if a layout engine reports it, so this reads the
  // computed outline AFTER focusing the row. jsdom cannot answer it at all: no
  // layout, no cascade, only the attributes.
  row.focus()
  const rowStyle = getComputedStyle(row)
  const outlineVisible =
    rowStyle.outlineStyle !== 'none' &&
    parseFloat(rowStyle.outlineWidth) >= 2 &&
    !/rgba\(0, 0, 0, 0\)|transparent/.test(rowStyle.outlineColor)
  return {
    pane: rect(pane),
    row: rect(row),
    slot: rect(slot),
    face: rect(face),
    mark: rect(mark),
    markKind: mark ? (mark.getAttribute('data-seat-instance') ? 'index' : 'glyph') : null,
    // A `display: none` element reports an all-zero rect rather than no rect, so
    // `name` has to be tested for a real box before it can be compared against.
    // The ultra-compact tier is exactly the case this file must not misread: the
    // zero box reads as "the name starts at x=0" and reports the overlay as
    // sitting inside its run.
    name: name && name.getClientRects().length > 0 ? rect(name) : null,
    labelColDisplay: labelCol ? getComputedStyle(labelCol).display : null,
    outlineVisible,
    outline: `${rowStyle.outlineStyle} ${rowStyle.outlineWidth} ${rowStyle.outlineColor}`,
    markPointerEvents: markStyle ? markStyle.pointerEvents : null,
    contrast: markBg && markFg ? +contrast(markBg, markFg).toFixed(2) : null,
  }
}
/** The rail row's own hit target, both dimensions, at every tier. */
const MIN_HIT_TARGET_PX = 24

const PROBE = () => {
  const labels = []
  for (const el of document.querySelectorAll('[data-label]')) {
    const style = getComputedStyle(el)
    // One Range rect per line box, which is what "wrapped to N lines" means in
    // a real engine. `white-space: nowrap` collapses a whole label into one.
    const range = document.createRange()
    range.selectNodeContents(el)
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5)
    const lines = new Set(rects.map((r) => Math.round(r.top * 2) / 2)).size

    // WHAT is on each line, character by character. Line-box counts prove a
    // label wrapped; only this says the wrap was mid-word, which is the report.
    // It is the `word-break: break-word` on a `-webkit-line-clamp` tile that
    // splits a token with no whitespace in it, so the split point is the
    // evidence.
    const lineTexts = []
    const node = el.firstChild
    if (node && node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || ''
      const perChar = document.createRange()
      for (let i = 0; i < text.length; i += 1) {
        perChar.setStart(node, i)
        perChar.setEnd(node, i + 1)
        const r = perChar.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        const top = Math.round(r.top * 2) / 2
        const bucket = lineTexts.find((entry) => entry.top === top)
        if (bucket) bucket.text += text[i]
        else lineTexts.push({ top, text: text[i] })
      }
      lineTexts.sort((a, b) => a.top - b.top)
    }

    labels.push({
      surface: el.dataset.label,
      text: el.textContent,
      lines,
      lineTexts: lineTexts.map((entry) => entry.text),
      clientW: el.clientWidth,
      scrollW: el.scrollWidth,
      // A label is cut when its content is wider than its box; the cut is only
      // LEGIBLE if the box says so.
      cut: el.scrollWidth > el.clientWidth,
      rendered: el.getClientRects().length > 0 && el.offsetParent !== null,
      whiteSpace: style.whiteSpace,
      textOverflow: style.textOverflow,
      overflow: style.overflow,
      wordBreak: style.wordBreak,
      overflowWrap: style.overflowWrap,
      lineClamp: style.webkitLineClamp,
    })
  }
  const row = document.querySelector('.os-agent-row')
  const tile = document.querySelector('.os-fav-tile')
  return {
    labels,
    rowHeight: Number(row.getBoundingClientRect().height.toFixed(2)),
    tileSize: `${tile.getBoundingClientRect().width.toFixed(2)}x${tile.getBoundingClientRect().height.toFixed(2)}`,
  }
}

const failures = []
const report = []

const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
for (const [width, tier] of WIDTHS) {
  await page.setContent(
    `<!doctype html><html data-theme="dark"><head><style>${builtCss}</style>
     <style>.pane{display:inline-block}body{margin:0}</style></head><body>${rail(width, NAMES)}</body></html>`,
  )
  const probe = await page.evaluate(PROBE)
  report.push({ width, tier, rowHeight: probe.rowHeight, tileSize: probe.tileSize, labels: probe.labels })
  for (const label of probe.labels) {
    // The ultra-compact tier drops the label outright, so there is no name and
    // nothing to wrap. Asserted rather than skipped: a tier that stopped
    // dropping them, or a labelled tier that started to, would show up here
    // instead of as a surprise second line.
    if (!label.rendered) {
      if (!isAvatarOnlyWidth(width)) {
        failures.push(
          `${tier} (${width}px): the ${label.surface} label is not rendered at a labelled tier — ` +
            `only the ultra-compact tier (<= ${AVATAR_ONLY_THRESHOLD}px) may drop it`,
        )
      }
      continue
    }
    if (label.lines > 1) {
      failures.push(
        `${tier} (${width}px): the ${label.surface} label ${JSON.stringify(label.text)} occupies ` +
          `${label.lines} line boxes (${label.lineTexts.map((l) => JSON.stringify(l)).join(' + ')}) — ` +
          `that is the reported mid-word wrap`,
      )
    }
    if (label.whiteSpace !== 'nowrap') {
      failures.push(`${tier} (${width}px): the ${label.surface} label is white-space: ${label.whiteSpace}`)
    }
    if (label.cut && label.textOverflow !== 'ellipsis') {
      failures.push(
        `${tier} (${width}px): the ${label.surface} label is cut (${label.scrollW} > ${label.clientW}) ` +
          `with text-overflow: ${label.textOverflow} — the tail is dropped with no sign it was there`,
      )
    }
    if (label.wordBreak !== 'normal' || label.overflowWrap !== 'normal') {
      failures.push(
        `${tier} (${width}px): the ${label.surface} label carries word-break: ${label.wordBreak} / ` +
          `overflow-wrap: ${label.overflowWrap}, either of which can break a token mid-word`,
      )
    }
  }
}
/* ── phase 2 (#2047): the discussion index on a rail row's seat face ────── */

const ROOTS = [16, 24]
const SCHEMES = ['dark', 'light']
const EDGE_SLOP_PX = 0.5

const overlayReport = []

for (const [width, tier] of WIDTHS) {
  if (width === 0) continue
  for (const root of ROOTS) {
    for (const scheme of SCHEMES) {
      const perCase = {}
      for (const indexCase of INDEX_CASES) {
        await page.setContent(
          `<!doctype html><html data-theme="${scheme}" style="font-size:${root}px"><head><style>${builtCss}</style>
           <style>.pane{display:inline-block}body{margin:0}html{font-size:${root}px}</style></head><body>${chatRail(width, indexCase)}</body></html>`,
        )
        const probe = await page.evaluate(OVERLAY_PROBE)
        perCase[indexCase.id] = probe
        const where = `${tier} (${width}px), ${root / 16}x text, ${scheme}, ${indexCase.id}`

        // 1. Inside the PANE. This is the assertion that goes red if
        //    `.os-agent-row__avatar-slot` stops being the positioning context:
        //    the badge would resolve against `.os-agent-row-wrap` instead and,
        //    at the narrowest tiers, hang past the rail's own edge — with every
        //    label assertion above still green.
        if (probe.mark && (probe.mark.right > probe.pane.right + EDGE_SLOP_PX ||
                           probe.mark.left < probe.pane.left - EDGE_SLOP_PX)) {
          failures.push(
            `${where}: the mark is at x ${probe.mark.left}..${probe.mark.right} inside a pane of ` +
              `${probe.pane.left}..${probe.pane.right} — it crosses the rail's edge`,
          )
        }
        // 2. …and inside the row's own vertical band, so it is not hanging under
        //    a row whose neighbour it now overlaps.
        if (probe.mark && probe.mark.bottom > probe.row.bottom + EDGE_SLOP_PX) {
          failures.push(
            `${where}: the mark's bottom is ${probe.mark.bottom} against a row ending at ` +
              `${probe.row.bottom} — it overhangs the row into the next one`,
          )
        }
        // 3. It never reaches the name. The name line's right slot is already
        //    contested (unread dot, role badge, timestamp), and a mark that
        //    borrowed the name's run would be a #1309 regression at the width
        //    #1309 wrote that floor for.
        if (probe.name) {
          if (probe.mark && probe.mark.right > probe.name.left + EDGE_SLOP_PX) {
            failures.push(
              `${where}: the mark's right edge (${probe.mark.right}) is inside the name's run ` +
                `(from ${probe.name.left}) — the overlay is taking width from the name`,
            )
          }
        } else if (probe.labelColDisplay !== 'none') {
          // Asserted, never skipped: a labelled tier that stopped rendering the
          // name would silently remove this check, which is the shape of loss
          // this whole file exists to catch.
          failures.push(
            `${where}: no name box, yet the label column is display: ${probe.labelColDisplay} — ` +
              `only the ultra-compact tier (<= ${AVATAR_ONLY_THRESHOLD}px) may drop it`,
          )
        }
        // 4. The row keeps a >=24px hit target. The overlay is decoration, so it
        //    must not be what shrinks the thing the operator aims at.
        if (probe.row.w < MIN_HIT_TARGET_PX || probe.row.h < MIN_HIT_TARGET_PX) {
          failures.push(
            `${where}: the row is ${probe.row.w}x${probe.row.h}, below the ` +
              `${MIN_HIT_TARGET_PX}px hit-target floor`,
          )
        }
        // 5. The row still paints a focus ring a real engine can see. jsdom has
        //    no cascade, so this is the only place the claim is checkable.
        if (!probe.outlineVisible) {
          failures.push(`${where}: the focused row has no visible focus ring (${probe.outline})`)
        }
        // 6. The mark does not intercept the row's own clicks — it sits over the
        //    face, which is the row's target.
        if (probe.mark && probe.markPointerEvents !== 'none') {
          failures.push(
            `${where}: the mark is pointer-events: ${probe.markPointerEvents} — it can swallow a ` +
              `click meant for the row underneath it`,
          )
        }
        // 7. The numeral is legible in BOTH schemes, from the tokens rather than
        //    from a hex. The fact is also in the row's accessible name, so this
        //    is the visual half of a two-channel statement.
        if (indexCase.index && (probe.contrast === null || probe.contrast < 4.5)) {
          failures.push(
            `${where}: the numeral's contrast against its own pill is ${probe.contrast}:1, ` +
              `below 4.5:1 — the mark is decoration that has stopped being readable`,
          )
        }
      }

      // 8. WIDTH-NEUTRAL, and this is the load-bearing one. The index replaces
      //    the #1726 glyph in the same corner rather than joining it, so the row
      //    must be exactly as wide with `#12` as with the 10px glyph — otherwise
      //    the overlay is quietly taking the name's run, which no box assertion
      //    above would catch on its own.
      const glyphRow = perCase.glyph?.row
      for (const indexCase of INDEX_CASES.filter((entry) => entry.index)) {
        const indexed = perCase[indexCase.id]?.row
        if (!glyphRow || !indexed) continue
        if (Math.abs(indexed.w - glyphRow.w) > EDGE_SLOP_PX) {
          failures.push(
            `${tier} (${width}px), ${root / 16}x text, ${scheme}: the row is ${indexed.w}px wide ` +
              `with ${indexCase.text} and ${glyphRow.w}px with the glyph it replaced — the overlay ` +
              `is not width-neutral`,
          )
        }
        // …and it hangs off the SAME edge as the glyph did, which is what "the
        // same corner" means in a box. Width neutrality alone would still allow
        // an overlay anchored further out that happened not to change the row's
        // width, and the pane-edge check above is the outer bound that catches
        // it only once it is already too late to read why.
        //
        // Measured, so the slop is sized by a fact rather than guessed: at the
        // 52px collapse frontier with 1.5x text BOTH marks report a right edge
        // 0.5px past the pane's. That is the rail's own geometry at a width no
        // drag settles on — `snapDragWidth` gives the whole collapse zone two
        // outcomes, 0 below 52 and the ultra-compact tier at or above it — and
        // this overlay inherits it rather than causing it.
        const glyphMark = perCase.glyph?.mark
        const indexedMark = perCase[indexCase.id]?.mark
        if (glyphMark && indexedMark && Math.abs(indexedMark.right - glyphMark.right) > EDGE_SLOP_PX) {
          failures.push(
            `${tier} (${width}px), ${root / 16}x text, ${scheme}: the mark's right edge is ` +
              `${indexedMark.right} against the glyph's ${glyphMark.right} — it is not in the corner ` +
              `the glyph occupied`,
          )
        }
      }
      // 9. …and its HEIGHT is root-invariant, because the numeral is a fixed
      //    `text-[9px]`. That is what reusing #1902's marker verbatim buys: the
      //    overlay cannot grow the row at 1.5x text, so no tier's row height is
      //    a function of how many discussions a seat has. A rem-sized variant
      //    would break this, and would also be a second visual treatment of one
      //    fact on two surfaces.
      for (const entry of INDEX_CASES) {
        if (!perCase[entry.id]?.mark) {
          failures.push(`${tier} (${width}px), ${root / 16}x text, ${scheme}, ${entry.id}: no mark measured`)
        }
      }
      overlayReport.push({
        width,
        tier,
        root,
        scheme,
        cases: INDEX_CASES.map((entry) => ({
          id: entry.id,
          markHeight: perCase[entry.id]?.mark?.h ?? null,
          markWidth: perCase[entry.id]?.mark?.w ?? null,
          rowWidth: perCase[entry.id]?.row?.w ?? null,
          rowHeight: perCase[entry.id]?.row?.h ?? null,
          markRight: perCase[entry.id]?.mark?.right ?? null,
          paneRight: perCase[entry.id]?.pane?.right ?? null,
          contrast: perCase[entry.id]?.contrast ?? null,
        })),
      })
    }
  }
}

/* The root-invariance check, ACROSS the two scales rather than inside one.
   Reported as its own table because "the numeral does not grow with the text
   scale" is a claim, and a per-case number buried in a wide table is how a
   claim stops being checked.

   Scoped to the INDEX cases, and the scoping is the point rather than a
   convenience: the claim is about the numeral, which is `text-[9px]` and
   therefore fixed. The #1726 glyph it replaces is `h-2.5 w-2.5` — rem, so it
   DOES scale, and at 1.5x it is the taller of the two (15px against 13.25px).
   That is reported in the table above and is not a defect: a mark that grows
   with the operator's text size is what #1709 wanted of the row, and the
   overlay is smaller than the mark it stands in for, so adding the overlay can
   never be what changed a tier's row height. Asserting root-invariance of the
   glyph would be asserting a change to #1726's mark that nobody asked for. */
for (const scheme of SCHEMES) {
  for (const [width, tier] of WIDTHS) {
    if (width === 0) continue
    for (const entry of INDEX_CASES.filter((entry) => entry.index)) {
      const at = (root) =>
        overlayReport.find((r) => r.width === width && r.scheme === scheme && r.root === root)
          ?.cases.find((c) => c.id === entry.id)?.markHeight
      const at1x = at(ROOTS[0])
      const at15x = at(ROOTS[1])
      if (at1x == null || at15x == null) continue
      if (Math.abs(at15x - at1x) > EDGE_SLOP_PX) {
        failures.push(
          `${tier} (${width}px), ${scheme}, ${entry.id}: the mark is ${at1x}px tall at 1.0x text ` +
            `and ${at15x}px at 1.5x — the numeral must not scale with the root, or the row height ` +
            `becomes a function of the text scale`,
        )
      }
      // …and the ROW's height is unchanged too, which is the assertion that
      // actually matters and the one this file originally asserted wrongly. An
      // earlier draft of this phase asserted "the overlay is never taller than
      // the glyph it replaced"; the measurement refuted it — 13.25px against a
      // 10px glyph at 1.0x, where the glyph is 15px and the overlay the
      // shorter of the two at 1.5x. So the premise was wrong, not the geometry:
      // the overlay is absolutely positioned inside a fixed-height avatar slot,
      // so its own height cannot reach the row. Row-height neutrality below is
      // the version of the claim that is both true and load-bearing.
      const glyphAt = (root) =>
        overlayReport.find((r) => r.width === width && r.scheme === scheme && r.root === root)
          ?.cases.find((c) => c.id === 'glyph')
      for (const [label, root] of [['1.0x', ROOTS[0]], ['1.5x', ROOTS[1]]]) {
        const glyph = glyphAt(root)
        const indexed = overlayReport
          .find((r) => r.width === width && r.scheme === scheme && r.root === root)
          ?.cases.find((c) => c.id === entry.id)
        if (!glyph || !indexed) continue
        if (indexed.rowHeight == null || Math.abs(indexed.rowHeight - glyph.rowHeight) > EDGE_SLOP_PX) {
          failures.push(
            `${tier} (${width}px), ${scheme}, ${entry.id} at ${label} text: the row is ` +
              `${indexed.rowHeight}px tall with the overlay and ${glyph.rowHeight}px with the glyph — ` +
              `the overlay is reflowing the row`,
          )
        }
      }
    }
  }
}

await browser.close()

console.log('tier              width  row    tile     surface   lines  cut  ws      teo       wb    ow    label')
for (const tier of report) {
  for (const label of tier.labels) {
    console.log(
      `${tier.tier.padEnd(17)} ${String(tier.width).padStart(5)} ` +
        `${String(tier.rowHeight).padStart(6)} ${tier.tileSize.padEnd(7)} ` +
        `${label.surface.padEnd(9)} ${String(label.rendered ? label.lines : '-').padStart(5)} ` +
        `${String(label.cut).padEnd(5)} ${label.whiteSpace.padEnd(7)} ${label.textOverflow.padEnd(9)} ` +
        `${label.wordBreak.padEnd(5)} ${label.overflowWrap.padEnd(5)} ` +
        (label.lines > 1
          ? `${label.text}  =>  ${label.lineTexts.map((l) => JSON.stringify(l)).join(' + ')}`
          : label.text),
    )
  }
}
console.log('')
console.log('scheme tier               width  root  case       mark     row       pane.right  contrast')
for (const entry of overlayReport) {
  for (const c of entry.cases) {
    console.log(
      `${entry.scheme.padEnd(6)} ${entry.tier.padEnd(17)} ${String(entry.width).padStart(5)} ` +
        `${String(entry.root).padStart(4)}  ${c.id.padEnd(9)} ` +
        `${(c.markWidth == null ? '-' : `${c.markWidth}x${c.markHeight}`).padEnd(8)} ` +
        `${(c.rowWidth == null ? '-' : `${c.rowWidth}x${c.rowHeight}`).padEnd(9)} ` +
        `${String(c.paneRight).padStart(10)}  ${String(c.contrast ?? '-').padStart(8)}`,
    )
  }
}
console.log(`OS_2047_JSON=${JSON.stringify(overlayReport)}`)
console.log(`OS_1921_JSON=${JSON.stringify(report)}`)

if (failures.length) {
  // The standalone word is the runner's contract: `measureGateOutcome.mjs` reads a
  // harness's verdict out of its output and fails a silent one closed, so a wrap
  // or a silent cut reported only as "#1921 REGRESSION" would be filed as "produced
  // no result" rather than as the layout regression it is.
  console.error(`\nFAIL — #1921/#2047 REGRESSION, ${failures.length} finding(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(
  '\nPASS — every rail agent label is one line box at every tier, every cut is an ellipsis, and the ' +
    'seat face\'s discussion index stays inside the pane and the row, clear of the name and width-neutral ' +
    'at every tier, both text scales and both schemes.',
)

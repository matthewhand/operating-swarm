#!/usr/bin/env node
/**
 * #1916 — the floating badge's text rows must not clip a descender.
 *
 * The ticket's claim is a GLYPH claim: the `g` of "Operating" loses the bottom
 * of its tail inside the pill. jsdom has no layout and no font metrics, so
 * nothing in the vitest suite can see it, and a substring needle over
 * `index.css` cannot see it either — `line-height` is declared in ~30 unrelated
 * rules. This measures the real thing in real Chromium.
 *
 * ## Why the earlier "could not reproduce" reading was wrong
 *
 * A probe that samples thirteen badge/pill/`kbd` surfaces and reports "all
 * `overflow-y: visible`, worst case 1.28px of bottom slack" is measuring the
 * wrong box. The badge's name is a `<button class="os-identity-btn">` INSIDE
 * `.os-navbar-identity-label`, and the button really is `overflow: visible` —
 * the clip belongs to its parent, the `h1`, which is `overflow: hidden`. So
 * "the element I measured does not clip" is true and says nothing about the
 * one that does. The second half of that reading is the subtler trap: the clip
 * depends only on the LINE BOX, never on the string, so a name with no
 * descender glyph ("Ana") leaves 2px of genuine slack while the same box eats
 * 2px off "Operating". A sample of easy names reports slack where there is a
 * clip. Both effects are measured and printed below rather than asserted in
 * prose.
 *
 * ## What it pins
 *
 *   1. every text row of the badge paints its full glyph box — the ink
 *      (canvas `actualBoundingBox*`, i.e. real glyph extents, not the em box)
 *      fits inside the box that clips it, top and bottom, with a little slack;
 *   2. the #1715 centring did not move: the label's painted text is still on
 *      the badge's content centre, inside the same 1px band
 *      `measure-badge-pill-1715.mjs` uses;
 *   3. the badge's height did not move either — it is avatar-driven, so a
 *      taller line box is free;
 *   4. both schemes, and three label sizes, because a fix that only holds at
 *      one of them is one theme away from a regression.
 *
 * MEASURE THE BUILT BUNDLE. `src/index.css` still carries `@tailwind`
 * directives, so a harness pointed at the raw source renders the badge with
 * none of its compiled utilities and reports confident nonsense:
 *
 *   npm run build && node scripts/measure-agent-pill-glyphs-1916.mjs
 *
 * Exits non-zero on a clipped glyph box and prints `OS_1916_JSON=` for
 * cross-build comparison, the same contract `measure-badge-pill-1715.mjs` uses.
 */
import { chromium } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'url'
import { CHROMIUM_ARGS, resolveChromium } from './chromiumBinary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIST = resolve(HERE, '../dist/assets')

/**
 * Slack, in px, that a glyph box must clear its clip box by. Chromium rounds
 * font metrics to integers in `measureText`, so a font whose tail exactly
 * reaches the line box edge still reports ±0.5px; 0.25 is under that noise
 * floor and far under the 2px the pre-fix box was losing.
 */
const SLACK_PX = 0.25
/** The #1715 band: painted text vs the badge's content-box centre. */
const CENTRE_PX = 1
/**
 * The minimum target size, in CSS px.
 *
 * Asserted on HIT ROWS rather than on a declared height — see the assertion for
 * why those are two different claims, and why only one of them is a promise the
 * browser keeps.
 */
const MIN_TARGET_PX = 24

const NAME = 'Operating Swarm (release)'
const SUBTITLE = 'engineering/operating-swarm - branch: main'
/** 1rem is the badge's own label size; the other two bracket a font preset. */
const SIZES = [1, 0.875, 1.5]
const SCHEMES = ['dark', 'light']

const builtCss = readdirSync(DIST)
  .filter((f) => f.endsWith('.css'))
  .map((f) => readFileSync(resolve(DIST, f), 'utf8'))
  .join('\n')

/**
 * The badge's DOM, copied from `features/chat/ChatHeader.tsx` and
 * `components/RailSectionHeader.tsx`. Keep it in step: if the component's
 * classNames change, update this file or the measurement is fiction.
 *
 * The four rows are the #1706 matrix: a lone label, the label plus the
 * workspace-title row, the label plus the bottom-label row, and the label plus
 * the `role@rig` badge.
 */
const badge = (labelPx) => `
<div class="os-app-viewport-min bg-base-100 text-base-content" style="padding:24px">
  <div class="os-agent-pill os-navbar-identity-card flex min-w-0 items-center" data-testid="pill-a" data-pill="agent" data-empty="false" style="position:static;transform:none;left:auto;top:auto">
    <button type="button" class="os-chat-header__avatar-btn btn btn-ghost btn-circle shrink-0" style="width:2.5rem;height:2.5rem">
      <span class="os-chat-header__avatar" style="width:2rem;height:2rem;border-radius:999px;background:var(--color-base-300)"></span>
    </button>
    <div class="os-navbar-identity-text min-w-0 flex-1">
      <h1 class="os-navbar-identity-label min-w-0 w-full font-semibold tracking-tight" data-truncated="auto" data-row="label" style="font-size:${labelPx}rem">
        <button type="button" class="os-identity-btn block w-full text-left" data-testid="os-identity-name">${NAME}</button>
      </h1>
    </div>
  </div>

  <div class="os-agent-pill os-navbar-identity-card flex min-w-0 items-center" data-testid="pill-b" data-pill="agent" data-empty="false" style="position:static;transform:none;left:auto;top:auto;margin-top:1rem">
    <button type="button" class="os-chat-header__avatar-btn btn btn-ghost btn-circle shrink-0" style="width:2.5rem;height:2.5rem">
      <span class="os-chat-header__avatar" style="width:2rem;height:2rem;border-radius:999px;background:var(--color-base-300)"></span>
    </button>
    <div class="os-navbar-identity-text min-w-0 flex-1">
      <h1 class="os-navbar-identity-label min-w-0 w-full font-semibold tracking-tight" data-truncated="auto" data-row="label-b" style="font-size:${labelPx}rem">
        <button type="button" class="os-identity-btn block w-full text-left" data-testid="os-identity-name">${NAME}</button>
      </h1>
      <span class="os-navbar-identity-title text-xs text-base-content/60 truncate" data-row="title" title="x">${SUBTITLE}</span>
    </div>
  </div>

  <div class="os-agent-pill os-navbar-identity-card flex min-w-0 items-center" data-testid="pill-c" data-pill="agent" data-empty="false" style="position:static;transform:none;left:auto;top:auto;margin-top:1rem">
    <button type="button" class="os-chat-header__avatar-btn btn btn-ghost btn-circle shrink-0" style="width:2.5rem;height:2.5rem">
      <span class="os-chat-header__avatar" style="width:2rem;height:2rem;border-radius:999px;background:var(--color-base-300)"></span>
    </button>
    <div class="os-navbar-identity-text min-w-0 flex-1">
      <h1 class="os-navbar-identity-label min-w-0 w-full font-semibold tracking-tight" data-truncated="auto" data-row="label-c" style="font-size:${labelPx}rem">
        <button type="button" class="os-identity-btn block w-full text-left" data-testid="os-identity-name">${NAME}</button>
      </h1>
      <span class="os-navbar-identity-subtitle" data-row="subtitle" data-testid="os-agent-pill-bottom">${SUBTITLE}</span>
    </div>
  </div>

  <div class="os-agent-pill os-navbar-identity-card flex min-w-0 items-center" data-testid="pill-d" data-pill="agent" data-empty="false" style="position:static;transform:none;left:auto;top:auto;margin-top:1rem">
    <button type="button" class="os-chat-header__avatar-btn btn btn-ghost btn-circle shrink-0" style="width:2.5rem;height:2.5rem">
      <span class="os-chat-header__avatar" style="width:2rem;height:2rem;border-radius:999px;background:var(--color-base-300)"></span>
    </button>
    <div class="os-navbar-identity-text min-w-0 flex-1">
      <h1 class="os-navbar-identity-label min-w-0 w-full font-semibold tracking-tight" data-truncated="auto" data-row="label-d" style="font-size:${labelPx}rem">
        <button type="button" class="os-identity-btn block w-full text-left" data-testid="os-identity-name">${NAME}</button>
      </h1>
    </div>
    <span class="os-agent-role-badge os-agent-role-badge--slim os-agent-pill__address shrink-0" data-role="engineer" data-row="role" title="Role: engineer">Engineer<span class="os-agent-pill__rig" data-row="rig">@local</span></span>
  </div>
</div>`

/**
 * Ink box vs clip box, per text row.
 *
 * `Range.getClientRects()` gives the INLINE box, which Chromium sizes from the
 * font's ascent+descent — the same value at every `line-height`, so on its own
 * it cannot tell a clipped glyph from a loose one. The glyph extents come from
 * canvas `actualBoundingBoxAscent/Descent`, which are real ink, and the
 * baseline is recovered from the inline box (`inlineTop == baseline - ascent`).
 * A row is clipped when `baseline + inkDescent` runs past the box that clips it.
 *
 * The clip box is the nearest ancestor that actually clips, walking up: the
 * badge's own rows are `overflow: visible` and the clip belongs to the `h1` /
 * the subtitle itself, so asking each row for its own `overflow` is exactly
 * the mistake this harness exists to document.
 */
const PROBE = () => {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  const rows = []
  for (const el of document.querySelectorAll('[data-row]')) {
    const style = getComputedStyle(el)
    const range = document.createRange()
    range.selectNodeContents(el)
    const inline = range.getBoundingClientRect()
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    const metrics = ctx.measureText(el.textContent || '')
    const baseline = inline.top + metrics.fontBoundingBoxAscent

    let clipper = el
    let clipStyle = style
    while (clipper.parentElement && clipStyle.overflowY === 'visible') {
      clipper = clipper.parentElement
      clipStyle = getComputedStyle(clipper)
    }
    const clipped = clipStyle.overflowY !== 'visible'
    const clipBox = clipper.getBoundingClientRect()
    const clipBottom = clipBox.bottom - parseFloat(clipStyle.borderBottomWidth || '0') - parseFloat(clipStyle.paddingBottom || '0')
    const clipTop = clipBox.top + parseFloat(clipStyle.borderTopWidth || '0') + parseFloat(clipStyle.paddingTop || '0')

    rows.push({
      row: el.dataset.row,
      fontPx: Number.parseFloat(style.fontSize),
      lineHeight: style.lineHeight,
      ownOverflowY: style.overflowY,
      // `none` means nothing in the chain clips, so there is no box to clip
      // against and the two numbers below are null rather than a large negative
      // distance to `<body>`.
      clipper: clipped
        ? clipper.className.split(/\s+/).filter(Boolean)[0] || clipper.tagName.toLowerCase()
        : 'none',
      // > 0 means glyph ink runs past the box that clips it.
      clippedBottom: clipped ? Number((baseline + metrics.actualBoundingBoxDescent - clipBottom).toFixed(3)) : null,
      clippedTop: clipped ? Number((clipTop - (baseline - metrics.actualBoundingBoxAscent)).toFixed(3)) : null,
    })
  }

  const pills = []
  for (const pill of document.querySelectorAll('[data-testid^="pill-"]')) {
    const r = pill.getBoundingClientRect()
    const style = getComputedStyle(pill)
    const border = Number.parseFloat(style.borderTopWidth || '0')
    const contentCy = r.top + border + (r.height - 2 * border) / 2
    const label = pill.querySelector('.os-navbar-identity-label')
    const range = document.createRange()
    range.selectNodeContents(label)
    const painted = range.getBoundingClientRect()
    pills.push({
      id: pill.dataset.testid,
      height: Number(r.height.toFixed(2)),
      // The #1715 band, and only in the #1715 state: a badge carrying a SECOND
      // row has a column whose centre is between the two rows, so its label is
      // meant to sit above that centre. `singleton` marks the two states that
      // are the single-label badge #1715 is about.
      singleton: pill.querySelectorAll('.os-navbar-identity-text > *').length === 1,
      // painted text vs the badge's content-box centre.
      labelOffset: Number((painted.top + painted.height / 2 - contentCy).toFixed(3)),
      // The rename control's own box, and — the part jsdom cannot see and a
      // class-name assertion cannot either — how many of its own rows the browser
      // actually hands it. A `min-height` that a later rule cancels, or a clip
      // that removes it from hit testing, both leave `getBoundingClientRect()`
      // reading 24px while the target stays 22, so the box alone is not the
      // claim: `elementFromPoint`, row by row, is.
      renameBox: (() => {
        const btn = pill.querySelector('.os-identity-btn')
        if (!btn) return null
        const br = btn.getBoundingClientRect()
        let hitRows = 0
        const probeX = br.x + br.width / 2
        for (let y = Math.floor(br.y); y < Math.ceil(br.bottom); y += 1) {
          const found = document.elementFromPoint(probeX, y)
          for (let node = found; node; node = node.parentElement) {
            if (node === btn) {
              hitRows += 1
              break
            }
          }
        }
        return {
          w: Number(br.width.toFixed(2)),
          h: Number(br.height.toFixed(2)),
          hitRows,
          minHeight: getComputedStyle(btn).minHeight,
        }
      })(),
    })
  }
  return { rows, pills }
}

const failures = []
const report = []

const browser = await chromium.launch({ executablePath: resolveChromium(), args: CHROMIUM_ARGS })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
for (const scheme of SCHEMES) {
  for (const size of SIZES) {
    await page.setContent(
      `<!doctype html><html data-theme="${scheme}" data-os-font="omarchy"><head><style>${builtCss}</style>
       <style>body{margin:0}</style></head><body>${badge(size)}</body></html>`,
      { waitUntil: 'load' },
    )
    const probe = await page.evaluate(PROBE)
    for (const row of probe.rows) {
      report.push({ scheme, size, ...row })
      if (row.clippedBottom === null) continue
      if (row.clippedBottom > SLACK_PX) {
        failures.push(
          `${scheme} ${size}rem ${row.row}: glyph ink runs ${row.clippedBottom.toFixed(2)}px ` +
            `past the bottom of .${row.clipper} (own overflow-y: ${row.ownOverflowY}, ` +
            `line-height ${row.lineHeight} on a ${row.fontPx}px font)`,
        )
      }
      if (row.clippedTop > SLACK_PX) {
        failures.push(
          `${scheme} ${size}rem ${row.row}: glyph ink runs ${row.clippedTop.toFixed(2)}px ` +
            `past the TOP of .${row.clipper} (line-height ${row.lineHeight})`,
        )
      }
    }
    for (const pill of probe.pills) {
      report.push({ scheme, size, pill: pill.id, height: pill.height, labelOffset: pill.labelOffset })
      if (pill.singleton && Math.abs(pill.labelOffset) > CENTRE_PX) {
        failures.push(
          `${scheme} ${size}rem ${pill.id}: the single label's painted text sits ` +
            `${pill.labelOffset.toFixed(2)}px off the badge's content centre (band ${CENTRE_PX}px, #1715)`,
        )
      }
      // --- the rename control's TARGET, not just its glyphs -----------------
      //
      // This harness's subject is the badge's text, and it already mounts the
      // rename control because the button is what the name is painted inside.
      // That makes it the one place in the tree where this control is measured in
      // a real engine, and it measured 60x22 — a 22px target, under the 24px
      // minimum — at every viewport tried, phone through 1440, while the pill
      // around it measured 47.2px tall.
      //
      // On HIT ROWS, not on the box height, and that distinction is the whole
      // assertion: `getBoundingClientRect()` reports layout, so a `min-height`
      // some later rule cancels, or a clip that removes the element from hit
      // testing, both leave the box reading 24px while the target stays 22. The
      // per-row `elementFromPoint` walk is the browser's own hit test, which is
      // the only thing here that can tell those two apart.
      if (pill.renameBox) {
        report.push({ scheme, size, rename: pill.id, ...pill.renameBox })
        if (pill.renameBox.hitRows < MIN_TARGET_PX) {
          failures.push(
            `${scheme} ${size}rem ${pill.id}: the agent-rename control is a ` +
              `${pill.renameBox.w}x${pill.renameBox.h}px box the browser gives only ` +
              `${pill.renameBox.hitRows} hit rows — under the ${MIN_TARGET_PX}px minimum. ` +
              `(min-height: ${pill.renameBox.minHeight}; the box is not the claim, the hit test is)`,
          )
        }
      }
    }
    // The line box is free: at the badge's own label size the four #1706 states
    // share ONE height, because the 2.5rem avatar is what sets it. A taller
    // label line box that pushed any state past the avatar would show up here as
    // a second height.
    if (size === 1) {
      const heights = new Set(probe.pills.map((p) => p.height))
      if (heights.size > 1) {
        failures.push(
          `${scheme} 1rem: the badge is no longer avatar-driven — the #1706 states ` +
            `measure ${[...heights].join(' / ')}px, so a taller label line box is now ` +
            `paid for in badge height`,
        )
      }
    }
  }
}
await browser.close()

console.log('scheme size  row          clipper                      fs    lh        own-ovf  CLIP-B  CLIP-T')
for (const row of report.filter((r) => r.row)) {
  console.log(
    `${String(row.scheme).padEnd(6)} ${String(row.size).padEnd(5)} ${String(row.row).padEnd(12)} ` +
      `${String(row.clipper).padEnd(28)} ${String(row.fontPx).padEnd(5)} ${String(row.lineHeight).padEnd(9)} ` +
      `${String(row.ownOverflowY).padEnd(8)} ${String(row.clippedBottom).padStart(6)} ${String(row.clippedTop).padStart(6)}`,
  )
}
console.log('')
console.log('scheme size  badge         height  label-text-offset')
for (const row of report.filter((r) => r.pill)) {
  console.log(
    `${String(row.scheme).padEnd(6)} ${String(row.size).padEnd(5)} ${String(row.pill).padEnd(12)} ` +
      `${String(row.height).padStart(6)} ${String(row.labelOffset).padStart(6)}`,
  )
}
console.log('')
console.log(`OS_1916_JSON=${JSON.stringify(report)}`)

if (failures.length) {
  // The standalone word is the runner's contract, not decoration:
  // `measureGateOutcome.mjs` decides "did this gate MEASURE" from whether the
  // harness announced a verdict, and it fails a silent one closed. "#1916
  // REGRESSION" reads as a verdict to a human and is not one to the runner, so a
  // clipped glyph box here would be filed as "produced no result" instead of as
  // the layout regression it is.
  console.error(`\nFAIL — #1916 REGRESSION, ${failures.length} clipped glyph box(es):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(
  '\nPASS — #1916 ok: every badge text row paints its full glyph box, in both schemes, at 0.875/1/1.5rem.',
)

#!/usr/bin/env node
/**
 * #2165 — measured layout for the external task receipt card, in a REAL browser.
 *
 * jsdom has no layout engine: every `getBoundingClientRect()` there is 0×0, so a
 * DOM test can prove the card renders and still say nothing about whether a
 * 128-character upstream reference or a 48-character correlation key pushes the
 * card past a 375px phone, pushes the transcript sideways, or squeezes the copy
 * control below a usable size. Those are the claims that matter for a card that
 * exists to show opaque upstream identifiers, so this script measures them
 * against the BUILT bundle (see the note in measure-badge-pill-1715.mjs about
 * why raw source would report confident nonsense).
 *
 *   npm run build && BASE=http://127.0.0.1:8017 node scripts/measure-external-task-2165.mjs
 *
 * What it pins, per (viewport × theme × state):
 *   1. the card is present and its recorded state matches the fixture;
 *   2. the reference and the correlation key are CLIPPED, not leaking: where
 *      their content is wider than the box they must declare a clip
 *      (computed `overflow-x` hidden/clip), and no painted descendant may reach
 *      past the card's right edge;
 *   3. each identifier stays on ONE line -- truncation, not wrapping -- because a
 *      128-character id wrapped over four lines turns the acceptance record into
 *      a wall of hex;
 *   4. the card never exceeds the viewport width, and the document does not
 *      scroll horizontally -- the defect an over-wide id causes;
 *   5. the copy control stays visible with a usable painted height (>= 20px) at
 *      every width, including the 375px phone case;
 *   6. no result text is painted anywhere on the card, in any state.
 *
 * Exits non-zero on regression and prints `OS_2165_JSON=` for cross-build
 * comparison, the same contract the sibling measure scripts use.
 */
import { chromium } from 'playwright'

const BASE = process.env.BASE || 'http://127.0.0.1:8017'
const PATH = '/__proof__/external-task-2165'

const VIEWPORTS = [
  { name: 'phone', width: 375, height: 720 },
  { name: 'tablet', width: 768, height: 900 },
  { name: 'desktop', width: 1280, height: 900 },
]
const THEMES = ['dark', 'light']
const STATES = [
  { name: 'submitted', expect: 'submitted' },
  { name: 'terminal', expect: 'terminal' },
  { name: 'cancelled', expect: 'cancelled' },
  { name: 'replay', expect: 'submitted' },
]
/** A painted control smaller than this cannot be hit reliably on a phone. */
const MIN_CONTROL_PX = 20

async function measure(page, viewport, theme, state) {
  const url = `${BASE}${PATH}?theme=${theme}&state=${state.name}`
  await page.goto(url, { waitUntil: 'networkidle' })
  const card = page.locator('[data-testid="external-task-receipt-card"]')
  await card.waitFor({ state: 'visible' })
  const box = await card.boundingBox()
  const geometry = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="external-task-receipt-card"]')
    const ref = document.querySelector('[data-testid="external-task-ref"]')
    const key = document.querySelector('[data-testid="external-task-key"]')
    const copy = document.querySelector('.os-external-task__copy')
    const rect = (el) => (el ? el.getBoundingClientRect() : null)
    // Whether an element's overflow is actually CLIPPED, read from the computed
    // style rather than from its class list. This is the assertion that decides
    // whether an over-wide identifier is a product defect, and it is why this
    // script is a browser measurement and not a jsdom DOM check.
    const clipsX = (el) => {
      if (!el) return false
      const ox = getComputedStyle(el).overflowX
      return ox === 'hidden' || ox === 'clip'
    }
    // The furthest any PAINTED descendant reaches past the card's own right
    // edge. This is the property "clipped, not overflowing" actually means: an
    // element's own scrollWidth can exceed its clientWidth precisely BECAUSE a
    // clip is working (the content is there and is being cut), so
    // scrollWidth-vs-clientWidth alone cannot tell a clipped card from a leaking
    // one. Asking whether anything is painted past the card's edge can.
    const worstOverflowPastCard = (() => {
      if (!card) return null
      const cardRight = card.getBoundingClientRect().right
      let worst = null
      for (const el of card.querySelectorAll('*')) {
        const r = el.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) continue
        const over = r.right - cardRight
        if (!worst || over > worst.over) {
          worst = { tag: el.tagName, testid: el.getAttribute('data-testid') || '', over }
        }
      }
      return worst
    })()
    // Natural width of the text, measured in the element's OWN font. This is the
    // only way to tell "clipped" from "fits": an element inside a grid track can
    // have `scrollWidth === clientWidth` while its text is still being cut, and
    // an earlier version of this script asserted `scrollWidth > clientWidth`
    // and therefore failed all 24 cases for a reason that had nothing to do with
    // the card. Canvas `measureText` needs no layout change and no assumption
    // about which ancestor clips.
    const naturalWidth = (el) => {
      if (!el) return 0
      const style = getComputedStyle(el)
      const canvas = document.createElement('canvas').getContext('2d')
      if (!canvas) return 0
      canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      return canvas.measureText(el.textContent || '').width
    }
    return {
      state: card?.getAttribute('data-task-state') || '',
      replayed: card?.getAttribute('data-task-replayed') || '',
      cardWidth: card?.getBoundingClientRect().width || 0,
      refOverflow: ref ? ref.scrollWidth - ref.clientWidth : 0,
      keyOverflow: key ? key.scrollWidth - key.clientWidth : 0,
      refClipsX: clipsX(ref),
      keyClipsX: clipsX(key),
      worstOverflowPastCard: worstOverflowPastCard
        ? { tag: worstOverflowPastCard.tag, testid: worstOverflowPastCard.testid, over: Number(worstOverflowPastCard.over.toFixed(2)) }
        : null,
      refBoxWidth: ref?.getBoundingClientRect().width || 0,
      refNaturalWidth: naturalWidth(ref),
      keyBoxWidth: key?.getBoundingClientRect().width || 0,
      keyNaturalWidth: naturalWidth(key),
      refHeight: rect(ref)?.height || 0,
      keyHeight: rect(key)?.height || 0,
      refLineHeight: ref ? parseFloat(getComputedStyle(ref).lineHeight) || 0 : 0,
      copyHeight: rect(copy)?.height || 0,
      copyVisible: rect(copy) ? rect(copy).width > 0 && rect(copy).height > 0 : false,
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      paintsResult: /result\s*[:=]/i.test(card?.textContent || ''),
      text: (card?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    }
  })
  return { viewport: viewport.name, width: viewport.width, theme, state: state.name, expect: state.expect, box, geometry }
}

async function main() {
  const browser = await chromium.launch()
  const results = []
  try {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } })
      const page = await context.newPage()
      for (const theme of THEMES) {
        for (const state of STATES) {
          results.push(await measure(page, viewport, theme, state))
        }
      }
      await context.close()
    }
  } finally {
    await browser.close()
  }

  const failures = []
  for (const row of results) {
    const g = row.geometry
    const label = `${row.viewport}/${row.theme}/${row.state}`
    if (g.state !== row.expect) failures.push(`${label}: state ${g.state} != ${row.expect}`)
    // There is deliberately NO "box wider than the text" assertion here. Two
    // earlier revisions had one and both were wrong:
    //   - `scrollWidth - clientWidth <= 1` fires exactly WHEN a clip is working,
    //     because the clipped content is still in the box;
    //   - `box <= natural` fires on a CORRECT card, because these are
    //     block-level grid items: a block box fills its `1fr` track whatever the
    //     text measures, so at 768px the key's box is 438.8px around 378px of
    //     text. Measured, and it is normal layout, not a defect.
    // The property a leak actually breaks is whether anything is PAINTED past
    // the card's edge, asserted below.
    // CLIPPED where it cannot fit: the text's natural width exceeds the viewport
    // it is being painted into, so the card must cut it rather than widen. This
    // is the defect the card could have shipped, and at 768px/1280px the text
    // simply fits — demanding a clip there would fail a correct card.
    if (g.refNaturalWidth > g.viewportWidth && g.refBoxWidth >= g.refNaturalWidth) {
      failures.push(`${label}: reference not clipped though wider than the viewport (natural ${g.refNaturalWidth.toFixed(1)} > viewport ${g.viewportWidth})`)
    }
    if (g.keyNaturalWidth > g.viewportWidth && g.keyBoxWidth >= g.keyNaturalWidth) {
      failures.push(`${label}: correlation key not clipped though wider than the viewport`)
    }
    // Clipped, not leaking -- asserted as the two facts that together mean it.
    //
    // An earlier revision asserted `scrollWidth - clientWidth <= 1` here, which
    // is INVERTED: on an element with `overflow-x: hidden` the content is still
    // in the box and is being cut, so a WORKING clip is exactly what makes
    // scrollWidth exceed clientWidth. Measured on this card at 375px: computed
    // overflow-x "hidden", text-overflow "ellipsis", box 165px, content 364px,
    // and no painted descendant past the card's right edge. That run reported
    // "reference overflows by 199px" for a card that clips correctly, which is
    // the third time this assertion shape produced a confident wrong answer --
    // so the metric is replaced rather than re-tuned, and the direction that is
    // asserted is the one a leak would actually break.
    //
    //   - content wider than the box REQUIRES a declared clip. Without one the
    //     text paints outside its box, which is the defect.
    //   - nothing may be painted past the card's right edge, at any width.
    //     This is the falsifier: restore the natural width (drop `truncate`)
    //     and this goes red.
    if (g.refOverflow > 1 && !g.refClipsX) {
      failures.push(`${label}: reference content exceeds its box (by ${g.refOverflow}px) with no clip declared`)
    }
    if (g.keyOverflow > 1 && !g.keyClipsX) {
      failures.push(`${label}: correlation key content exceeds its box (by ${g.keyOverflow}px) with no clip declared`)
    }
    if (g.worstOverflowPastCard && g.worstOverflowPastCard.over > 1) {
      failures.push(
        `${label}: ${g.worstOverflowPastCard.tag}${g.worstOverflowPastCard.testid ? '[' + g.worstOverflowPastCard.testid + ']' : ''} paints ${g.worstOverflowPastCard.over}px past the card's right edge`,
      )
    }
    // One line per identifier. The card deliberately TRUNCATES an opaque
    // reference rather than wrapping it: a 128-character id wrapped over four
    // lines turns the acceptance record into a wall of hex, and the transcript
    // row it sits in has a fixed rhythm. This is a real geometry bound, not a
    // class-name read, and it is what makes the truncation decision falsifiable
    // -- a mutation that removes the clip and lets the text WRAP goes red here
    // (measured: the box went 165px -> 175px wide and four lines tall with no
    // horizontal overflow at all, so a width-only assertion would survive it).
    if (g.refLineHeight > 0 && g.refHeight > g.refLineHeight * 1.6) {
      failures.push(
        `${label}: reference wraps onto more than one line (box ${g.refHeight.toFixed(1)}px > 1 line ${g.refLineHeight.toFixed(1)}px)`,
      )
    }
    if (g.refLineHeight > 0 && g.keyHeight > g.refLineHeight * 1.6) {
      failures.push(
        `${label}: correlation key wraps onto more than one line (box ${g.keyHeight.toFixed(1)}px > 1 line ${g.refLineHeight.toFixed(1)}px)`,
      )
    }
    if (g.cardWidth > g.viewportWidth + 1) failures.push(`${label}: card ${g.cardWidth}px > viewport ${g.viewportWidth}px`)
    if (g.documentScrollWidth > g.viewportWidth + 1) {
      failures.push(`${label}: document scrolls horizontally (${g.documentScrollWidth} > ${g.viewportWidth})`)
    }
    if (!g.copyVisible || g.copyHeight < MIN_CONTROL_PX) {
      failures.push(`${label}: copy control ${g.copyHeight.toFixed(1)}px tall (min ${MIN_CONTROL_PX})`)
    }
    if (g.paintsResult) failures.push(`${label}: card paints a result field`)
  }

  const table = results.map((row) => ({
    case: `${row.viewport}/${row.theme}/${row.state}`,
    state: row.geometry.state,
    card_w: Number(row.geometry.cardWidth.toFixed(1)),
    ref_box: Number(row.geometry.refBoxWidth.toFixed(1)),
    ref_natural: Number(row.geometry.refNaturalWidth.toFixed(1)),
    key_box: Number(row.geometry.keyBoxWidth.toFixed(1)),
    key_natural: Number(row.geometry.keyNaturalWidth.toFixed(1)),
    doc_scroll: row.geometry.documentScrollWidth,
    viewport: row.geometry.viewportWidth,
    copy_h: Number(row.geometry.copyHeight.toFixed(1)),
  }))
  console.log('OS_2165_TABLE=' + JSON.stringify(table))
  console.log('OS_2165_JSON=' + JSON.stringify(results))
  if (failures.length) {
    console.error('OS_2165_FAIL')
    for (const line of failures) console.error('  - ' + line)
    process.exitCode = 1
    return
  }
  const sample = table.find((r) => r.case === 'phone/dark/submitted')
  console.log(
    `OS_2165_PASS cases=${results.length} phone_card_w=${sample.card_w}px ` +
      `phone_ref_natural=${sample.ref_natural}px_in_box=${sample.ref_box}px ` +
      `phone_key_natural=${sample.key_natural}px_in_box=${sample.key_box}px ` +
      `phone_doc_scroll=${sample.doc_scroll}px copy_h=${sample.copy_h}px`,
  )
}

main().catch((err) => {
  console.error('OS_2165_ERROR', err?.message || String(err))
  process.exitCode = 1
})

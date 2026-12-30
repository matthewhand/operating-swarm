import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  animatedBusySelectors,
  readSeatCss,
  reducedMotionStillMarksBusy,
} from './seatFaceMotion'

const GATE = "html:not([data-avatar-motion='always']) "

/**
 * The breath stays on for the unset `always` default. The `reduce` block is
 * what has to wear the gate. A copy of that gated selector under
 * `no-preference` is the ordinary motion case, and it must not count as the
 * cancellation: the `reduce` rule below has dropped the gate, so an `always`
 * seat stops under reduced motion.
 */
const SHEET = `
.os-agent-row--working-stack .os-team-face,
.os-fav-tile--working-stack .os-fav-tile__face {
  animation: os-seat-face-breathe 1.5s ease-in-out infinite;
}
@keyframes os-seat-face-breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.09); }
}
@media (prefers-reduced-motion: no-preference) {
  ${GATE}.os-agent-row--working-stack .os-team-face,
  ${GATE}.os-fav-tile--working-stack .os-fav-tile__face {
    animation: none;
    box-shadow: 0 0 0 2px transparent;
  }
}
@media (prefers-reduced-motion: reduce) {
  .os-agent-row--working-stack .os-team-face,
  .os-fav-tile--working-stack .os-fav-tile__face {
    animation: none;
    box-shadow: 0 0 0 2px transparent;
  }
}
`

describe('busy-seat reduced-motion query', () => {
  it('does not treat a no-preference rule as the reduce cancellation', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'seat-css-')), 'sheet.css')
    writeFileSync(path, SHEET)
    const css = readSeatCss(path)
    const selectors = animatedBusySelectors(css)
    expect(selectors).toEqual([
      '.os-agent-row--working-stack .os-team-face',
      '.os-fav-tile--working-stack .os-fav-tile__face',
    ])
    for (const selector of selectors) {
      expect(selector.includes('data-avatar-motion'), selector).toBe(false)
      expect(reducedMotionStillMarksBusy(css, selector), selector).toBe(true)
      const painted = css.reducedMotion.find(
        (rule) =>
          rule.selector === selector && rule.decls.animation?.trim() === 'none',
      )
      expect(painted, selector).toBeTruthy()
      const cancellation = css.reducedMotion.find(
        (rule) =>
          rule.decls.animation?.trim() === 'none' &&
          rule.selector === `${GATE}${selector}`,
      )
      expect(cancellation, selector).toBeUndefined()
    }
  })
})

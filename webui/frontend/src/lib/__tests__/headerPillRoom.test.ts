import { describe, expect, it } from 'vitest'
import {
  headerPillRoom,
  pillFreeMiddlePx,
  pillGapPx,
} from '../headerPillRoom'

describe('header pill room from the measured free middle', () => {
  it('uses a 0.25rem gap when the pill has not published the token', () => {
    expect(pillGapPx('', 16)).toBe(4)
    expect(pillGapPx('0.5rem', 16)).toBe(8)
    expect(pillGapPx('6px', 16)).toBe(6)
  })

  it('hides the name under 6rem, the badge under 6.5rem, and keeps both above that', () => {
    // 59px is the narrow phone free middle the mobile clamp was measured
    // against. It is under a name (6rem = 96px at a 16px root) and must be an
    // avatar, not a two-letter truncation. 6.5rem = 104px is the badge floor
    // so a live 390px band (free middle ~114px) still paints Primary.
    expect(headerPillRoom(59, 16)).toBe('avatar')
    expect(headerPillRoom(95.9, 16)).toBe('avatar')
    expect(headerPillRoom(96, 16)).toBe('tight')
    expect(headerPillRoom(103.9, 16)).toBe('tight')
    expect(headerPillRoom(104, 16)).toBe('full')
    expect(headerPillRoom(114, 16)).toBe('full')
  })

  it('refuses an unmeasured band instead of inventing a room', () => {
    expect(pillFreeMiddlePx(null, 16, 4)).toBeNull()
    expect(pillFreeMiddlePx(110, null, 4)).toBeNull()
    expect(headerPillRoom(null, 16)).toBeNull()
    expect(headerPillRoom(59, Number.NaN)).toBeNull()
  })

  it('subtracts the gutter twice, matching the free-middle max-width', () => {
    expect(pillFreeMiddlePx(110, 16, 4)).toBe(86)
  })

  it('a collapsed 320px cluster (hamburger only) has room for the name and Primary', () => {
    // Band 320, left pad 16, hamburger ~44px at the end → inset 260.
    // 260 - 16 - 8 = 236px, well above the 6.5rem / 104px badge floor.
    const freePx = pillFreeMiddlePx(260, 16, 4)
    expect(freePx).toBe(236)
    expect(headerPillRoom(freePx, 16)).toBe('full')
  })
})

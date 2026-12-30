/**
 * How much of the floating identity pill auto mode may paint, decided from the
 * band's measured free middle.
 *
 * The pill's own width is `max-content`. Making that box a size container
 * (`container-type: inline-size`) sizes it as if it had no contents, so the
 * used width collapses to the padding and the border — about 10px on the
 * mobile rule — and the name disappears even when the free middle would have
 * held it. The room is therefore stamped from the same measurement that
 * already publishes the free middle, and the stylesheet hides the badge, then
 * the name, from that attribute.
 *
 * Thresholds are measured against a live phone band, not against the
 * 2118 stub-switcher harness. At 390 CSS px the free middle is ~114px
 * (inset 138 − left 16 − 8px gutter). Under 6rem there is no room for a
 * name; under 6.5rem the role badge leaves first so 390 can still paint
 * Primary. An unmeasured band returns null so the attribute is removed
 * and the pill keeps the name.
 */

export const HEADER_PILL_ROOM_ATTRIBUTE = 'data-os-pill-room'

/** Hide the role badge once the free middle is under this many root ems. */
export const PILL_ROOM_BADGE_REM = 6.5

/** Hide the painted name once the free middle is under this many root ems. */
export const PILL_ROOM_NAME_REM = 6

/**
 * The gutter the free-middle clamp subtracts twice. This is the fallback for
 * the token `--os-agent-pill-free-gap` when that custom property is not on the
 * pill yet; a mounted pill's computed value wins.
 */
export const PILL_FREE_GAP_FALLBACK_REM = 0.25

export type HeaderPillRoom = 'full' | 'tight' | 'avatar'

export function rootFontPx(
  root: Element | null = typeof document !== 'undefined' ? document.documentElement : null,
): number {
  if (!root || typeof getComputedStyle !== 'function') return 16
  const parsed = Number.parseFloat(getComputedStyle(root).fontSize)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16
}

/** `px` / `rem` only. Anything else is not a length this clamp can subtract. */
export function cssLengthToPx(raw: string, fontPx: number): number | null {
  const text = raw.trim()
  if (!text) return null
  const value = Number.parseFloat(text)
  if (!Number.isFinite(value)) return null
  if (text.endsWith('rem')) return value * fontPx
  if (text.endsWith('px')) return value
  return null
}

export function pillGapPx(raw: string, fontPx: number): number {
  return cssLengthToPx(raw, fontPx) ?? PILL_FREE_GAP_FALLBACK_REM * fontPx
}

/**
 * The gap token as the pill actually has it. `scope` is the layer the pill
 * lives in, or the document when the publisher has no layer.
 */
export function readPillGapPx(scope: ParentNode | null, fontPx: number): number {
  const pill =
    scope && typeof scope.querySelector === 'function'
      ? scope.querySelector('.os-agent-pill')
      : null
  const raw = pill ? getComputedStyle(pill).getPropertyValue('--os-agent-pill-free-gap') : ''
  return pillGapPx(raw, fontPx)
}

/** Free middle in px, or null when either edge was refused. */
export function pillFreeMiddlePx(
  insetPx: number | null,
  leftEndPx: number | null,
  gapPx: number,
): number | null {
  if (insetPx === null || leftEndPx === null) return null
  if (!Number.isFinite(insetPx) || !Number.isFinite(leftEndPx) || !Number.isFinite(gapPx)) {
    return null
  }
  return insetPx - leftEndPx - 2 * gapPx
}

export function headerPillRoom(freePx: number | null, fontPx: number): HeaderPillRoom | null {
  if (freePx === null || !Number.isFinite(freePx)) return null
  if (!Number.isFinite(fontPx) || fontPx <= 0) return null
  if (freePx < PILL_ROOM_NAME_REM * fontPx) return 'avatar'
  if (freePx < PILL_ROOM_BADGE_REM * fontPx) return 'tight'
  return 'full'
}

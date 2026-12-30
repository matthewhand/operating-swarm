/**
 * Is the top-right chat-header icon box SELF-SUFFICIENT against a transcript
 * scrolling underneath it?
 *
 * Why this is its own module
 * --------------------------
 * The judgement is the one thing in `measure-chat-chrome.mjs` with no geometry
 * behind it: everything else in that harness is a number read out of a real
 * engine, while this decides whether a pair of read numbers is acceptable. That
 * makes it the part most worth asserting directly, and it is unreachable from a
 * test while it sits inside the harness — `measure-chat-chrome.mjs` runs its
 * whole Chromium pass at import time, so a test importing it would measure
 * layout as a side effect of collecting assertions.
 *
 * So the rule lives here, `measure-chat-chrome.mjs` imports it, and
 * `tests/unit/test_chat_chrome_icon_box_2201.py` drives it through Node the way
 * `test_measure_gate_registry.py` drives `measureGates.mjs`. No side effects here
 * is what makes that possible.
 *
 * What changed, and why it is not a weakening
 * -------------------------------------------
 * This used to be an unconditional `backdrop-filter` requirement, inline in the
 * harness. #2201 (`472539bb5`, the Agy chrome owner) replaced the blur with an
 * OPAQUE fill on the theme background — `.os-chat-header__tools { background:
 * var(--color-base-100) }` — and migrated `measure-navbar-edge-tint.mjs` to
 * match, where a filter on this same box is now reported as a defect. The chat
 * harness was not in that commit's file list, so it kept asserting the
 * superseded mechanism: `measure:ci` went 28/29 with `chat-chrome` red on a
 * layout that was correct, and two harnesses in one `GATES` list held opposite
 * opinions about one element.
 *
 * The requirement never changed. The glyphs must never be composited over bare
 * transcript content. Only the set of mechanisms allowed to satisfy it widened,
 * to the two that can actually achieve it:
 *
 *   - OPAQUE (alpha >= OPAQUE_EPSILON) — nothing behind the box reaches the
 *     glyphs, so what scrolls under is irrelevant and contrast is a property of
 *     the theme alone. This is what ships today.
 *   - BLURRED (translucent AND filtered) — what scrolls under is averaged
 *     rather than shown. This is what shipped before #2201, and it is still
 *     accepted, so the migration did not narrow the gate onto today's mechanism.
 *
 * An EMPTY box is the defect, and that is what the old line was reaching for. A
 * fill too weak to hide anything AND too weak to be worth reading — 1% alpha,
 * unfiltered — is the same defect wearing a costume, so the floor is an epsilon
 * rather than `> 0`.
 *
 * Fails closed
 * ------------
 * A colour the parser does not recognise is NOT read as opaque. It returns
 * `{ ok: false }` with the offending string, because a gate that reports PASS
 * because it could not measure is the exact failure mode the measured-layout
 * gates exist to eliminate.
 *
 * The converse claim — that a filter on an opaque box is a wasted compositing
 * layer — stays with `measure-navbar-edge-tint.mjs`, which is that gate's single
 * owner. Asserting it here too would rebuild the duplicate opinion this module
 * was extracted to delete.
 */

import { parseColour } from './measuredColour.mjs'

/**
 * Below this alpha the fill is treated as "hides nothing".
 *
 * Not 1.0, because the shipped fill is `--color-base-100`, and a token that
 * re-derives per scheme could in principle land on a fractional alpha through a
 * future colour function without anyone intending a transparent icon box. Not 0
 * either, because `alpha: 0.01` is not a fill; it is a box that lets the
 * transcript through and darkens it by one percent.
 */
export const OPAQUE_EPSILON = 0.95

/**
 * Below this alpha, a blurred box is no better than an empty one.
 *
 * This is the floor the first draft of this rule got wrong, and the mistake is
 * worth recording because the assertion it produced looked entirely reasonable:
 * the check was `blurred && alpha > 0`, which accepts `rgb(0 0 0 / 0.01)` plus a
 * blur. A 1% fill blurred is a box the transcript reads through with the volume
 * turned down — the defect wearing a costume, in the one branch that was supposed
 * to be the permissive one. A fill nobody can see through the icon box has to
 * carry some weight before the blur is doing the work.
 *
 * `MIN_BLURRED_ALPHA` is well below the 78% the pre-#2201 design actually used,
 * so migrating the assertion has not narrowed what the old rule accepted in any
 * case a real stylesheet produces.
 */
export const MIN_BLURRED_ALPHA = 0.3

/**
 * @param {{ background?: string }} toolsFill the icon box's computed background
 * @param {string} [toolsBackdrop] its computed `backdrop-filter`
 * @returns {{ ok: boolean, detail: string }} `detail` always names the measured
 *   values, so a failure says what was read rather than only what was wanted.
 */
export function iconBoxSelfSufficiency(toolsFill, toolsBackdrop) {
  const background = toolsFill?.background
  const alpha = parseColour(background)?.alpha ?? null
  if (alpha === null) {
    return {
      ok: false,
      detail: `could not read the box's own fill (background=${background ?? 'unset'})`,
    }
  }
  const blurred = Boolean(toolsBackdrop) && toolsBackdrop !== 'none'
  if (alpha >= OPAQUE_EPSILON) return { ok: true, detail: `opaque (alpha ${alpha})` }
  if (blurred && alpha >= MIN_BLURRED_ALPHA) {
    return { ok: true, detail: `translucent (alpha ${alpha}) and blurred` }
  }
  return {
    ok: false,
    detail:
      `alpha ${alpha} against ${background}` +
      (blurred
        ? `, blurred by ${toolsBackdrop} — too weak a fill to read on (needs ${MIN_BLURRED_ALPHA})`
        : ', not blurred'),
  }
}

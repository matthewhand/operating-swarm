import { MessageSquare } from 'lucide-react'
import { GITHUB_ISSUES_URL } from '../lib/githubRelease'

/**
 * The rail's Feedback row.
 *
 * What this is
 * ------------
 * The rail used to reach the issue tracker through a bare 20x20 circled-i glyph
 * wedged into the right end of the hostname row — the rail's smallest hit
 * target, below the 24px minimum, and unmounted in the two narrowest bands (the
 * avatar-only rail suppressed it outright). It was also the wrong HIERARCHY: a
 * slot that was sized and coloured for an update ALARM ("Reload", "Update
 * available") spent its permanent presence on the case where nothing is wrong.
 *
 * So the affordance moved up a tier and the alarm kept the slot. The destination
 * is unchanged — `GITHUB_ISSUES_URL`, the same value the old idle branch opened,
 * in the same new tab with the same `noopener` isolation — and what changed is
 * that it now has a name, a 24px-clearing target, and a home at every rail
 * width. `UpdateChrome` still renders for the two states that are genuinely
 * about THIS deployment (the tab's SPA is behind the backend; a newer release
 * exists) and renders nothing at all when there is nothing to report.
 *
 * Where it sits, and why above Settings
 * --------------------------------------
 * Directly above Settings, and outside the `draggingId` ternary the recycle bin
 * replaces. Two reasons, both about not moving other people's work:
 *
 *  1. Settings is the last *chrome* row in the footer, and this keeps that true
 *     rather than superseding it — the hostname row now sits below it, because it
 *     is identity rather than chrome.
 *  2. The bin reserves `--os-footer-cluster-h` for exactly the cluster it
 *     conceals, which is Plugins + Routines + Groups. Adding a row inside that
 *     ternary without re-deriving the reserve would make the drag jolt the rail
 *     by the height of the row — the regression the reserve exists to prevent.
 *     Below the ternary, the cluster is untouched and so is its reserve.
 */
export const FEEDBACK_LABEL = 'Feedback'

export const FEEDBACK_TOOLTIP =
  'Report a bug or ask for something on the issue tracker'

/**
 * `openUrl` is injectable so a test can observe the destination without a
 * `window.open` stub that would also swallow every other window the rail opens.
 * The default is byte-identical to the old idle branch's.
 */
export default function RailFeedbackItem({
  openUrl,
}: {
  openUrl?: (url: string) => void
} = {}) {
  const open =
    openUrl ??
    ((url: string) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    })

  return (
    <button
      type="button"
      // The two hook classes are load-bearing, not decorative: `os-rail-footer-btn`
      // is what pins the 2rem row height in the avatar-only rail (#574 — without
      // it the whole footer jumps as the rail crosses that threshold) and
      // `os-rail-icon-badge` is what centres the glyph on the rail's shared
      // icon axis in compact mode (#1067/#1650).
      className="os-rail-footer-btn os-rail-feedback os-rail-icon-badge inline-flex items-center justify-center rounded-md p-1.5 text-sm text-base-content/60 hover:bg-base-300/30 hover:text-base-content"
      onClick={() => open(GITHUB_ISSUES_URL)}
      title={FEEDBACK_TOOLTIP}
      // A real button, so it is one tab stop in DOM order and Enter/Space
      // activate it — a nav row, not a popup, so there is no menu to arrow-key.
      // The accessible name is stated rather than inherited from the span: the
      // label span is `display: none` in the avatar-only rail, and a name that
      // appears and disappears with the width band is a name that stops being
      // announced exactly where the rail is hardest to read.
      aria-label={FEEDBACK_LABEL}
      data-testid="os-rail-feedback-button"
    >
      <MessageSquare className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="os-menu-label">Feedback</span>
    </button>
  )
}
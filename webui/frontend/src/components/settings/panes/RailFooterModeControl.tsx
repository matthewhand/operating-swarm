/**
 * The Aesthetics override for the rail footer's
 * collapsed/popout presentation, per viewport tier.
 *
 * Why this control exists at all, and not just for this one case. The UI
 * doctrine is that a phone/tablet/desktop difference is not allowed to be
 * hardcoded: the difference ships with a per-tier override in this section, the
 * way message-action visibility (#833) and the composer routing picker (#1215)
 * already do. Before this control, the footer difference was a bare
 * `@media (max-width: 639px)` plus a shipped constant with no store behind it —
 * a difference the operator could only turn off by making their window
 * narrower, which is not a setting.
 *
 * The cell IS the shipped default, not a separate reset: it reads
 * `DEFAULT_RAIL_FOOTER_MODE[tier]` when nothing is stored, so a cell that has
 * never been touched already says what the tier does today. That is the same
 * contract the notification-mode control in this pane uses.
 *
 * Three options per tier would be a second question nobody asked. Two are the
 * real ones: the footer's own rows (`rail`) or the collapsed popout
 * (`popout`).
 */
import { useEffect, useState } from 'react'
import {
  RAIL_FOOTER_MODE_CHANGED_EVENT,
  RAIL_FOOTER_MODES,
  loadRailFooterMode,
  saveRailFooterMode,
  type RailFooterMode,
  type ViewportTier,
} from '../../../lib/responsivePrefs'

/** Written out, not derived, so the label is a sentence an operator can read. */
const MODE_LABELS: Record<RailFooterMode, string> = {
  rail: 'All rows',
  popout: 'One button + popout',
}

/**
 * Why a tier ships what it ships. These are the reasons in `responsivePrefs.ts`,
 * in the words that belong in front of the person choosing.
 */
const MODE_HINTS: Record<RailFooterMode, string> = {
  rail: 'Every footer action is already on screen, at the rail’s own size.',
  popout:
    'The footer actions collapse behind one large button that opens a curved popout of large icons. Better to tap on a phone; costs a tap everywhere else.',
}

const TIERS: ReadonlyArray<{ id: ViewportTier; icon: string }> = [
  { id: 'mobile', icon: '📱' },
  { id: 'tablet', icon: '📟' },
  { id: 'desktop', icon: '🖥️' },
]

export function RailFooterModeControl() {
  const [pref, setPref] = useState(loadRailFooterMode)
  useEffect(() => {
    const sync = () => setPref(loadRailFooterMode())
    window.addEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(RAIL_FOOTER_MODE_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return (
    <div className="space-y-2" data-testid="rail-footer-mode-control">
      <p className="text-sm font-medium">Rail footer actions</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <thead>
            <tr>
              <th className="w-1/2">How the footer shows</th>
              {TIERS.map((tier) => (
                <th key={tier.id} className="text-center">
                  <span aria-hidden="true">{tier.icon}</span>{' '}
                  <span className="capitalize">{tier.id}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {RAIL_FOOTER_MODES.map((mode) => (
              <tr key={mode}>
                <td className="text-xs text-base-content/60">
                  <span className="block font-medium text-base-content">{MODE_LABELS[mode]}</span>
                  <span className="block">{MODE_HINTS[mode]}</span>
                </td>
                {TIERS.map((tier) => (
                  <td key={tier.id} className="text-center">
                    <input
                      type="radio"
                      className="radio radio-sm"
                      name={`rail-footer-mode-${tier.id}`}
                      checked={pref[tier.id] === mode}
                      aria-label={`${MODE_LABELS[mode]} on ${tier.id}`}
                      data-testid={`rail-footer-mode-${tier.id}-${mode}`}
                      onChange={() => {
                        setPref(saveRailFooterMode({ ...pref, [tier.id]: mode }))
                      }}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-base-content/60">
        Each device tier is its own choice. Phones ship the popout because the six footer icons are
        32px there — hard to tap — and they take up room the seat list needs; tablet and desktop ship
        all rows because there the footer is not competing for height. Changes apply immediately.
      </p>
    </div>
  )
}
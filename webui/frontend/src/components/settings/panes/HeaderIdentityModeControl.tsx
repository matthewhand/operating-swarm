/**
 * Aesthetics → Responsive & Viewport: how the floating header identity pill
 * presents the seat name on each device tier.
 *
 * Mobile ships `auto` so a 320/360 pill can drop the role badge and then the
 * painted name as its free middle shrinks, instead of truncating to two
 * letters and letting Primary paint outside the box. Tablet and desktop ship
 * `full`. Each cell is an explicit override — forcing `full` on a phone or
 * `avatar` on a desktop is the point of the control.
 */
import { useEffect, useState } from 'react'
import {
  HEADER_IDENTITY_CHANGED_EVENT,
  HEADER_IDENTITY_MODES,
  loadHeaderIdentityMode,
  saveHeaderIdentityMode,
  type HeaderIdentityMode,
} from '../../../lib/headerIdentityPrefs'
import { type ResponsivePref, type ViewportTier } from '../../../lib/responsivePrefs'

const MODE_LABELS: Record<HeaderIdentityMode, string> = {
  auto: 'Collapse when tight',
  full: 'Always show name',
  avatar: 'Avatar only',
}

const MODE_HINTS: Record<HeaderIdentityMode, string> = {
  auto: 'Hide the role badge, then the name, as the pill runs out of room. The full name stays on the tooltip.',
  full: 'Always paint the name and role badge. They stay inside the pill and ellipsize if needed.',
  avatar: 'Paint only the face. The full name is on the tooltip and the accessible name.',
}

const TIERS: ReadonlyArray<{ id: ViewportTier; icon: string }> = [
  { id: 'mobile', icon: '📱' },
  { id: 'tablet', icon: '📟' },
  { id: 'desktop', icon: '🖥️' },
]

export function HeaderIdentityModeControl() {
  const [pref, setPref] = useState(loadHeaderIdentityMode)
  useEffect(() => {
    const sync = () => setPref(loadHeaderIdentityMode())
    window.addEventListener(HEADER_IDENTITY_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(HEADER_IDENTITY_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return (
    <div className="space-y-2" data-testid="header-identity-mode-control">
      <p className="text-sm font-medium">Header agent label</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <caption className="sr-only">
            How the floating header agent label appears on each device tier
          </caption>
          <thead>
            <tr>
              <th className="w-1/2">How the header names the seat</th>
              {TIERS.map((tier) => (
                <th key={tier.id} className="text-center">
                  <span aria-hidden="true">{tier.icon}</span>{' '}
                  <span className="capitalize">{tier.id}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="text-xs text-base-content/60">
                Agent name and role badge on the floating header pill
                <span className="block text-base-content/40">
                  Phones ship collapse-when-tight so a 320px pill becomes a
                  face instead of two leftover letters with Primary hanging off it.
                </span>
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <select
                    className="select select-sm"
                    value={pref[tier.id]}
                    aria-label={`Header agent label on ${tier.id}`}
                    title={MODE_HINTS[pref[tier.id]]}
                    data-testid={`header-identity-mode-${tier.id}`}
                    onChange={(event) => {
                      const next: ResponsivePref<HeaderIdentityMode> = {
                        ...pref,
                        [tier.id]: event.target.value as HeaderIdentityMode,
                      }
                      setPref(saveHeaderIdentityMode(next))
                    }}
                  >
                    {HEADER_IDENTITY_MODES.map((mode) => (
                      <option key={mode} value={mode} title={MODE_HINTS[mode]}>
                        {MODE_LABELS[mode]}
                      </option>
                    ))}
                  </select>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
}

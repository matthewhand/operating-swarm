/**
 * Aesthetics → Responsive & Viewport: whether the side pane's bottom items
 * start collapsed behind a hamburger or expanded as today's full list.
 *
 * Phones ship collapsed so the agent list keeps the drawer height. Tablet
 * and desktop ship today's full list. Each cell is an explicit override —
 * forcing the full list on a phone or the hamburger on a desktop is the
 * point of the control. Settings stays outside the group on every choice.
 */
import {
  SIDE_PANE_BOTTOM_LAYOUTS,
  saveSidePaneBottomLayout,
  useSidePaneBottomLayoutPref,
  type SidePaneBottomLayout,
} from '../../../lib/sidePaneBottomLayoutPrefs'
import { type ResponsivePref, type ViewportTier } from '../../../lib/responsivePrefs'

const MODE_LABELS: Record<SidePaneBottomLayout, string> = {
  collapsed: 'Collapsed',
  expanded: 'Expanded',
}

const MODE_HINTS: Record<SidePaneBottomLayout, string> = {
  collapsed:
    'Keep Feedback in the hamburger to preserve agent list space.',
  expanded:
    'Keep Feedback in the rail; Stats, Plugins, Routines and Groups stay in the hamburger.',
}

const TIERS: ReadonlyArray<{ id: ViewportTier; icon: string }> = [
  { id: 'mobile', icon: '📱' },
  { id: 'tablet', icon: '📟' },
  { id: 'desktop', icon: '🖥️' },
]

export function SidePaneBottomLayoutControl() {
  const pref = useSidePaneBottomLayoutPref()

  return (
    <div className="space-y-2" data-testid="side-pane-bottom-layout-control">
      <p className="text-sm font-medium">Side pane bottom items</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <caption className="sr-only">
            Whether the side pane bottom items start collapsed or expanded on each device tier
          </caption>
          <thead>
            <tr>
              <th className="w-1/2">How the side pane bottom items start</th>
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
                Feedback
                <span className="block text-base-content/40">
                  The hamburger always includes Stats, Plugins, Routines and Groups.
                  Settings, the instance selector and Remote sessions remain visible.
                </span>
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <select
                    className="select select-sm"
                    value={pref[tier.id]}
                    aria-label={`Side pane bottom items on ${tier.id}`}
                    title={MODE_HINTS[pref[tier.id]]}
                    data-testid={`side-pane-bottom-layout-${tier.id}`}
                    onChange={(event) => {
                      const next: ResponsivePref<SidePaneBottomLayout> = {
                        ...pref,
                        [tier.id]: event.target.value as SidePaneBottomLayout,
                      }
                      saveSidePaneBottomLayout(next)
                    }}
                  >
                    {SIDE_PANE_BOTTOM_LAYOUTS.map((mode) => (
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

/**
 * Aesthetics → Responsive & Viewport: whether the top-right navbar buttons
 * start collapsed behind a hamburger or expanded as today's full row.
 *
 * Phones ship collapsed so the floating identity pill keeps the seat name
 * and role badge. Tablet and desktop ship as today's full row. Each cell is
 * an explicit override — forcing the full row on a phone or the hamburger
 * on a tablet or desktop is the point of the control.
 */
import {
  NAVBAR_TOOLS_LAYOUTS,
  saveNavbarToolsLayout,
  useNavbarToolsLayoutPref,
  type NavbarToolsLayout,
} from '../../../lib/navbarToolsLayoutPrefs'
import { type ResponsivePref, type ViewportTier } from '../../../lib/responsivePrefs'

const MODE_LABELS: Record<NavbarToolsLayout, string> = {
  collapsed: 'Collapsed',
  expanded: 'Expanded',
}

const MODE_HINTS: Record<NavbarToolsLayout, string> = {
  collapsed:
    'Hide the navbar buttons behind one hamburger so the floating identity pill can show the name and role badge.',
  expanded:
    'Show every navbar button, the way the row looks today. The identity pill squeezes to fit.',
}

const TIERS: ReadonlyArray<{ id: ViewportTier; icon: string }> = [
  { id: 'mobile', icon: '📱' },
  { id: 'tablet', icon: '📟' },
  { id: 'desktop', icon: '🖥️' },
]

export function NavbarToolsLayoutControl() {
  const pref = useNavbarToolsLayoutPref()

  return (
    <div className="space-y-2" data-testid="navbar-tools-layout-control">
      <p className="text-sm font-medium">Navbar buttons</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <caption className="sr-only">
            Whether the top-right navbar buttons start collapsed or expanded on each device tier
          </caption>
          <thead>
            <tr>
              <th className="w-1/2">How the navbar buttons start</th>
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
                Agents, history, computer, controls, theme and settings
                <span className="block text-base-content/40">
                  Phone starts collapsed so a 320px pill can keep the name
                  and Primary badge. Tablet and desktop start as the full row.
                </span>
              </td>
              {TIERS.map((tier) => (
                <td key={tier.id} className="text-center">
                  <select
                    className="select select-sm"
                    value={pref[tier.id]}
                    aria-label={`Navbar buttons on ${tier.id}`}
                    title={MODE_HINTS[pref[tier.id]]}
                    data-testid={`navbar-tools-layout-${tier.id}`}
                    onChange={(event) => {
                      const next: ResponsivePref<NavbarToolsLayout> = {
                        ...pref,
                        [tier.id]: event.target.value as NavbarToolsLayout,
                      }
                      saveNavbarToolsLayout(next)
                    }}
                  >
                    {NAVBAR_TOOLS_LAYOUTS.map((mode) => (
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

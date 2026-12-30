/** Display preferences for the identity fields still shown on the floating badge. */
import { useCallback, useEffect, useState } from 'react'
import {
  BADGE_HIDDEN_FIELDS_CHANGED_EVENT,
  applyBadgeHiddenAttribute,
  applyBadgeHiddenTiersFromUserPrefs,
  loadBadgeHiddenTiers,
  resetBadgeHiddenTiers,
  saveBadgeFieldHidden,
} from '../../../lib/badgeFieldPrefs'
import { BADGE_OPTIONAL_FIELDS, type BadgeOptionalField } from '../../../lib/badgeFields'
import { fetchUserPrefs } from '../../../lib/userPrefs'
import { VIEWPORT_TIERS, type ViewportTier } from '../../../lib/responsivePrefs'

/** The badge's paint order, described for a reader rather than a developer. */
const FIELD_LABELS: Record<Exclude<BadgeOptionalField, 'workspace'>, string> = {
  profileTitle: 'Profile title',
  roleAddress: 'Role address (role@rig)',
}

const FIELD_HINTS: Record<Exclude<BadgeOptionalField, 'workspace'>, string> = {
  profileTitle: 'The seat’s own title, on the line under its name.',
  roleAddress: 'The role@rig address. Removing it also removes the only role colour on the badge.',
}

const TIER_HINTS: Record<ViewportTier, string> = {
  mobile: 'Phones — the badge is clamped narrower here, so this is where a line costs the most.',
  tablet: 'Tablets.',
  desktop: 'Desktop — the badge has room for every field.',
}

function useBadgeHiddenTiers() {
  const [tiers, setTiers] = useState(loadBadgeHiddenTiers)
  useEffect(() => {
    const sync = () => setTiers(loadBadgeHiddenTiers())
    window.addEventListener(BADGE_HIDDEN_FIELDS_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    // The stamp is this pane's own side effect on the document root, re-applied
    // on mount so opening Settings cannot leave a stale attribute behind a
    // reset made in another tab.
    applyBadgeHiddenAttribute()
    void fetchUserPrefs().then((server) => {
      if (server && !server.empty) applyBadgeHiddenTiersFromUserPrefs(server)
    })
    return () => {
      window.removeEventListener(BADGE_HIDDEN_FIELDS_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return [tiers, setTiers] as const
}

export function FloatingBadgeFieldsControl() {
  const [tiers, setTiers] = useBadgeHiddenTiers()

  const toggle = useCallback((tier: ViewportTier, field: BadgeOptionalField, shown: boolean) => {
    setTiers(saveBadgeFieldHidden(tier, field, !shown))
  }, [setTiers])

  return (
    <div className="space-y-2" data-testid="floating-badge-fields-control">
      <p className="text-sm font-medium">Floating agent badge fields per device</p>
      <div className="overflow-x-auto">
        <table className="table table-sm">
          <caption className="sr-only">
            Show each optional field of the floating agent badge, per device tier
          </caption>
          <thead>
            <tr>
              <th scope="col" className="w-1/2">
                Show on the floating agent badge
              </th>
              {VIEWPORT_TIERS.map((tier) => (
                <th key={tier} scope="col" className="text-center">
                  <span aria-hidden="true">{TIER_ICONS[tier]}</span>{' '}
                  <span className="capitalize">{tier}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {BADGE_OPTIONAL_FIELDS.filter(field => field !== 'workspace').map((field) => (
              <tr key={field} data-testid={`badge-field-row-${field}`}>
                <th scope="row" className="text-xs font-normal text-base-content/60">
                  {FIELD_LABELS[field]}
                  <span className="block text-base-content/40">{FIELD_HINTS[field]}</span>
                </th>
                {VIEWPORT_TIERS.map((tier) => (
                  <td key={tier} className="text-center">
                    <input
                      type="checkbox"
                      className="toggle toggle-sm"
                      checked={!tiers[tier].includes(field)}
                      title={TIER_HINTS[tier]}
                      aria-label={`Show ${FIELD_LABELS[field]} on the floating agent badge, ${tier}`}
                      data-testid={`badge-field-${field}-${tier}`}
                      onChange={(e) => toggle(tier, field, e.target.checked)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-base-content/60" data-testid="badge-fields-copy">
        Every field ships shown on every tier, so this table starts as today’s
        badge. A field’s value is still recorded wherever it was recorded
        before — turning a row off stops the badge <em>painting</em> that line,
        and nothing else. The seat’s face, its name, and the selected member’s
        name are not in this table and cannot be removed: they are what tells
        you which seat is answering, and a badge with nothing to say would still
        be sitting over the navbar. The busy indicator is not a setting either.
      </p>
      <button
        type="button"
        className="btn btn-ghost btn-xs"
        onClick={() => setTiers(resetBadgeHiddenTiers())}
        data-testid="badge-fields-reset"
      >
        Show every field on every tier
      </button>
    </div>
  )
}

const TIER_ICONS: Record<ViewportTier, string> = {
  mobile: '📱',
  tablet: '📟',
  desktop: '🖥️',
}

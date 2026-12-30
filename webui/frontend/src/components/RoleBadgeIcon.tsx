/**
 * The role badge, drawn as an icon.
 *
 * The badge is the one place role colour is allowed to live (`AGENTS.md`), and
 * it is the one place a role is named. Both facts are why this component
 * exists as a single thing rather than as an icon plus a chip: an icon with no
 * name is a shape, and a chip with no icon is a word that reflows the row.
 *
 * Accessibility is the load-bearing part. The glyph is `aria-hidden` and the
 * badge itself is `role="img"` with the role's label as its accessible name, so
 * a screen reader reads "Support" rather than "graphic".
 *
 * The label is a direct TEXT CHILD of the badge, not a nested element, and that
 * is deliberate. Hiding it is then a matter of the badge's own `font-size: 0`,
 * which removes it from the visual flow while leaving it in the accessibility
 * tree. The alternative — a nested `.sr-only` span — is the more usual markup
 * and it breaks the convention this codebase established: the element carrying
 * the role word IS the badge, which is what several existing assertions look
 * the badge up by. With a nested span, `getByText('CoS')` returns the inner
 * span and the badge's `data-role` and role class appear to be missing, which
 * reads as the role badge having lost its identity rather than as a cosmetic
 * change. `font-size: 0` cannot widen the box either, so the row still does not
 * resize with the length of a role name.
 *
 * The component never picks a glyph itself - `roleBadgeIconIdFor` does - so the
 * rail row, the pinned tile and the gallery cannot disagree about one role.
 */
import type { CSSProperties } from 'react'
import {
  ROLE_BADGE_GLYPHS,
  isRoleBadgeIconId,
  roleBadgeIconIdFor,
} from '../lib/roleIcons'

export interface RoleBadgeIconProps {
  /** The role. Resolved to a glyph by `roleBadgeIconIdFor` unless `icon` is set. */
  role?: string
  /** Pin the glyph. Omit to let the role decide. */
  icon?: string
  /** The role's human name. This is the badge's accessible name. */
  label: string
  /** `data-role` / `data-kind` passthrough, so the row's own selectors work. */
  roleAttr?: string
  kind?: string
  /** The definition id the badge opens, for the clickable pin variant. */
  definitionId?: string
  size?: number
  className?: string
  style?: CSSProperties
  /** Extra attributes for the clickable pin variant. */
  interactiveProps?: Record<string, unknown>
}

const FALLBACK_GLYPH = ROLE_BADGE_GLYPHS.role

export function RoleBadgeIcon({
  role,
  icon,
  label,
  roleAttr,
  kind,
  definitionId,
  size = 12,
  className = '',
  style,
  interactiveProps,
}: RoleBadgeIconProps) {
  const iconId = isRoleBadgeIconId(icon) ? icon : roleBadgeIconIdFor(role)
  const Glyph = ROLE_BADGE_GLYPHS[iconId] ?? FALLBACK_GLYPH
  return (
    <span
      className={['os-agent-role-badge', 'os-role-badge', className].filter(Boolean).join(' ')}
      data-role={roleAttr ?? (typeof role === 'string' ? role : undefined)}
      data-kind={kind}
      data-role-icon={iconId}
      data-definition-id={definitionId}
      style={{ '--os-role-badge-size': `${size}px`, ...style } as CSSProperties}
      /* An icon has no text of its own, so the name is declared here. Without
         this the row would announce nothing and a screen-reader user could not
         tell a Support seat from an Advisor one. */
      role="img"
      aria-label={label}
      {...interactiveProps}
    >
      <Glyph />
      {label}
    </span>
  )
}

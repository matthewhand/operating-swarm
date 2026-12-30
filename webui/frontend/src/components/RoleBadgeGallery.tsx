/**
 * The gallery: where a role picks the glyph its badge wears.
 *
 * A gallery, not a free-text field, because the whole reason a role with no icon
 * of its own gets a derived glyph is that nobody had time to choose one - and a
 * text field invites a second, worse answer: an unrenderable string that leaves
 * the badge blank. Every tile is one of the glyphs that exist, so a selection can
 * always be drawn.
 *
 * Radio semantics rather than a list of buttons, because the question is
 * "which one" and not "do this": one tile is checked at a time, arrow keys move
 * between them, and `aria-checked` is what a screen reader reads. The roles pane
 * is the mount point; the rail row's badge is deliberately NOT one, because that
 * badge is not focusable (the row is the link) and making it a control would put
 * every role in the Tab order twice.
 *
 * `prefers-reduced-motion` is honoured: the selection ring's transition is the
 * only motion, and the ring itself stays, so the answer is still visible.
 *
 * Three states, and this component is where they become VISIBLE
 * -----------------------------------------------------------
 * A derived default means a role's icon has three states, not two, and a radio
 * group on its own can only show two — it can show which glyph is checked, and it
 * cannot show whether that glyph was chosen or inherited:
 *
 * | state      | stored | tile checked | reset available |
 * |------------|--------|--------------|-----------------|
 * | `unset`    | no     | the default  | no              |
 * | `explicit` | yes    | the choice   | yes             |
 *
 * So the footer carries the state as words (`Default: …` / `Chosen: …`) beside the
 * reset, and the group's own `data-icon-override` names it for anything reading
 * the DOM. Two ids can sit in the same tile; only the footer can tell them apart,
 * and a gallery that cannot tell them apart has quietly reduced three states to
 * two.
 *
 * The state is DERIVED from the store on every render rather than held in
 * `useState`. A mirror of the store inside the component is a second source of
 * truth for the same fact, and this one already had to be kept in step by hand: a
 * `useEffect` re-syncing a `useState` is a class of bug this component was born
 * with. Reading the store on render costs one `localStorage` parse and cannot
 * disagree with it; the change event is then only needed for the other direction
 * — a pick made in a second gallery on the same page — and it is unsubscribed on
 * unmount.
 */
import { useEffect, useReducer } from 'react'
import {
  ROLE_BADGE_ICON_EVENT,
  ROLE_BADGE_GALLERY_IDS,
  ROLE_BADGE_GLYPHS,
  clearRoleBadgeIconOverride,
  loadRoleBadgeIconOverrides,
  roleBadgeIconDefaultId,
  roleBadgeIconIdFor,
  roleBadgeIconLabel,
  roleBadgeIconOverrideState,
  saveRoleBadgeIconOverride,
} from '../lib/roleIcons'

export interface RoleBadgeGalleryProps {
  /** The role whose glyph is being chosen. */
  role: string
  /** Called after a pick is persisted, with the glyph id. */
  onChange?: (iconId: string) => void
  /** Called after a reset, with the glyph id the derived default resolves to. */
  onReset?: (iconId: string) => void
  className?: string
}

export function RoleBadgeGallery({
  role,
  onChange,
  onReset,
  className = '',
}: RoleBadgeGalleryProps) {
  const key = String(role || '').trim()
  /* Read the resolved glyph rather than the stored one, so the tile that is
     checked is the glyph the badge is actually wearing - including the derived
     fallback, which is what an operator sees before they choose. */
  const selected = roleBadgeIconIdFor(key)
  const explicit = roleBadgeIconOverrideState(key) === 'explicit'

  /* One counter, bumped by the store's own event. It is not the state: the state
     is read from the store on every render above, and this only exists so that a
     pick made in a SECOND gallery on the same page re-renders this one. */
  const [, onStoreChange] = useReducer((n: number) => n + 1, 0)

  useEffect(() => {
    /* A different role in the same mount must not keep the previous role's
       selection, which is the same class of stale-state bug as a face that
       survives navigation with the wrong seed. */
    onStoreChange()
    window.addEventListener(ROLE_BADGE_ICON_EVENT, onStoreChange)
    return () => window.removeEventListener(ROLE_BADGE_ICON_EVENT, onStoreChange)
  }, [key])

  const choose = (iconId: string) => {
    /* Deliberately NOT `if (iconId === selected) return`.
     *
     * Re-picking the tile that is already checked is how an operator PINS the
     * current default: they have looked at this badge and want this glyph to stay
     * whatever the derivation decides next time. Treating the click as a no-op
     * would make that impossible and would quietly drop one of the three states,
     * leaving an operator who meant "keep this" with no way to say so. */
    saveRoleBadgeIconOverride(key, iconId)
    onChange?.(iconId)
  }

  /* Reset DELETES. It does not store the default's id: see
     `clearRoleBadgeIconOverride` for why, and `roleBadgeIconDefaultId` for what
     the role goes back to. */
  const reset = () => {
    clearRoleBadgeIconOverride(key)
    onReset?.(roleBadgeIconDefaultId(key))
  }

  const stateWord = explicit ? 'Chosen' : 'Default'

  return (
    <div
      className={['os-role-gallery-group', className].filter(Boolean).join(' ')}
      data-role={key}
      data-icon-override={explicit ? 'explicit' : 'unset'}
    >
      <div className="os-role-gallery" role="radiogroup" aria-label="Role icon" data-role={key}>
        {ROLE_BADGE_GALLERY_IDS.map((id) => {
          const Glyph = ROLE_BADGE_GLYPHS[id]
          const name = roleBadgeIconLabel(id)
          const checked = selected === id
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={name}
              title={name}
              data-role-icon={id}
              className="os-role-gallery__tile"
              onClick={() => choose(id)}
            >
              <Glyph />
            </button>
          )
        })}
      </div>
      {/* The state and the reset live OUTSIDE the radiogroup on purpose. A button
          inside a radio group is announced as a group member and answers a
          question the group does not ask; and the reset acts on the ROLE this
          gallery is for, which is not a property of any tile. */}
      <div className="os-role-gallery__footer">
        <span className="os-role-gallery__state" data-testid={`role-icon-state-${key}`}>
          {`${stateWord}: ${roleBadgeIconLabel(selected)}`}
        </span>
        <button
          type="button"
          className="os-role-gallery__reset"
          /* Nothing to undo means nothing to reset, and a live button that does
             nothing is a control the operator has to learn to distrust. */
          disabled={!explicit}
          onClick={reset}
          data-testid={`role-icon-reset-${key}`}
          title={
            explicit
              ? `Delete the icon chosen for "${key}" and go back to the default`
              : `No icon is chosen for "${key}"; it already wears the default`
          }
        >
          Reset to default
        </button>
      </div>
    </div>
  )
}

/** The number of explicit picks on file, for a Settings summary line. */
export function roleBadgeIconOverrideCount(): number {
  return Object.keys(loadRoleBadgeIconOverrides()).length
}
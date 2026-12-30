/**
 * Role badges as icons: which glyph each role wears, and where a custom role's
 * choice is kept.
 *
 * The badge used to print the role as a lowercase word. That is the wrong
 * shape for the rail: the word is the widest thing on a row after the face, it
 * is the first thing to be clipped when the row narrows, and two roles that
 * differ only past the clip read as the same role. A glyph is a fixed square,
 * so the row stops reflowing with the length of the role name.
 *
 * Two decisions worth stating, because both are load-bearing:
 *
 * - **Pre canned roles get their own glyph, not a fallback.** `support` and
 *   `gate` are the only roles an operator meets often enough to recognise by
 *   shape, and a fleet where every seat wears the same dot has learned nothing.
 *   `gate` and `belay` deliberately share one glyph: they are the same role
 *   under two names, which `isBelay` already asserts.
 * - **A custom role with no explicit choice is assigned one DERIVED from its
 *   own name.** Not rolled at render time. A glyph chosen during render is
 *   re-chosen on the next render, which is the same class of churn-under-state
 *   defect as a face that changes under the user, and a value computed during
 *   render is what a store-less component cannot keep. Deriving makes the
 *   answer a pure function of the role string, so the same role wears the same
 *   glyph in the rail, in Settings, and after a reload, and an explicit pick
 *   from the gallery outranks the derived value without any reconciliation -
 *   it is a lookup, not a merge.
 *
 * Pure data + pure functions, no React, so the resolver is testable without a
 * renderer and the glyph set cannot be split across two definitions.
 */
import type { ComponentType, SVGProps } from 'react'
import { normalizeAgentRole } from './agentRoles'

export const ROLE_BADGE_ICON_KEY = 'swarm_role_badge_icons'
export const ROLE_BADGE_ICON_EVENT = 'swarm:role-badge-icons'

/** A glyph, drawn on a 16-unit grid and stroked with `currentColor`. */
export type RoleBadgeIconGlyph = ComponentType<SVGProps<SVGSVGElement>>

function glyph(paths: string[]): RoleBadgeIconGlyph {
  // One component per icon, built from its own path data, so the set is a
  // value in this file rather than nine component declarations that can drift.
  const Glyph = (props: SVGProps<SVGSVGElement>) => (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
  Glyph.displayName = 'RoleBadgeGlyph'
  return Glyph
}

/** One drawable piece of a glyph, painted on its own terms. */
export interface RoleBadgeGlyphPart {
  /** Stable identity, so one glyph may repeat the same path twice. */
  key: string
  /** Path data on the same 16-unit grid as every other glyph. */
  d: string
  /**
   * `stroke` — outlined in the badge's ink. Every glyph in the set except one
   * is drawn this way.
   *
   * `fill` — solid ink, no stroke. A fill is what survives being 8.6px wide: a
   * 0.86px outline at that size is one antialiased line, while a filled shape is
   * still a shape. The primary badge's star is filled for exactly that reason,
   * and its enclosing ring is NOT, because a filled ring at the same size is a
   * solid disc with a hole too small to survive.
   */
  paint: 'stroke' | 'fill'
  /** Only for `stroke` parts, and only when they need a weight of their own. */
  strokeWidth?: number
}

/**
 * A glyph whose parts are painted independently, which is what "a star inside a
 * circle" actually requires.
 *
 * Authored as one asset it would have a single stroke weight and a single fill,
 * so the two shapes could not both be right: at the smallest badge the ring wants
 * a thinner stroke than the default so it does not close onto the star, and the
 * star wants no stroke at all so it reads as a solid rather than an outline. One
 * weight cannot be both, and the shape that loses is always the star — it is the
 * smaller of the two, so it is what the ring's stroke eats.
 *
 * The parts are also what makes the pair assertable. A composed glyph renders as
 * two sibling shapes whose paint attributes differ, so "the ring does not swallow
 * the star" is a statement about geometry a test can measure, rather than a
 * claim about how a single path happens to look.
 */
function composed(parts: RoleBadgeGlyphPart[]): RoleBadgeIconGlyph {
  const Glyph = (props: SVGProps<SVGSVGElement>) => (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {parts.map((part) => (
        <path
          key={part.key}
          d={part.d}
          fill={part.paint === 'fill' ? 'currentColor' : 'none'}
          stroke={part.paint === 'stroke' ? 'currentColor' : 'none'}
          strokeWidth={part.paint === 'stroke' ? (part.strokeWidth ?? 1.6) : undefined}
          data-glyph-part={part.key}
        />
      ))}
    </svg>
  )
  Glyph.displayName = 'RoleBadgeComposedGlyph'
  return Glyph
}

/**
 * The set. Ids are stable strings, not array indices: they are written to
 * localStorage when an operator picks one, so reordering this object must not
 * silently re-point a saved choice at a different glyph.
 */
export const ROLE_BADGE_GLYPHS: Record<string, RoleBadgeIconGlyph> = {
  /* Primary (OS Bot) — a gold star inside a ring. First, because it is the seat
     an operator looks at most: it is a singleton, so there is exactly one of them
     in any rail and nothing for it to be confused with.

     The shape is a COMPOSITION, not one asset, and the two parts are painted
     differently on purpose:

     - The ring is stroked at 1.3 rather than the set's 1.6. A 1.6 ring closes
       onto a star this size, and the shape that loses is always the star,
       because it is the smaller of the two.
     - The star is FILLED with no stroke. At the smallest badge the glyph box is
       8.64px, so a 0.86px outline is one antialiased line while a filled shape is
       still a shape. It is also the only filled glyph in the set, which is what
       keeps it from being read as another outline at a glance.

     On the 16-unit grid the ring's inner edge sits at 6.25 and the star's furthest
     tip reaches 4.45, so the clear gap is 1.8 units. Rendered at the 12px rail
     badge that is a 4.56px-wide star with a 0.97px gap and a 0.70px ring — a gap
     1.4x the ring's own stroke width, which is the relation that keeps the two
     shapes told apart. `measure-role-badge-gold-2060` measures all four of those
     in a real engine rather than trusting this comment. */
  primary: composed([
    { key: 'ring', d: 'M14.9 8A6.9 6.9 0 1 1 1.1 8A6.9 6.9 0 0 1 14.9 8Z', paint: 'stroke', strokeWidth: 1.3 },
    { key: 'star', d: 'M8 3.55 9.308 6.2 12.232 6.625 10.116 8.688 10.616 11.6 8 10.225 5.384 11.6 5.884 8.688 3.768 6.625 6.692 6.2Z', paint: 'fill' },
  ]),
  /* Support — a life-ring: the seat you go to when something is stuck. */
  support: glyph(['M8 1.6a6.4 6.4 0 1 0 0 12.8A6.4 6.4 0 0 0 8 1.6Z', 'M5 5l6 6', 'M11 5l-6 6']),
  /* Belay / gate — a rope through a carabiner: the seat that holds the line. */
  belay: glyph(['M5 2.5v4a3 3 0 0 0 6 0v-4', 'M8 9.5v4', 'M5.5 13.5h5']),
  /* Skeptic — a magnifier: the seat that looks again before it agrees. */
  skeptic: glyph(['M7 1.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 7 1.8Z', 'M10.8 10.8 14 14']),
  /* Advisor — a speech mark: the seat that talks, not the seat that runs. */
  advisor: glyph(['M8 1.8c-3.2 0-5.6 1.9-5.6 4.3 0 1.5.9 2.8 2.3 3.6l-.7 2.2 3-1.7h1', 'M8 1.8c3.2 0 5.6 1.9 5.6 4.3 0 1.5-.9 2.8-2.3 3.6l.7 2.2-3-1.7']),
  /* Chief of staff — a compass rose: the seat that sets the heading. */
  chief_of_staff: glyph(['M8 1.6 9.7 6.3 14.4 8l-4.7 1.7L8 14.4 6.3 9.7 1.6 8l4.7-1.7Z']),
  /* Admin — a key: the seat that grants access. */
  admin: glyph(['M10.4 1.8a3.4 3.4 0 1 0-3.1 4.5L2 11.6v2.4h2.4v-1.6h1.6v-1.6h1.6l1.2-1.2a3.4 3.4 0 0 0 3.6-6.2Z', 'M11.6 4.4h.01']),
  /* Engineer — a wrench: the seat that fixes it. */
  engineer: glyph(['M9.9 1.9a3.6 3.6 0 0 0-3 5.5L1.9 12.4l1.7 1.7 5-5a3.6 3.6 0 0 0 5.5-3l-2.3 2.3-2-.5-.5-2Z']),
  /* Suggestions — a spark: the seat that offers, not the seat that commits. */
  suggestions: glyph(['M8 1.6 9.3 5.6 13.3 6.9 9.3 8.2 8 12.2 6.7 8.2 2.7 6.9 6.7 5.6Z', 'M12.8 11.4h.01']),
  /* Team — a pair of figures, for the `data-kind` badges the rail draws. */
  team: glyph(['M6 2.2a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z', 'M2.2 13.2c0-2.2 1.7-3.6 3.8-3.6s3.8 1.4 3.8 3.6', 'M11 3.1a1.8 1.8 0 0 1 0 3.5', 'M11.6 9.9c1.4.4 2.4 1.6 2.4 3.3']),
  /* Remote — a plug: the same idea for a seat driven by a remote harness. */
  remote: glyph(['M5.4 1.8v3.4', 'M10.6 1.8v3.4', 'M3.2 5.2h9.6v2.4a4.8 4.8 0 0 1-9.6 0Z', 'M8 12.4v1.8']),
  /* Generic role mark — the answer for a custom role with nothing to go on.
     A ring rather than a filled dot: at 10px a solid disc and a 1px ring are
     told apart far more reliably than two solid discs of different sizes. */
  role: glyph(['M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8Z']),
  /* Archived — for a role that has been switched off but is still on a seat.
     Present in the gallery so an operator can mark a role as deliberately
     retired without deleting it. */
  archived: glyph(['M2.4 3.4h11.2v2.2H2.4Z', 'M3.4 5.6v7h9.2v-7', 'M6.4 8.2h3.2']),
  /* #1743 — the two boolean filter seats. `filter_in` is a funnel: something may
     go in. `filter_out` is the same funnel with a bar across it: something is
     kept back. The pair is deliberately legible at 10px without colour, because
     the pair is read as a pair. */
  filter_in: glyph([
    'M2.6 3.4h10.8L9.3 8.1v4.4l-2.6 1.3V8.1L2.6 3.4Z',
  ]),
  filter_out: glyph([
    'M2.6 3.4h10.8L9.3 8.1v4.4l-2.6 1.3V8.1L2.6 3.4Z',
    'M5.4 6.2 8.6 9.4',
    'M8.6 6.2 5.4 9.4',
  ]),
}

export const ROLE_BADGE_ICON_IDS = Object.keys(ROLE_BADGE_GLYPHS)

export const ROLE_BADGE_ICON_LABELS: Record<string, string> = {
  primary: 'Gold star',
  support: 'Life ring',
  belay: 'Belay rope',
  skeptic: 'Magnifier',
  advisor: 'Speech',
  chief_of_staff: 'Compass',
  admin: 'Key',
  engineer: 'Wrench',
  suggestions: 'Spark',
  // #1743
  filter_in: 'Funnel (allow in)',
  filter_out: 'Blocked funnel (hold back)',
  team: 'Team',
  remote: 'Remote',
  role: 'Role',
  archived: 'Archived',
}

/**
 * The glyph ids the gallery offers, in a deliberate reading order: the roles
 * the operator meets, then the shapes a custom role might want, then the two
 * that mean something about the role rather than what it does.
 */
export const ROLE_BADGE_GALLERY_IDS = [
  'primary',
  'support',
  'belay',
  'skeptic',
  'advisor',
  'chief_of_staff',
  'admin',
  'engineer',
  'suggestions',
  // #1743 — grouped after `suggestions` because both filter seats are consulted
  // by the product rather than chosen to do a job, and an operator scanning the
  // gallery meets them in the same breath.
  'filter_in',
  'filter_out',
  'team',
  'remote',
  'role',
  'archived',
] as const

/**
 * The glyphs a role with no opinion of its own is DERIVED into.
 *
 * Exported because the resolver and the reason these three are missing have to
 * be the same fact, and because the size of this list is load-bearing in a way a
 * reader cannot see: adding a glyph to the gallery changes `hash % length` for
 * EVERY derived role, so a new entry silently re-rolls every custom role's face
 * on upgrade. `primary` is therefore offered in the gallery but kept out of here
 * — it is the one glyph that asserts a RANK rather than a job, exactly as
 * `archived` asserts a state and `role` asserts the absence of a pick, and
 * deriving it onto a role called "archivist" would be a claim nobody made.
 *
 * #1743 adds `filter_in` / `filter_out` to the gallery for the same reason and
 * therefore out of here: a glyph that means a gate must not be derived onto a
 * custom role called "bouncer", because the product never asserted that the role
 * filters anything. Both additions are *exclusions*, so the length stays 10 and
 * no derived custom role re-rolls its face on upgrade — the property
 * `RoleBadgeIconOverride2060.test.tsx` asserts by length. If a future change adds
 * a glyph to the rotation instead, that test is what must be updated first.
 */
export const DERIVED_ROLE_BADGE_ICON_IDS = ROLE_BADGE_GALLERY_IDS.filter(
  (id) =>
    id !== 'role' &&
    id !== 'archived' &&
    id !== 'primary' &&
    id !== 'filter_in' &&
    id !== 'filter_out',
)

export function isRoleBadgeIconId(value: unknown): value is string {
  return typeof value === 'string' && value in ROLE_BADGE_GLYPHS
}

/** The gallery's human name for a glyph, falling back to the id. */
export function roleBadgeIconLabel(id: string): string {
  return ROLE_BADGE_ICON_LABELS[id] ?? id
}

/** FNV-1a, the same hash the avatar motion seeds use, salted per role name. */
function hash(text: string): number {
  let h = 2166136261
  const key = `role-badge-icon:${text}`
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** The `kind` badges the rail draws, which are not `AgentRole` values. */
function kindIconId(value: string): string | null {
  if (value === 'team' || value === 'remote') return value
  return null
}

/**
 * Role → glyph, for the roles the product ships.
 *
 * `gate` and `belay` point at ONE glyph on purpose: they are the same role
 * under two names, and `isBelay` already treats them as one. Two names for one
 * badge that wore two different shapes would have been a second way for the
 * same role to look like two roles.
 */
const PRECANNED_ROLE_GLYPHS: Record<string, string> = {
  primary: 'primary',
  support: 'support',
  gate: 'belay',
  belay: 'belay',
  skeptic: 'skeptic',
  advisor: 'advisor',
  chief_of_staff: 'chief_of_staff',
  admin: 'admin',
  engineer: 'engineer',
  suggestions: 'suggestions',
  // #1743 — the two boolean filter seats get glyphs of their own for the same
  // reason `gate` and `belay` share one: sharing a glyph would make the glyph
  // carry no information, and a derived funnel on an unrelated custom role would
  // claim that role filters something.
  filter_in: 'filter_in',
  filter_out: 'filter_out',
  team: 'team',
  remote: 'remote',
  /* `default` is the ABSENCE of a role, so it wears the plain ring. Anything
     else would claim the seat has a role. */
  default: 'role',
}

export function loadRoleBadgeIconOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ROLE_BADGE_ICON_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [role, id] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof role === 'string' && role && isRoleBadgeIconId(id)) out[role] = id
    }
    return out
  } catch {
    // A corrupted override must never take the badge down: the role still
    // needs a glyph, so an unreadable store reads as "no explicit choice".
    return {}
  }
}

function saveOverrides(next: Record<string, string>): void {
  try {
    localStorage.setItem(ROLE_BADGE_ICON_KEY, JSON.stringify(next))
  } catch {
    /* persistence is best-effort */
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(ROLE_BADGE_ICON_EVENT, { detail: next }))
    } catch {
      /* window unavailable */
    }
  }
}

/**
 * Pin a role's glyph. An unrecognised id is rejected rather than stored, so a
 * typo or a stale client cannot leave a role pointing at a glyph that no
 * longer exists and render a blank badge.
 *
 * Storing the id a role ALREADY wears is a real write, not a no-op: it is how an
 * operator pins the current default so a later change to the derivation cannot
 * move a role they have looked at and accepted.
 */
export function saveRoleBadgeIconOverride(role: string, iconId: string): Record<string, string> {
  const key = String(role || '').trim()
  if (!key || !isRoleBadgeIconId(iconId)) return loadRoleBadgeIconOverrides()
  const next = { ...loadRoleBadgeIconOverrides(), [key]: iconId }
  saveOverrides(next)
  return next
}

/**
 * Drop every stored choice. Used by the pane's reset-all, which is the one reset
 * in this feature that is confirmed: it discards N deliberate choices at once,
 * across roles the operator is not necessarily looking at.
 */
export function clearRoleBadgeIconOverrides(): void {
  saveOverrides({})
}

/**
 * Reset ONE role to its default by DELETING the stored choice.
 *
 * It must not write {@link roleBadgeIconDefaultId} into the store instead. That
 * would leave the role in the `explicit` state wearing the same glyph, which
 * looks identical to an operator who deliberately picked it and then quietly
 * refuses the next change to the derivation — the failure the three-state design
 * exists to prevent, introduced by the very control that is supposed to fix it.
 *
 * Deleting is also what makes the reset idempotent and safe to call on a role
 * that has nothing stored.
 */
export function clearRoleBadgeIconOverride(role: string): Record<string, string> {
  const next = { ...loadRoleBadgeIconOverrides() }
  delete next[String(role || '').trim()]
  saveOverrides(next)
  return next
}

/**
 * The glyph a role wears when nobody has overridden it.
 *
 * Split out from {@link roleBadgeIconIdFor} because the two are different
 * questions, and a UI that has to answer both cannot afford one function: "what
 * does this role wear?" and "what WOULD this role wear if the stored choice were
 * removed?" agree exactly when nothing is stored, and disagree exactly when
 * something is. Reset has to be able to say which of the two it is going back to,
 * and an explicit choice that happens to equal the default has to be able to
 * survive a change to this function — which it cannot if the default is only
 * reachable through the same lookup that consults the override.
 *
 * Pre canned role → its own glyph. Anything else → the plain `role` glyph, or,
 * for a custom role, one derived from its own name so a fleet of custom roles is
 * not a wall of identical rings. Every branch is a pure function of its input,
 * so the answer cannot change between two renders of the same role.
 */
export function roleBadgeIconDefaultId(role: unknown): string {
  const raw = String(role ?? '').trim().toLowerCase()
  if (!raw) return 'role'
  const kind = kindIconId(raw)
  if (kind) return kind
  const precanned = PRECANNED_ROLE_GLYPHS[raw]
  if (precanned) return precanned
  const normalized = normalizeAgentRole(raw)
  if (typeof normalized === 'string' && PRECANNED_ROLE_GLYPHS[normalized]) {
    return PRECANNED_ROLE_GLYPHS[normalized]
  }
  const candidates = DERIVED_ROLE_BADGE_ICON_IDS
  const picked = candidates[hash(raw) % candidates.length]
  return picked ?? 'role'
}

/**
 * The glyph a role wears.
 *
 * A stored choice outranks the default; anything else wears
 * {@link roleBadgeIconDefaultId}. A lookup, not a merge — there is no
 * reconciliation step that could disagree with either input.
 */
export function roleBadgeIconIdFor(role: unknown): string {
  const raw = String(role ?? '').trim().toLowerCase()
  if (!raw) return 'role'
  const kind = kindIconId(raw)
  if (kind) return kind
  const explicit = loadRoleBadgeIconOverrides()[raw]
  if (isRoleBadgeIconId(explicit)) return explicit
  return roleBadgeIconDefaultId(raw)
}

/**
 * Which of the THREE states a role's icon is in.
 *
 * A derived default means "nothing stored" is a real state with its own meaning,
 * and collapsing it is the defect this enum exists to prevent:
 *
 * | state      | stored | what the badge wears          |
 * |------------|--------|-------------------------------|
 * | `unset`    | no     | {@link roleBadgeIconDefaultId} |
 * | `explicit` | yes    | what the operator chose        |
 *
 * `unset` and `explicit` can resolve to the SAME glyph id, and that is the
 * point: an operator who picks the glyph a role already wears has pinned it, and
 * the next change to the derivation must not silently undo that. A reset that
 * WROTE the default's id would collapse the two, which is why
 * {@link clearRoleBadgeIconOverride} deletes rather than stores.
 */
export type RoleBadgeIconOverrideState = 'unset' | 'explicit'

/**
 * The stored glyph id for a role, or `null` when the default governs.
 *
 * `null` is not "an id that happens to be the default" — it is the absence of a
 * stored choice, and every caller that cares about the difference asks this
 * rather than comparing ids.
 */
export function roleBadgeIconOverride(role: unknown): string | null {
  const raw = String(role ?? '').trim().toLowerCase()
  if (!raw) return null
  const explicit = loadRoleBadgeIconOverrides()[raw]
  return isRoleBadgeIconId(explicit) ? explicit : null
}

/** Which of the three states this role is in. */
export function roleBadgeIconOverrideState(role: unknown): RoleBadgeIconOverrideState {
  return roleBadgeIconOverride(role) === null ? 'unset' : 'explicit'
}

/**
 * True when an operator chose this role's glyph, rather than wearing the default.
 *
 * The stored choice is consulted FIRST and unconditionally. It used to consult
 * the precanned table first and answer `false` for a shipped role without ever
 * looking at the store — while the resolver, which honours the store, wore the
 * operator's pick. Two functions answering the same question differently is how a
 * Settings pane ends up reporting "default" for a badge that is plainly not the
 * default, so this is now {@link roleBadgeIconOverrideState} and nothing else.
 */
export function roleBadgeIconIsCustom(role: unknown): boolean {
  return roleBadgeIconOverrideState(role) === 'explicit'
}

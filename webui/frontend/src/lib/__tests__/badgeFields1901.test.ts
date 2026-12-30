/**
 * #1901 — what the floating agent badge may stop painting, and what it may not.
 *
 * The taxonomy is the deliverable; the code that reads it is three rules in
 * `index.css`. So the tests here are about the TAXONOMY's claims, each of which
 * is a decision somebody could get wrong in a way no screenshot shows:
 *
 *  1. the census is right — the badge paints the three optional rows and holds
 *     three floor rows, and nothing else is offered as toggleable;
 *  2. the floor is UNREACHABLE from a preference, not merely undocumented;
 *  3. "all off" is a defined, non-empty badge;
 *  4. the stored shape is a set, in a canonical order, that a future field
 *     cannot ride in on switched off.
 */
import { describe, expect, it } from 'vitest'
import {
  BADGE_FLOOR_FIELDS,
  BADGE_OPTIONAL_FIELDS,
  DEFAULT_BADGE_HIDDEN_TIERS,
  badgeHiddenTiersToWire,
  badgeVisibilityForTier,
  emptyBadgeHiddenTiers,
  normalizeBadgeHiddenTiers,
  normalizeBadgeOptionalFields,
  resolveBadgeVisibility,
  type BadgeField,
} from '../badgeFields'
import { VIEWPORT_TIERS } from '../responsivePrefs'

describe('#1901 the census: exactly three fields are toggleable', () => {
  it('names the three rows the badge paints below its name', () => {
    // Each id names ONE element, and the element it names is asserted against
    // the rendered badge in `badgeFieldOrder1901.test.tsx`. A fourth entry here
    // without a row there is a control for a field the badge does not have.
    expect(BADGE_OPTIONAL_FIELDS).toEqual(['profileTitle', 'roleAddress', 'workspace'])
  })

  it('holds the floor as data, so the guarantee has something to be asserted against', () => {
    // The seat's face, its name, and — for a group or a `?session=` chat — the
    // only thing naming the selected member. The badge's job is one sentence,
    // and these are the three ways it says it.
    expect(BADGE_FLOOR_FIELDS).toEqual(['face', 'name', 'member'])
  })

  it('keeps the floor and the toggleable set disjoint', () => {
    // A field that is both would be a floor row with a toggle beside it, which
    // is the only way the "cannot be switched off" claim could be quietly
    // untrue: the control would exist, and clicking it would do nothing.
    const floor = new Set<string>(BADGE_FLOOR_FIELDS)
    const overlap = BADGE_OPTIONAL_FIELDS.filter((field) => floor.has(field))
    expect(overlap).toEqual([])
  })

  it('offers no toggle for a field it does not paint', () => {
    // The request that started this shipped a guessed list including "status".
    // The badge has no working state of its own — it is the avatar's — so
    // "status" is not a row and must not appear as one.
    expect(BADGE_OPTIONAL_FIELDS as readonly string[]).not.toContain('status')
    // Nor is the action cluster: those are controls, and a toggle that unmounts
    // a control removes a route rather than a word.
    expect(BADGE_OPTIONAL_FIELDS as readonly string[]).not.toContain('actions')
    expect(BADGE_OPTIONAL_FIELDS as readonly string[]).not.toContain('name')
  })
})

describe('#1901 the floor cannot be reached from a preference', () => {
  it('drops a stored value that names the floor, however it is spelled', () => {
    // The value an attacker-with-a-preference or a buggy client would send in
    // order to switch the badge's name off. Every spelling is dropped, because
    // `normalizeBadgeOptionalFields` has exactly one membership test and the
    // floor is not in the set it tests against.
    expect(normalizeBadgeOptionalFields(['name', 'face', 'member', 'NAME'])).toEqual([])
  })

  it('does not rescue a padded id, so two clients cannot disagree on it', () => {
    // Deliberately strict rather than forgiving. A trim here would make
    // `' workspace '` a valid field to this reader while another reader that
    // did not trim rejected it, and the two would then store different bytes for
    // the same intent — which is the property the canonical-order filter above
    // exists to guarantee. A padded id is a value no reader can interpret, so it
    // is dropped like any other unknown one, and the operator keeps the shipped
    // default rather than a half-applied setting.
    expect(normalizeBadgeOptionalFields(['workspace', ' roleAddress '])).toEqual(['workspace'])
  })

  it('drops an id no reader can interpret instead of passing it through', () => {
    // A field name from a future build, a typo, and a non-string. None of them
    // may become a stored value, because the stylesheet's `~=` match would
    // carry it into the document root's attribute and out of the badge's
    // taxonomy.
    expect(
      normalizeBadgeOptionalFields(['workspaceX', 'workspac', 'workspace ', 7, null, {}, 'workspace']),
    ).toEqual(['workspace'])
  })

  it('leaves the floor visible whatever the stored set says', () => {
    const visibility = resolveBadgeVisibility(['profileTitle', 'roleAddress', 'workspace', 'name' as never])
    for (const field of BADGE_FLOOR_FIELDS) {
      expect(visibility[field], `${field} is the badge's meaning, not a display preference`).toBe(true)
    }
  })
})

describe('#1901 all-off degrades to a defined badge, not a blank one', () => {
  it('keeps the floor when every optional field is switched off', () => {
    const visibility = resolveBadgeVisibility([...BADGE_OPTIONAL_FIELDS])
    expect(BADGE_OPTIONAL_FIELDS.map((f) => visibility[f])).toEqual([false, false, false])
    expect(BADGE_FLOOR_FIELDS.map((f) => visibility[f])).toEqual([true, true, true])
  })

  it('makes the shipped default mean today’s badge, and the all-off state mean the floor', () => {
    // Two distinct states, both non-empty, and the control reaches both. If the
    // empty set meant "all off", the shipped default would already be a state
    // the operator had to undo before the badge looked like anything they had
    // seen — which would make these a behaviour change rather than a setting.
    const shipped = resolveBadgeVisibility([])
    expect(BADGE_OPTIONAL_FIELDS.map((f) => shipped[f])).toEqual([true, true, true])

    const allOff = resolveBadgeVisibility([...BADGE_OPTIONAL_FIELDS])
    expect(BADGE_OPTIONAL_FIELDS.map((f) => allOff[f])).toEqual([false, false, false])
    // What the two states share is the floor, and it is the whole of the
    // all-off badge.
    for (const field of BADGE_FLOOR_FIELDS) {
      expect(shipped[field]).toBe(true)
      expect(allOff[field]).toBe(true)
    }
  })

  it('paints the whole floor for every subset of the optional set', () => {
    // Exhaustive over 2³, because the guarantee is "no stored value can produce
    // a badge with nothing to say" and the only way to be sure of that is to
    // ask every value there is.
    for (let mask = 0; mask < 1 << BADGE_OPTIONAL_FIELDS.length; mask += 1) {
      const hidden = BADGE_OPTIONAL_FIELDS.filter((_, i) => mask & (1 << i))
      const visibility = resolveBadgeVisibility(hidden)
      expect(BADGE_FLOOR_FIELDS.every((f) => visibility[f]), `hidden=${hidden.join(',')}`).toBe(true)
      expect(BADGE_OPTIONAL_FIELDS.map((f) => visibility[f])).toEqual(
        BADGE_OPTIONAL_FIELDS.map((f) => !hidden.includes(f)),
      )
    }
  })

  it('never reports a field that is in neither list', () => {
    // A visibility map is `Record<BadgeField, boolean>`, so a caller can read
    // any field without a guard. This is the assertion that the two lists cover
    // it: a third unlisted field would be `undefined`, which reads as false in a
    // conditional and would hide a floor row that is not on the floor.
    const keys = Object.keys(resolveBadgeVisibility([])).sort()
    const union = [...BADGE_OPTIONAL_FIELDS, ...BADGE_FLOOR_FIELDS].sort()
    expect(keys).toEqual(union)
    for (const field of union as BadgeField[]) {
      expect(typeof resolveBadgeVisibility([])[field]).toBe('boolean')
    }
  })
})

describe('#1901 the stored shape is a canonical set, per tier', () => {
  it('ships nothing hidden on any tier, which is the badge as it is today', () => {
    for (const tier of VIEWPORT_TIERS) {
      expect(DEFAULT_BADGE_HIDDEN_TIERS[tier]).toEqual([])
    }
    // The shared default must not be handed out for mutation: a caller that
    // pushed onto it would change what an untouched install sees.
    const copy = emptyBadgeHiddenTiers()
    copy.desktop.push('workspace')
    expect(DEFAULT_BADGE_HIDDEN_TIERS.desktop).toEqual([])
  })

  it('canonicalises order and duplicates, so the stored bytes are a function of the set', () => {
    expect(
      normalizeBadgeOptionalFields(['workspace', 'profileTitle', 'workspace', 'roleAddress', 'profileTitle']),
    ).toEqual(['profileTitle', 'roleAddress', 'workspace'])
    // Two clients that hid the same fields in a different order write the same
    // string, so a PATCH is idempotent in value and not just in effect.
    expect(
      badgeHiddenTiersToWire({ mobile: ['workspace', 'roleAddress'], tablet: [], desktop: [] }),
    ).toEqual(badgeHiddenTiersToWire({ mobile: ['roleAddress', 'workspace'], tablet: [], desktop: [] }))
  })

  it('emits the wire map in tier order with every tier present', () => {
    // A missing tier is a tier whose value the server has never seen, and the
    // server's normalizer treats a missing tier as "nothing hidden on it" —
    // which would silently switch a field back on for a client that omitted it.
    const wire = badgeHiddenTiersToWire({ mobile: ['workspace'], tablet: [], desktop: [] })
    expect(Object.keys(wire)).toEqual([...VIEWPORT_TIERS])
  })

  it('costs one tier, not the whole map, when one tier is corrupt', () => {
    const tiers = normalizeBadgeHiddenTiers({
      mobile: ['workspace'],
      tablet: 'everything',
      desktop: null,
    })
    expect(tiers.mobile).toEqual(['workspace'])
    expect(tiers.tablet).toEqual([])
    expect(tiers.desktop).toEqual([])
  })

  it('reads a non-mapping as an untouched install rather than throwing', () => {
    for (const raw of [null, undefined, 'workspace', 7, ['workspace']]) {
      expect(normalizeBadgeHiddenTiers(raw)).toEqual(DEFAULT_BADGE_HIDDEN_TIERS)
    }
  })

  it('resolves per tier, so a phone can differ from a desktop', () => {
    const tiers = normalizeBadgeHiddenTiers({ mobile: ['workspace'], desktop: [] })
    expect(badgeVisibilityForTier(tiers, 'mobile').workspace).toBe(false)
    expect(badgeVisibilityForTier(tiers, 'desktop').workspace).toBe(true)
    // The floor is the same on every tier, which is the point of it being one.
    for (const tier of VIEWPORT_TIERS) {
      for (const field of BADGE_FLOOR_FIELDS) {
        expect(badgeVisibilityForTier(tiers, tier)[field]).toBe(true)
      }
    }
  })
})

describe('#1901 one notion of "hidden", not two', () => {
  it('has a single export surface for the toggleable set', () => {
    // The whole model is two lists and the derived visibility map. A second
    // vocabulary for the same preference — a separate "which rows are optional"
    // flag, or an enabled-set beside the hidden-set — would be a second source
    // of truth for one stored value, which is the #1834 shape. So the module's
    // optional-field identity is one readonly tuple, referenced by identity.
    expect(BADGE_OPTIONAL_FIELDS).toHaveLength(3)
    // Every id in it is a distinct string, so a `Set` over it is lossless and
    // the canonical-order filter above cannot silently drop one of its own.
    expect(new Set(BADGE_OPTIONAL_FIELDS).size).toBe(BADGE_OPTIONAL_FIELDS.length)
    expect(BADGE_FLOOR_FIELDS.every((field) => typeof field === 'string')).toBe(true)
  })
})

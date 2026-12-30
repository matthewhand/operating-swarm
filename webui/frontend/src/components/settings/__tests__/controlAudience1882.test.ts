/**
 * #1882's per-control audience layer — the acceptance, and its teeth.
 *
 * What this file is for
 * ---------------------
 * `docs/project/settings-audience-inventory.md` §5 states the residual: the
 * inventory classifies sections and preference keys, and cannot express a control
 * whose audience differs from its section's. It names the proof — `agent_dropdowns`
 * is `{model, cli, remote, blueprint}` per agent and the four do not share an
 * audience — and the fix: split the field.
 *
 * `controlAudience1882.ts` is that split. These tests are what stop it decaying back
 * into decoration, and each one is written against a specific way that happens:
 *
 * - **the table drifting from `AGENT_DROPDOWN_FIELDS`** — the field list is a tuple
 *   in another file and the audience record is typed over it, so this asserts the
 *   coverage from the runtime side anyway, since `tsc` is not a test;
 * - **the bucket silently becoming three** — #1882's explicit warning, enforced on
 *   the values themselves rather than on the union type, which a cast could widen;
 * - **an unclassified control defaulting to `every-user`** — the one direction that
 *   files somebody else's setting as their own;
 * - **the filter becoming a permission** — the ticket forbids describing this as
 *   access control, so operator-mode and deep-link behaviour are asserted, not
 *   assumed.
 */

import { describe, expect, it } from 'vitest'

import {
  AGENT_DROPDOWN_FIELDS,
  type AgentDropdownField,
} from '../../../lib/agentSettings'
import {
  SETTINGS_CONTROL_AUDIENCE,
  settingControlAudience,
  settingControlOfferedInSurface,
  settingsControlsForSurface,
} from '../controlAudience1882'

const EVERY_USER_FIELDS = ['model', 'blueprint', 'effort'] as const
const OPERATOR_FIELDS = ['cli', 'remote', 'api'] as const

describe('#1882 §3.1 — the four sub-keys that disagree', () => {
  it('files model and blueprint every-user, which is the ticket naming them', () => {
    expect(settingControlAudience('definition', 'model')).toBe('every-user')
    expect(settingControlAudience('definition', 'blueprint')).toBe('every-user')
  })

  it('files cli and remote operator, because they are seat wiring', () => {
    expect(settingControlAudience('definition', 'cli')).toBe('operator')
    expect(settingControlAudience('definition', 'remote')).toBe('operator')
  })

  it('would have dropped the person’s own default model if the field stayed whole', () => {
    // The regression §3.1 warns about, stated as the behaviour it prevents: with
    // `agent_dropdowns` filed operator as one key, `simple` hid `model` along with
    // the wiring. These two assertions are the difference the split buys.
    expect(settingControlOfferedInSurface('definition', 'model', 'simple')).toBe(true)
    expect(settingControlOfferedInSurface('definition', 'cli', 'simple')).toBe(false)
  })
})

describe('the table cannot drift from the field list', () => {
  it('classifies every field AGENT_DROPDOWN_FIELDS declares', () => {
    // The record is typed over the tuple, so a new field is a `tsc` error — but
    // `tsc` is not a test and does not run in every gate. This asserts the same
    // fact at runtime, from the tuple, so a gate that only runs vitest still sees it.
    for (const field of AGENT_DROPDOWN_FIELDS) {
      expect(SETTINGS_CONTROL_AUDIENCE[field], `${field} has no declared audience`).toBeDefined()
    }
  })

  it('declares no audience for a field that does not exist', () => {
    // The other direction: a stale key here would file a control that was removed,
    // and `settingControlAudience` would answer for it forever.
    const declared = new Set(Object.keys(SETTINGS_CONTROL_AUDIENCE))
    for (const key of declared) {
      expect(AGENT_DROPDOWN_FIELDS as readonly string[]).toContain(key)
    }
  })

  it('splits the six fields across both buckets', () => {
    // If every field landed in one bucket the split would be theatre. The
    // inventory's own claim is that this field disagrees with itself.
    const audiences = new Set(AGENT_DROPDOWN_FIELDS.map((f) => SETTINGS_CONTROL_AUDIENCE[f]))
    expect(audiences).toEqual(new Set(['every-user', 'operator']))
  })
})

describe('#1882 forbids a third bucket', () => {
  it('uses only the two buckets, on every row', () => {
    for (const [field, audience] of Object.entries(SETTINGS_CONTROL_AUDIENCE)) {
      expect(['every-user', 'operator'], `${field} is ${audience}`).toContain(audience)
    }
  })

  it('never files a field as basic/advanced/expert, the split the ticket calls out', () => {
    const forbidden = ['basic', 'advanced', 'expert', 'admin', 'power']
    for (const [field, audience] of Object.entries(SETTINGS_CONTROL_AUDIENCE)) {
      expect(forbidden, `${field} was filed as ${audience}`).not.toContain(audience)
    }
  })
})

describe('an unclassified control fails to the conservative side', () => {
  it('resolves an unknown control to operator, never every-user', () => {
    // The one direction that must never be wrong: defaulting a stranger's control
    // to `every-user` files a box-wide setting as somebody's own preference and
    // offers it in a simple surface. Operator keeps it out until someone says.
    expect(settingControlAudience('definition', 'no_such_control')).toBe('operator')
    expect(settingControlAudience('some-other-section', 'also_unknown')).toBe('operator')
  })

  it('does not offer an unknown control in a simple surface', () => {
    expect(settingControlOfferedInSurface('definition', 'no_such_control', 'simple')).toBe(false)
  })

  it('does not treat an empty control id as every-user', () => {
    expect(settingControlAudience('definition', '')).toBe('operator')
  })
})

describe('this is a view filter, not a permission', () => {
  it('offers every control in operator mode, whatever its audience', () => {
    for (const field of AGENT_DROPDOWN_FIELDS) {
      expect(settingControlOfferedInSurface('definition', field, 'operator')).toBe(true)
    }
  })

  it('keeps operator-mode the unfiltered list rather than an overlay', () => {
    // `navGroupsForSurface` makes the same promise at section level; if operator
    // mode were "simple plus hidden rows restored", a misclassification would be
    // invisible from the operator side, which is where you would look for it.
    const simple = settingsControlsForSurface('definition', 'simple')
    const operator = settingsControlsForSurface('definition', 'operator')
    expect(operator).toHaveLength(AGENT_DROPDOWN_FIELDS.length)
    expect(simple.length).toBeLessThan(operator.length)
    expect(simple.every((id) => operator.includes(id))).toBe(true)
  })

  it('exports no permission-shaped accessor at all', async () => {
    // #1882: this "must never be described as permissions". The cheapest way to
    // keep that true is for the module to expose no predicate that could be
    // mistaken for one, so the export list is asserted rather than the prose: if
    // someone adds `canUseSettingControl` or `isAllowedToSet`, this fails and
    // forces the question instead of shipping the claim.
    //
    // The list grew by four when `general` was split per control, and growing it
    // is the guard working rather than the guard being inconvenient:
    //
    //   - `GENERAL_CONTROL_GROUPS` / `GENERAL_CONTROL_AUDIENCE` — the second
    //     classified pane's rows, plus the tuple they are typed over so a new
    //     group with no audience is a `tsc` error.
    //   - `settingControlGroupRendered` — the pane-facing predicate. Asked "does
    //     this `<section>` mount", never "may this be used"; a deep link to
    //     `general` in simple mode still opens the pane.
    //   - `settingsControlGroups` — which groups a section declares, so a test can
    //     assert the table's rows all have a consumer.
    //
    // The list grew again when `rail` was split (§3.1.3), by four:
    //
    //   - `RAIL_CONTROL_GROUPS` / `RAIL_CONTROL_AUDIENCE` — the third classified
    //     pane. `rail` is filed every-user and carried the same operator demo
    //     control `general` files operator, so the error ran the other way: an
    //     operator control was being offered to the audience the simple surface
    //     exists for. It reuses `general`'s verdict for `showcase` rather than
    //     re-deciding it, which is the whole point of a shared table.
    //   - `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` — the section ids that declare
    //     rows, derived from the record rather than hand-listed, so the Python
    //     document guard can iterate sections instead of hard-coding the first one.
    //
    // It **shrank** by two in **A-132**: `CLI_AGENTS_CONTROL_GROUPS` /
    // `CLI_AGENTS_CONTROL_AUDIENCE` are gone, because the one group they declared —
    // `hop-context` — moved into `RAIL_CONTROL_AUDIENCE`. A correct row for a control
    // no simple surface could reach was decoration with a table in front of it, so the
    // table left with the control. An empty `CLI_AGENTS_CONTROL_AUDIENCE` would have
    // kept the pane in `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` and in §3.1.5's guard,
    // asserting a split that no longer exists.
    //
    // What was deliberately NOT added is any way to ask whether a control may be
    // *used*. The two predicates are both about offering, and both answer `true` for
    // everything in operator mode, which is why neither can grow into a permission by
    // accident.
    const module = await import('../controlAudience1882')
    const exported = Object.keys(module).sort()
    expect(exported).toEqual([
      // Closed world, listed rather than derived: a new export has to be added here
      // on purpose. That is the point — the previous four-name list went red the moment
      // a second pane's table landed, which is the assertion doing its job, and the fix
      // is to extend the list, not to loosen it. So this list is also what turns a
      // moved control group into a deleted table rather than a silent leftover.
      'BLUEPRINT_CONTROL_AUDIENCE',
      'BLUEPRINT_CONTROL_GROUPS',
      'GENERAL_CONTROL_AUDIENCE',
      'GENERAL_CONTROL_GROUPS',
      'RAIL_CONTROL_AUDIENCE',
      'RAIL_CONTROL_GROUPS',
      'SETTINGS_CONTROL_AUDIENCE',
      'SETTINGS_SECTIONS_WITH_CONTROL_ROWS',
      'settingControlAudience',
      'settingControlGroupRendered',
      'settingControlOfferedInSurface',
      'settingsControlGroups',
      'settingsControlsForSurface',
    ])
    const permissionShaped = /^(can|isAllowed|may|hasPermission|authorize)/i
    for (const name of exported) {
      expect(permissionShaped.test(name), `${name} reads like an access check`).toBe(false)
    }
  })
})

describe('the surface filter is order-stable and lossless in operator mode', () => {
  it('keeps declaration order in both surfaces', () => {
    const order = AGENT_DROPDOWN_FIELDS as readonly string[]
    for (const surface of ['simple', 'operator'] as const) {
      const offered = settingsControlsForSurface('definition', surface)
      const positions = offered.map((id) => order.indexOf(id))
      expect(positions).toEqual([...positions].sort((a, b) => a - b))
    }
  })

  it('offers exactly the every-user fields in simple mode', () => {
    expect(settingsControlsForSurface('definition', 'simple')).toEqual(EVERY_USER_FIELDS as readonly AgentDropdownField[])
  })

  it('agrees with the per-control predicate row for row', () => {
    // Two functions answering the same question is the shape that drifts. If
    // `settingsControlsForSurface` gained its own filter, this is what catches it.
    const fromPredicate = AGENT_DROPDOWN_FIELDS.filter((f) =>
      settingControlOfferedInSurface('definition', f, 'simple'),
    )
    expect(settingsControlsForSurface('definition', 'simple')).toEqual(fromPredicate)
  })

  it('keeps every operator-scoped control out of simple mode', () => {
    for (const field of OPERATOR_FIELDS) {
      expect(settingsControlsForSurface('definition', 'simple')).not.toContain(field)
    }
  })
})

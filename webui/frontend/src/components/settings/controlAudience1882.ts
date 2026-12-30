/**
 * #1882's per-control audience layer, starting with the one field that proved a
 * section-level table is not the whole answer.
 *
 * The problem this solves, in the ticket's own terms
 * ---------------------------------------------------
 * `docs/project/settings-audience-inventory.md` classifies every settings SECTION
 * (`audience` on `SETTINGS_NAV_SPEC`, required, so an unclassified section is a
 * `tsc` error) and every persisted PREFERENCE KEY. Its §5 residual says plainly
 * that it does **not** put a marker on each individual control, and names the
 * proof that this is a real gap rather than bookkeeping:
 *
 * > `AgentDropdowns` is `{ model, cli, remote, blueprint }` per agent — one field,
 * > four choices, and they do not share an audience.
 *
 * `model` and `blueprint` are a person's own default for their own chats (the
 * ticket's Q3, every-user). `cli` and `remote` are seat wiring — which external
 * harness and which remote instance a seat is bound to (Q1, operator). Filed as
 * one key, the classification has to be the *widest* consequence inside it, so it
 * is `operator`, and the cost is that a simple surface drops the person's own
 * default-model choice along with the wiring. §3.1 states that cost rather than
 * hiding it, and §5 names the fix: **splitting the field.**
 *
 * What ships here is that split, at the granularity the data already has.
 *
 * Why this is a declaration and not a schema change
 * -------------------------------------------------
 * The previous sitting recorded, correctly, that the fix "is a schema change" and
 * stopped there. But it is not a *storage* schema change, and treating it as one
 * was the reason it never landed: nothing in `UserPrefs`, in the wire format, or
 * in `saveUserPrefs` has to move. `agent_dropdowns` is already
 * `Record<agentId, Partial<Record<field, string>>>` — the per-field granularity is
 * in the data. What was missing is the *classification* at that granularity, and a
 * classification is a table.
 *
 * So this file is the table, typed against `AgentDropdownField` rather than
 * against a hand list of field names. That is the part that makes it a contract:
 * `AGENT_DROPDOWN_FIELDS` gains a field and this record stops compiling, because a
 * new dropdown with no declared audience is exactly the defect §5 describes. A
 * hand-written `Record<string, SettingAudience>` would have accepted the new field
 * silently and re-opened the gap this exists to close.
 *
 * What crosses into `lib/agentSettings.ts`
 * -----------------------------------------
 * Two things: the `AgentDropdownField` type and the `AGENT_DROPDOWN_FIELDS` tuple,
 * both read, neither redefined here. That file is being edited by another open lane
 * (#2203, `fix/1742-suggestions-count-setting`, which adds `suggestions_count` to
 * `AgentSettings`), so this module does not touch it — it *reads* it, which cannot
 * conflict, and re-declaring the six field names as strings would have been a second
 * source of truth free to drift the moment a field is added. That is exactly the
 * failure `AGENT_DROPDOWN_FIELDS` being one `as const` tuple exists to prevent, and
 * it is the reason the audience record is keyed on the tuple rather than on a
 * hand-written list.
 *
 * The tuple is also what fixes the ORDER these controls are offered in. It is the
 * declaration order the header has always used, and `Object.keys()` on the audience
 * record is not — that is the audience grouping (every-user first, then operator),
 * which is the order a reviewer wants to read and the wrong order to render. The
 * first draft of `settingsControlsForSurface` returned the record's own key order
 * and the ordering assertion caught it immediately; the function now filters the
 * tuple, and the order question is settled by the source of truth rather than by
 * whoever wrote the object literal last.
 *
 * This is a view filter, not a permission
 * ---------------------------------------
 * #1882 forbids describing the audience split as access control, and the type
 * says `SettingAudience` rather than `SettingPermission` for the same reason. A
 * control in the operator bucket is not locked: it stays reachable, deep-linkable,
 * and stored. Nothing here hides a value from anyone, and the predicates below
 * only ever answer "would a simple-mode surface OFFER this", never "may this be
 * read".
 */

import { AGENT_DROPDOWN_FIELDS, type AgentDropdownField } from '../../lib/agentSettings'
import type { SettingAudience } from './kernel'

/**
 * #1882 `USPR-02`'s second classified pane: `general`.
 *
 * `general`'s section row in `kernel.ts` is `operator`, and its deciding question
 * names only the Context knobs — `autoCompressPct`, the cull trigger and the cull
 * fraction, which really do change what the backend sends for everyone. That is
 * true, and it is also incomplete, because `GeneralPane.tsx` renders five more
 * control groups in the same pane that answer a different question:
 *
 * | group | audience | question |
 * | --- | --- | --- |
 * | `visuals` | every-user | Q3 — theme, the navbar toggle's visibility, streaming. This person's own screen. |
 * | `notifications` | every-user | Q3 — whether transient popups dismiss themselves, for this person only. |
 * | `composer` | every-user | Q3 — AI prompt-rewrite opt-in and Emacs line motions. How this person drives their own composer. |
 * | `about-me` | every-user | Q3 — a note this person's own agents read. Their own words about themselves. |
 * | `context` | **operator** | Q2 — the compression strategy and its three percentages. This is the row the section was classified on. |
 * | `showcase` | **operator** | Q1 — the demo section profile rewrites the rail layout and backs it up. It is box presentation, not a preference. |
 *
 * So `general` is the second place the granularity demonstrably had to be finer,
 * and — unlike the other 22 unsplit panes — it has a live consumer: the pane itself,
 * which renders one `<section>` per group and can drop the two operator groups the
 * same way the nav drops a row. That is what makes these rows more than the
 * unreviewed decoration `docs/project/settings-audience-inventory.md` §5 declined to
 * write, and it is why `general` and not some other pane is the one done here.
 *
 * `showcase` is the row most worth arguing with. It is a layout preference in the
 * sense that it moves buttons on one person's screen, and the honest counter is that
 * it is for producing screenshots and demos of the box. It is filed `operator`
 * because Q1 asks whether it can break the product for someone else, and a demo
 * profile that restructures the rail does change what a colleague looking at the same
 * deployment sees — and because it is the control the ticket's "would my wife use
 * this" test should not be asked to make sense of.
 */
export const GENERAL_CONTROL_GROUPS = [
  'about-me',
  'visuals',
  'notifications',
  'composer',
  'showcase',
  'context',
] as const

export type GeneralControlGroup = (typeof GENERAL_CONTROL_GROUPS)[number]

/**
 * Typed over {@link GENERAL_CONTROL_GROUPS}, for the same reason the dropdown
 * record is typed over `AGENT_DROPDOWN_FIELDS`: a new group added to the pane's
 * declared order without a declared audience is then a `tsc` error, which is the
 * property that stops this layer decaying back into an unmaintained table.
 */
export const GENERAL_CONTROL_AUDIENCE: Readonly<Record<GeneralControlGroup, SettingAudience>> = {
  'about-me': 'every-user',
  visuals: 'every-user',
  notifications: 'every-user',
  composer: 'every-user',
  showcase: 'operator',
  context: 'operator',
}

/**
 * Per-section control audience rows, keyed by section id.
 *
 * `definition` is deliberately absent: its rows live in
 * {@link SETTINGS_CONTROL_AUDIENCE}, which is keyed by `AgentDropdownField` rather
 * than by section, because that tuple is the field's own source of truth and
 * re-listing the six names here would create a second one free to drift.
 * {@link settingControlAudience} checks this record first and falls back to it, so
 * a control id may mean different things in two sections without one silently
 * winning.
 */
/**
 * #1882 — the third classified pane: `rail`, where the disagreement runs the
 * OTHER way, and is the more dangerous of the two.
 *
 * `general` (§ above) is an operator section that hid every-user controls, so the
 * cost of getting it wrong was a missing preference. `rail` is filed **every-user**
 * — correctly, for three of its four groups — and it carries the same demo section
 * profile that §`general` files `operator`. So the direction of the error is
 * inverted: instead of a person's own control being hidden, **an operator control
 * is offered to exactly the audience the simple surface is for.**
 *
 * `rail` is one of the four rows in the simple rail. Measured on this head by
 * `measure:settings-navigation` S1, the simple rail is
 * `["Aesthetics", "About me", "Rail", "Blueprints"]` — so a non-technical user
 * inspecting the simple surface lands on the Rail pane and is offered a toggle that
 * rewrites the rail into CLI / API / Remote / Fancy sections for screenshots. That
 * is the "would my wife actually use this" test failing on the one control in the
 * product that exists to make screenshots.
 *
 * The classification is not re-decided here. `showcase` gets the same
 * `operator` verdict `general`'s identical control already carries, which is the
 * point of a table rather than a comment in each pane: one row, two consumers, and
 * no second opinion to drift.
 */
export const RAIL_CONTROL_GROUPS = [
  'layout',
  'showcase',
  'ordering',
  'avatars',
  'hop-context',
] as const

export type RailControlGroup = (typeof RAIL_CONTROL_GROUPS)[number]

export const RAIL_CONTROL_AUDIENCE: Readonly<Record<RailControlGroup, SettingAudience>> = {
  // Q3 — which edge this person's own rail is docked to.
  layout: 'every-user',
  // Q1 — the demo section profile. Same control as `general`'s `showcase`, same
  // verdict, and the reason it is operator is the reason it is there at all: it
  // restructures the shared rail and is for producing material about the box.
  showcase: 'operator',
  // Q3 — whether a finished agent jumps to the top of this person's own list, and
  // over what scope. Their rail, their order.
  ordering: 'every-user',
  // Q3 — what their avatars look like.
  avatars: 'every-user',
  // Q3 — **A-132, and the reason this row is here at all rather than in `rail`'s
  // sibling `cli-agents`.** How much of the previous session this person wants
  // carried across a quota hop, and the token budget they will spend on it. It
  // renders in `RailPane.tsx` beside this person's other reading preferences
  // because it *is* one: the pane's own prose says a hop "starts a **new** session
  // on the target CLI and seeds it with prior swarm context", which is a statement
  // about the reader, not about the box.
  //
  // **Why the move and not the marker.** The row used to be declared in
  // `CLI_AGENTS_CONTROL_AUDIENCE` as `every-user` — a *correct* classification of a
  // control nothing could reach, because what a simple surface filters is the
  // **section**, and `cli-agents` is filed `operator`. "Reachable but not simple"
  // would need the third bucket `#1882` forbids. `rail` is filed `every-user` and is
  // one of the four rows the simple surface offers, so a per-person reading
  // preference that is filed here is *offered*, which is the whole point of the
  // taxonomy's second bucket.
  'hop-context': 'every-user',
}

/**
 * #1882 — the fourth classified pane: `blueprint`, and the one place the section
 * row is right about what the pane *is* and wrong about everything mounted inside it.
 *
 * §2 of `docs/project/settings-audience-inventory.md` classifies `blueprint`
 * **every-user**, and the reasoning is sound and worth keeping: "Blueprints is a
 * catalog of recipes to choose from — a preference-shaped act — while `definition`
 * is the wiring itself". `BlueprintsListPane` really is a catalog. It is one of the
 * four rows the simple surface offers, and a non-technical user picking which recipe
 * they want is exactly the person the ticket's simple mode is for.
 *
 * But the pane mounts `BlueprintEditorPane` under that catalog, and that editor is
 * not a catalog. When `/v1/blueprints/<id>/source` reports `editable`, it renders a
 * `Textarea` and a **Save** button wired to `updateBlueprintSource` — a `PUT` that
 * persists the agent's Python/API recipe (its tools, prompts and code) to the box,
 * through `save_blueprint_source` on disk. The pane's own subtitle says so: *"This
 * editor updates the Python/API recipe (tools, prompts, code)"*.
 *
 * So the section row is right about the list and wrong about the editor, and the
 * error runs the `rail` direction: **an operator control offered to exactly the
 * audience the simple surface exists for.** Nobody has to be tricked into it — it is
 * the same pane, one click below the catalog row.
 *
 * Why the fix withholds the write and keeps the read
 * --------------------------------------------------
 * Unmounting the whole editor would be the cheap version and it would leave a hole:
 * the pane's own instruction is "Select one to inspect its Python", so dropping the
 * editor drops the thing the pane is for. The pane already has the read-only branch
 * — the `<pre>` it renders for a blueprint that is *not* editable, for bundled and
 * marketplace recipes — so the split needs no new UI at all: a simple surface gets
 * the catalog and the read-only source, an operator surface gets the editor and the
 * Save button, and the description follows the gate so it never calls a read-only
 * view an editor.
 *
 * §2 pre-committed to exactly this review — *"If the Blueprints pane later gains an
 * install/route control, this row moves to operator and the test says so."* The
 * editor is not an install or a route, so §2's own reasoning about the catalog still
 * holds and the section row does not move; but the pane had gained a **write** for
 * what a seat executes, and nothing in the document mentioned it. Recorded as
 * **A-131**, with the falsifier being §2's own criterion: an install/route control
 * would make this pane deployment rather than a catalog, and this row then moves
 * whole and the section leaves the simple rail.
 *
 * Note the difference from `general` and `rail`: `DefinitionPane.tsx` calls the same
 * `updateBlueprintSource`, and that pane needs no row — it is filed `operator`
 * throughout, so its editor agrees with its section. A row is owed where a unit
 * disagrees with its section, not where a control is a write.
 */
export const BLUEPRINT_CONTROL_GROUPS = ['authoring'] as const

export type BlueprintControlGroup = (typeof BLUEPRINT_CONTROL_GROUPS)[number]

export const BLUEPRINT_CONTROL_AUDIENCE: Readonly<Record<BlueprintControlGroup, SettingAudience>> = {
  // Q1 — the recipe a seat executes. `PUT /v1/blueprints/<id>/source` persists the
  // Python/API source (tools, prompts, code) to the box, so it changes what this
  // deployment can do for everyone on it. Q2 is the same conclusion by a different
  // route: it changes what the product does, not how this person likes their
  // screen. Either way it is not Q3, and the catalog above it is.
  authoring: 'operator',
}

/**
 * #1882 — `cli-agents` used to be the fifth classified pane, and **no longer is.**
 *
 * It was here for exactly one group. `cli-agents` is filed `operator` on the strength
 * of the thing it is named for — seat wiring for external harnesses — and that verdict
 * is right for the add/attach/remove of CLI entries and the provider rate limits beside
 * them. But the pane also rendered a collapsed `<details class="os-cli-hop-prefs">`
 * disclosure, "When switching CLI", holding a `Hop context mode` radio group and a
 * `Token budget for injected context` number input, both written through
 * `saveHopPrefs`. Those answer Q3 and nothing else: how much of the previous session a
 * person wants carried across a hop, and how much they are willing to pay for it.
 *
 * That was recorded here as `CLI_AGENTS_CONTROL_AUDIENCE['hop-context'] = 'every-user'`,
 * which is where the layer's limit showed: a per-control marker says what a control
 * **is**; it cannot make the control **reachable**, because what a simple surface
 * filters is the **section**. A correct row for a control nothing could reach is
 * decoration with a table in front of it.
 *
 * **So the group moved rather than being re-marked, and this table is gone with it.**
 * `hop-context` is declared in `RAIL_CONTROL_AUDIENCE` and rendered in `RailPane.tsx`
 * — `rail` is filed `every-user` and is one of the four rows the simple surface
 * offers, so the preference is now actually offered rather than correctly labelled.
 * **A-132.**
 *
 * The absence is deliberate rather than an omission, and it is the shape the rest of
 * this layer takes: a section with no per-control rows is one whose controls all answer
 * its section's question, which is what `cli-agents` is now. Leaving an empty
 * `CLI_AGENTS_CONTROL_AUDIENCE` behind would keep the pane in
 * `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` and in §3.1.5's guard, asserting a split that
 * no longer exists. A row that was moved is not a row that is still owed.
 */

const settingSectionControlAudience: Partial<
  Record<string, Readonly<Record<string, SettingAudience>>>
> = {
  general: GENERAL_CONTROL_AUDIENCE,
  rail: RAIL_CONTROL_AUDIENCE,
  blueprint: BLUEPRINT_CONTROL_AUDIENCE,
}

/**
 * Each scoped section's declared group order, keyed the same way as
 * {@link settingSectionControlAudience}.
 *
 * This is a second literal naming the same section ids as the audience record above,
 * and it is worth being explicit about why it is not a drift risk: it is typed
 * {@link Record<SectionIds, …>} over `keyof typeof settingSectionControlAudience`, so
 * a section in one and not the other is a **type error**. The previous shape was a
 * two-case ternary — `section === 'rail' ? RAIL_CONTROL_GROUPS : GENERAL_CONTROL_GROUPS`
 * — which answered a third section's question with `general`'s list. That was a wrong
 * answer rather than a wrong order, it was invisible for exactly as long as there were
 * two sections, and a third pane is what makes it reachable.
 */
type SectionIds = keyof typeof settingSectionControlAudience

const sectionControlGroups: Readonly<Record<SectionIds, readonly string[]>> = {
  general: GENERAL_CONTROL_GROUPS,
  rail: RAIL_CONTROL_GROUPS,
  blueprint: BLUEPRINT_CONTROL_GROUPS,
}

/**
 * The section ids that declare per-control rows, in declaration order.
 *
 * Exported so the document guard can iterate sections rather than hard-code one,
 * and so a section added to the table without a pane consumer is visible from a
 * single list rather than from a diff.
 */
export const SETTINGS_SECTIONS_WITH_CONTROL_ROWS: readonly string[] = Object.keys(
  settingSectionControlAudience,
)

/**
 * #1882 §3.1, one row per dropdown field, with the deciding question attached.
 *
 * `api` and `effort` are classified here too even though §3.1's table names only
 * the four that disagree. That is not padding: they are in
 * `AGENT_DROPDOWN_FIELDS`, and a record typed over that tuple cannot be
 * incomplete — so leaving them out would not compile. Their audiences are stated
 * rather than defaulted precisely so that a reader can disagree with a row instead
 * of guessing at one.
 */
export const SETTINGS_CONTROL_AUDIENCE: Readonly<Record<AgentDropdownField, SettingAudience>> = {
  // Q3 — which configured model THIS person's chats default to. Named in the
  // ticket as every-user, and it is host state in neither direction: the operator
  // configures the providers, the person picks from what exists.
  model: 'every-user',
  // Q3 — which recipe to start from. A catalog this person picks out of; nothing
  // in it is host state.
  blueprint: 'every-user',
  // Q3 — how hard this seat thinks. It changes what this person's own chats cost
  // and how long they take, not what the product does for anyone else. Recorded
  // as every-user rather than operator on that basis, and it is the row most
  // worth reopening: a seat shared between people would make it Q1.
  effort: 'every-user',
  // Q1 — which external harness a seat is wired to. Seat wiring by another name,
  // and it can break the product for whoever else uses that seat.
  cli: 'operator',
  // Q1 — which remote instance a seat is wired to, and therefore which credentials
  // and SSH options are in play.
  remote: 'operator',
  // Q1 — which configured endpoint this seat's requests go to. Provider
  // credentials live behind it, which is the question in its plainest form.
  api: 'operator',
}

/**
 * The audience of one control inside a settings section.
 *
 * Takes the section too, so a control id that means different things in two
 * sections stays distinguishable. `general`, `rail` and `blueprint` each have their
 * own rows and the parameter is what keeps them apart from `definition`'s
 * dropdown-field rows; without it the alternative — a bare
 * `Record<controlId, SettingAudience>` — is the shape that quietly grows a second
 * meaning per key, and the first collision would be unresolvable.
 *
 * Unknown ids resolve to `'operator'` rather than throwing or defaulting to
 * `every-user`. Both of those are worse: a throw would make an unclassified
 * control a crash in a nav render, and `every-user` would file it as a person's own
 * preference by default, which is the one direction this table must never be wrong
 * in. Operator is the conservative side — a control nobody classified is treated as
 * something that may affect the box, so it survives a simple surface until someone
 * says otherwise.
 */
export function settingControlAudience(section: string, controlId: string): SettingAudience {
  const scoped = settingSectionControlAudience[section]
  if (scoped) {
    const declared = (scoped as Readonly<Record<string, SettingAudience>>)[controlId]
    if (declared) return declared
  }
  const declared = (SETTINGS_CONTROL_AUDIENCE as Readonly<Record<string, SettingAudience>>)[controlId]
  return declared ?? 'operator'
}

/**
 * The control groups one section declares, in declaration order.
 *
 * Empty for a section with no per-control rows, which is the honest answer for the
 * panes that have not been classified yet rather than a fallback that pretends they
 * are all offered: a pane calls this to decide what to filter, and a section with
 * nothing declared must not lose controls to a filter that has no opinion about them.
 */
export function settingsControlGroups(section: string): readonly string[] {
  const scoped = settingSectionControlAudience[section]
  if (!scoped) return []
  // The section's own tuple, looked up per section. Reading `general`'s groups while
  // asking about `rail` — or `blueprint`'s — would be a wrong answer, not a wrong
  // order, which is why this is a keyed record rather than a branch on two cases.
  return (sectionControlGroups as Readonly<Record<string, readonly string[]>>)[section] ?? []
}

/**
 * Would a simple-mode surface OFFER this control? In operator mode, always.
 *
 * The mirror of `settingsSectionOfferedInSurface` at control granularity, and the
 * reason this table is not decoration: this is the predicate a pane calls to decide
 * whether to render a row at all. It answers "is this offered", never "may this be
 * used" — a deep link to an operator-only control in simple mode still resolves,
 * which is what keeps the whole layer a filter rather than a permission.
 */
export function settingControlOfferedInSurface(
  section: string,
  controlId: string,
  surface: 'simple' | 'operator',
): boolean {
  if (surface === 'operator') return true
  return settingControlAudience(section, controlId) === 'every-user'
}

/**
 * The controls of one section, in declaration order, offered by this surface.
 *
 * Present so a pane does not have to re-derive the order or re-implement the
 * filter, and so "which of these rows does simple mode actually show" has one
 * answer. Returns every field for a section with no per-control rows, because a
 * section that has not been split yet must not lose its controls in a simple
 * surface — that would be a behavioural regression introduced by adding metadata.
 */
export function settingsControlsForSurface(
  section: string,
  surface: 'simple' | 'operator',
): readonly AgentDropdownField[] {
  return surface === 'operator'
    ? [...AGENT_DROPDOWN_FIELDS]
    : AGENT_DROPDOWN_FIELDS.filter((id) => settingControlOfferedInSurface(section, id, surface))
}

/**
 * Would a pane in `section` RENDER this control group at all in this surface?
 *
 * The consumer this module needed and did not have until `general` was split. The
 * distinction from {@link settingControlOfferedInSurface} is what makes it usable
 * by a pane rather than only by a test: `GeneralPane` renders one `<section>` per
 * group, so it asks this once per group and unmounts the two operator ones in a
 * simple surface. Everything else stays mounted and reachable, which is the
 * difference between a filter and a fork.
 *
 * A group with no declared audience is offered — `true` — because a pane with an
 * unclassified group must not lose it to the act of adding this metadata. That is
 * deliberately the *opposite* direction from
 * {@link settingControlOfferedInSurface}'s unknown-control rule, and the asymmetry
 * is the point: an unclassified *control id* is asked "is this safe to show to a
 * non-technical user" (no), while an unclassified *group* is asked "does this pane
 * still render it" (yes). Getting either backwards either hides a setting the
 * product ships today or strands a pane with a hole in it.
 */
export function settingControlGroupRendered(
  section: string,
  group: string,
  surface: 'simple' | 'operator',
): boolean {
  if (surface === 'operator') return true
  const scoped = settingSectionControlAudience[section]
  if (!scoped) return true
  const declared = (scoped as Readonly<Record<string, SettingAudience>>)[group]
  if (!declared) return true
  return declared === 'every-user'
}

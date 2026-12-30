# 020 — Open WebUI IA reference: what to steal, what to skip, and what has since been built

**Status:** accepted, read-only reference. Nothing in this ADR is a commitment to change
the product. Its purpose is to stop the question being re-opened from scratch.

**Why this exists.** #1741 asked for a short write-up of what Operating Swarm should take
from Open WebUI's information architecture and what it should refuse. #1824 triaged it as
the one outstanding deliverable of that issue: the three leaf issues were filed (criterion 3
met) but no note existed. This is that note.

**Numbering.** The triage proposed `docs/adr/018-open-webui-ia-reference.md`. `018` is taken
by `018-decline-openmuse-agui-copilotkit.md`, and renumbering an existing ADR would break
every reference to it, so this is `020`. Recorded rather than silently changed.

**A caveat about the source.** Open WebUI's settings/automations/calendar IA was read as
described in the #1824 triage, written against `c5ade6250`, not re-browsed against a live
Open WebUI deployment for this note. Everything below about *Operating Swarm* is verified
against `976e161fc` with a `file:line`. Everything below about *Open WebUI* is second-hand.
Treat the second half as a hypothesis about a moving project, which is exactly why the
"skip" lists are longer than the "steal" lists.

---

## 1. Settings pane

### Steal

**One thing, and it is not the layout: derive the search index from the rendered pane.**

Operating Swarm's settings search already does the thing that looked like a steal. Each nav
row carries a `keywords` array of hand-curated control words — `'Bubble theme'`,
`'Action-row button labels'`, `'Display name'`, `'Timezone'`,
`'Show theme control in top bar'` (`components/settings/kernel.ts:120-150`) — and
`settingsNavMatches` (`kernel.ts:483-492`) matches label, id **or** keyword. So the
"type-to-filter over the controls *inside* each pane, not just the section names" behaviour
is present.

The residual is the *maintenance* shape, and it is the part worth stealing from a project
that indexes its own DOM. Nothing asserts that a keyword still names a control that exists.
`settingsNavRegistry1832.test.tsx:121-128` proves the keyword index is *projected from* the
registry rather than restated, and `:108-118` proves one label per section — but no test
compares a keyword against the pane's rendered controls. Rename a control and its old
keyword keeps matching nothing while the new control matches nothing, and the only symptom
is an operator typing a word they can see on screen and getting nothing.

What Open WebUI appears to do better is not curation at all: it indexes what is on the
screen. Deriving from the rendered pane removes a whole class of drift instead of
documenting it.

### Skip

- **The full-bleed modal.** Operating Swarm's settings is a right-docked overlay by design
  (`SettingsSheet.test.tsx:72` pins it as a "modal-end dialog"). A full-bleed takeover buys
  nothing an operator asked for.
- **The user/admin split.** Splitting settings by persona duplicates every section, and this
  product's audience is one operator configuring one host. The rail already carries group
  titles (`SETTINGS_NAV_CATEGORIES`, `kernel.ts:67-72` — Operator / Models & seats / Host &
  tools / Advanced) which is the same organising instinct without the second tree.
- **A second search box.** `SettingsSheet.tsx:152` deliberately shares one searchable index
  between the rail and the phone section picker, and `:437-438` records why: a section must
  not be findable in the nav and unsearchable in the index. Two boxes is how that comes back.

### Already built since the triage

The triage's concern that "group membership is hand-written JSX while ids live in
`kernel.ts`" **no longer holds**. Group membership is the `category` field on a nav row,
`SETTINGS_NAV_GROUPS` derives the rail from it, and `visibleSettingsNavGroups(query)`
(`kernel.ts:495-500`) filters through the single predicate. The same triage's
`SettingsSheet.tsx:295-303` line reference is stale; the file is
`components/SettingsSheet.tsx` and the predicate moved into `kernel.ts`. Recorded because
a stale `file:line` in a triage is how the next reader re-audits work that shipped.

---

## 2. Automations (routines)

### Steal

**Name the three parts in the UI, because the model already names them.**

The routine model already carries all three and says so in field names: `trigger`
(`lib/routines.ts:133`), `instruction` (`:125`), `agent_id` (`:121`), plus
`trigger_summary`, `trigger_kind`, `trigger_match` and `would_run_if_triggered`
(`:156-166`). The editor presents them as a form whose meaning an operator has to infer. The
"trigger → action → target" naming is a presentation change with no schema change, and it is
the one thing here that is genuinely cheaper to adopt than to re-derive.

### Skip

- **Importing a scheduler or rule engine.** `routines` is the only scheduler, and #1754's
  criterion 2 says so in the issue this batch came from.
- **A visual rule builder.** A drag-and-drop graph would be a second authoring surface
  over one JSON row, and every field it could draw is already in the dialog.
- **Open WebUI's automation templates.** They presuppose its chat-first object model.

### Already built since the triage

The triage recorded that the dialog has "only two of the three in the UI" because the target
"is a prop, `RoutineEditorDialog.tsx:119`". That is out of date. The dialog holds
`chosenSeatId` state (`:150`), computes `seatIsFallback` (`:203`) and resolves the target
through `chosenSeatId || hostSeatId || ROUTINE_FALLBACK_SEAT_ID` (`:221`) — the target is a
visible control with an explicit fallback state, and `:209-210` records that the old
fall-through chain rendered nothing and then POSTed to `api_agent`. So only the *naming* is
outstanding.

---

## 3. Calendar

### Steal

**Nothing.**

`AgentCalendarView.tsx:735-742` ships the All / History / Upcoming segmented control beside
the grid, as a `role="group"` with `aria-label="Time range"` and a
`data-testid="calendar-view-toggle"`, and `:531` records that the scope is the time range and
not a tab set. That is the whole of the idea.

### Skip

- **The calendar's own chrome.** It is designed to be the app, not a pane inside one.
- **The chat-skin integration.** Explicitly forbidden by #1741's constraints, and it is the
  single change most likely to be proposed by someone who has seen the screenshot rather
  than used the product.

### Already built

Same conclusion as the triage: #1755's four criteria are met, so there is nothing left here.
Keeping the section is deliberate — a "nothing to take" that is written down is the cheapest
way to stop the question being asked again.

---

## The one thing this note actually asks for

If you are reading this to justify pulling in Open WebUI's IA: the honest summary is that
**Operating Swarm already has two of the three ideas, and the third has nothing left to
take.** What remains is (a) deriving the settings keyword index from the rendered pane so it
cannot drift, and (b) naming trigger / action / target in the routines editor. Neither is a
clone, and neither needs Open WebUI's permission or its code.

The strongest argument against acting on this note is in it: every item in the "steal"
lists above was already independently arrived at, and the one item whose *implementation*
is borrowed rather than re-derived — keyword indexing — is the one that introduced the
drift hazard we would be trying to fix. Borrow the behaviour, re-derive the mechanism.

## Verification

Every Operating Swarm claim above cites `976e161fc` and was read from the tree:

```
components/settings/kernel.ts:67-72, 120-150, 483-492, 495-500
components/SettingsSheet.tsx:152, 160, 437-438
components/__tests__/SettingsSheet.test.tsx:72
components/__tests__/settingsNavRegistry1832.test.tsx:100-130
components/RoutineEditorDialog.tsx:150, 203, 209-210, 221
components/AgentCalendarView.tsx:531, 735-742
lib/routines.ts:121, 125, 133, 156-166
```

Docs-only change: no runtime file, no new test, no dependency, no threshold moved. Per
`AGENTS.md` §2 the existing gates are what apply; this note adds none and weakens none.

## See also

#1741, #1753, #1754, #1755, #1824, ADR-001 (settings surface), ADR-005 (kind bases).
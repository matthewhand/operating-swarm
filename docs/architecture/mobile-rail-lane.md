# Mobile rail: one scroll container, and a More disclosure for the small icons

**Lane:** `ui-mobile-rail-overflow` · **Base:** `4c5a42ed8` · **Branch:** `fix/mobile-rail-scroll-actions`

Two operator requirements, one cause. On a phone the rail's pinned grid is
in-flow chrome sitting *above* the agent list's scroll container, and the footer's
six 2rem icon rows are mounted unconditionally. Both spend the drawer's fixed
height on things that are not seats, so a rail with a dozen pins and a dozen
unpinned agents has nowhere to put the seats.

This document records the two decisions a reviewer could reasonably have made
differently, and what was measured. It is a lane document, not a contract: the
contract is still `docs/architecture/interface-parity.md` and
`docs/project/implementation-assumptions.md` once the documentation lane lands
those files.

## 1. Placement of the pinned grid, and why containment and not a cap

| tier | pinned grid lives | why |
| --- | --- | --- |
| mobile (≤ 639px) | **inside** the list's scroll container, as its first child | the drawer has no height to spare; pins and rows must move together |
| tablet / desktop | **beside** the scroller, where it has always been | the rail is 118px+ and several columns wide there; a pinned cluster that scrolled away would take away the always-visible cluster those tiers are built around |

The alternative that was rejected first was capping the pin count on mobile. It
would have fixed the arithmetic by deleting seats the operator can see on every
other tier, which is a roster change dressed as a layout fix. Auto-collapsing the
grid was rejected for the same reason from the other side: it would put pin status
behind a gesture.

The decision itself is a declared per-tier value,
`DEFAULT_RAIL_PINNED_PLACEMENT` in `src/lib/responsivePrefs.ts` — the module that
already owns this app's tiered rail preferences — rather than a width literal in a
component. `MOBILE_MAX_PX` (639) is the app's canonical mobile tier and is the same
number `@media (max-width: 639px)` uses in `index.css`.

`RailSections` mounts the grid in **exactly one** of the two positions. There is
no second copy, so there is no second `aria-label="Pinned agents"` landmark and no
pair of grids that could disagree about the pin count.

## 2. The footer disclosure, and why it is unmounted rather than hidden

The mobile footer collapses behind one always-visible **More** button: a real
`<button>` with `aria-expanded`, a written label, and the rail's own
`DisclosureChevron`. Escape closes it and returns focus to the trigger, a press
outside the footer closes it, and the two document listeners exist only while the
menu is open.

The rows are **unmounted** while it is closed, not wrapped in `hidden`. That is the
point of the whole change: a `display: none` ancestor still leaves its buttons in
the tab order in some engines and in jsdom, and a collapsed menu you can still Tab
onto is the "hidden tabbable control" the brief ruled out. The vitest suite asserts
absence with `queryByTestId(...) === null` and asserts the footer's only focusable
is the trigger; a mutation that swapped the unmount for a `hidden` wrapper turns
four of those tests red.

`aria-controls` is deliberately **absent**. The rows it reveals are a run of
siblings, not one element, and naming a container that does not exist — or, worse,
the whole footer — makes the relationship a claim rather than a fact.

The recycle bin still appears during a drag with the menu closed, because it is the
drop target the operator is holding a row over; gating it behind a disclosure would
hide the thing they are aiming at. The rows that were always mounted through a drag
(Settings, Feedback, the hostname row) still are.

## 3. A second defect this lane found and fixed: the footer had no bound

The mobile More disclosure alone was **not** enough at 150% text. Measured in
Chromium against the compiled stylesheet at 320×537, with the menu open:

- the footer's content came to **147px** while the flex row could give it **103px**
- and because the rail is a `fixed inset-y-0` drawer inside a document that does
  **not** scroll (`documentElement.scrollHeight === innerHeight`), the bottom
  **44px** of it — the hostname row and its Remote sessions trigger — painted
  *below* the viewport with no scroller anywhere to reach it

A flex item defaults to `min-height: auto`, which refuses to shrink below its
content, so the footer kept its height and simply overflowed its own box. The fix
is `min-height: 0` plus a scrollport on the footer container, scoped to the mobile
band: the drawer keeps its height and the excess scrolls inside the menu. Nothing is
hidden — the rows are one scroll away and still in the tab order.

The gate for that is `scripts/measure-mobile-rail-overflow.mjs`, which drives
the menu to the end of its own scroll before asking where the last row ended up.

## 3a. What the first change broke, and how it is fixed: the scroll subscription

Moving the pinned grid into the scroller had a side effect this document did not
originally record. `AgentSidebar`'s scroll-affordance effect observed
`navScrollRef.current.firstElementChild` — a positional read that was correct only
while the pinned grid was a **sibling above** the scroller and the agent list was
therefore always the first child. On the mobile tier's declared `scroller`
placement the first child became the pinned grid, so the subscription silently
moved onto a box that does not change when a section is collapsed.

Consequence: a section collapse — which changes `.os-agent-list`'s height while
`orderedRows.length` and `visiblePins.length`, the two dependencies that re-run
the effect, both stay put — no longer re-derives `canScroll`. The
`rail-scroll-fade` element renders on **every** tier, so a stale flag is a lit
fade over a list with nothing to scroll, or a dark one over content below the
fold. (The `#1247` up/down chevrons are gated on `isAvatarOnly`, so they are
effectively unreachable on a phone; the fade is not.)

The fix is an explicit selector — `el.querySelector('.os-agent-list')` — rather
than a position. `.os-agent-list` is the element whose own height tracks its rows
under **both** placements, so the subscription means the same thing before and
after the grid moved. It is the observer that was already there, pointed at the
right box: **no new observer, no new store, no new dependency.** Reversible by
restoring the single `firstElementChild` expression.

Regression proof: `RailMobileOverflow.test.tsx` supplies the one signal a browser
sends for this case — a `ResizeObserver` notification on the resized element,
which jsdom does not implement — collapses a real section, and asserts
`data-can-scroll` re-derives both ways. Red before the fix (3 of 30), green
after.

## 3b. The placement is a declared per-tier value, and nothing else

The common-scroller choice reads `DEFAULT_RAIL_PINNED_PLACEMENT` through
`useResponsivePref`, so "mobile scrolls pins with rows, tablet and desktop do
not" is one declared fact in `responsivePrefs.ts`. It is deliberately **not**
derived from anything else, and the tests say so for the two things it could
plausibly have been confused with:

| signal | what it is | cases |
| --- | --- | --- |
| `RailSide` (`lib/railSide.ts`: `left` \| `right`) | the rail's **dock edge** — a placement preference | both values × mobile and desktop; the placement and the More disclosure do not move |
| `visiblePins.length` | **pin visibility** | an empty pin list keeps the declared placement on both sides of the breakpoint |

There is no `top` value for the rail in this tree: `RailSide` has exactly two
allowed members, and that is what the cases enumerate, so adding one is a change
those cases will not silently pass.

## 4. What was measured, and what was not

Measured (Chromium, the app's own Vite + Tailwind + daisyUI pipeline, the real
`AgentSidebar` in the mobile drawer configuration, 320×537, 1.0× and 1.5× text,
dark and light — 4 cases):

| case | scroller height | scroll overflow | footer | More | last unpinned row |
| --- | --- | --- | --- | --- | --- |
| dark @1.0× | 341.23px | +820px | 69px | 231×44px | inside the scrollport |
| dark @1.5× | 243.81px | +1497px | 103px (+44px scrollable) | 347×66px | inside the scrollport |
| light @1.0× | 341.23px | +820px | 69px | 231×44px | inside the scrollport |
| light @1.5× | 243.81px | +1497px | 103px (+44px scrollable) | 347×66px | inside the scrollport |

`documentElement.scrollHeight` was 537px against a 537px viewport in all four
cases, so the document did not grow and the composer and header stayed inside it.

The original failure, measured by reverting the declared placement pref and
re-running the same harness:

| case | scroller height | last unpinned row |
| --- | --- | --- |
| @1.0×, grid beside the scroller | **16.00px** (was 341.23px) | top 395 / bottom 449 against a scrollport of 449.42–465.42 — entirely above it |
| @1.5×, grid beside the scroller | **24.00px** (was 243.81px) | top 345.53 / bottom 426.53 against a scrollport of 426.16–450.16 — entirely above it |

And with the footer left always-open:

| case | footer height | scroller height |
| --- | --- | --- |
| @1.0× | 217px (was 69px) | 193.23px |
| @1.5× | **325px** (was 103px) | **24.00px** — last row above the scrollport |

Both halves are load-bearing and neither alone was sufficient at 1.5×.

**Not measured.** No headless engine draws browser chrome, so the platform half of
"does this fit on a phone" — a URL bar, an OS keyboard, a real device's
`visualViewport` — is out of reach of this harness and stays a claim about the
DEVICE. The whole-tree gates (1, 2, 4 and 5 in `AGENTS.md`) were not run from this
leaf; the run log is in the lane's delivery report.

## 5. Coordination

`src/index.css` is shared with the mobile-header lane, which has its own pending
edits there. This lane's rules are additive, live in one new `@media (max-width:
639px)` block immediately after `.os-rail-footer-btn:focus-visible`, and one added
selector in the existing avatar-only label-hiding list. No existing declaration was
changed or moved, so the two patches merge without a conflict and without one lane
reading the other's selectors. The mobile header/composer corrections that lane owns
are untouched here.

The recycle bin's `--os-footer-cluster-h` reserve is **not** re-derived: the mobile
disclosure does not add a row inside the `draggingId` ternary, and the rows it moves
are exactly the ones already mounted through a drag, so the reserve's coverage is
unchanged. `tests/unit/test_rail_feedback_item_1911.py`'s positional contract
(Plugins < Groups < Feedback < Settings < hostname row, all inside the footer)
still holds — see the lane report for the check that verified it.

`AgentSidebar.tsx` is also touched by the session-picker lane (picker props beside
its own footer hunks), so the integration owner should apply this lane's footer
hunks **by intent** and keep the newer picker props; the two do not overlap in any
line.

## 6. Why nothing in this lane is named after a ticket

An earlier revision of this lane called its harness, its gate, its test file and
this document `…-2119`. That number was invented here and collides with a real
operator ticket, so a tracked path and a PR body would have carried a reference to
somebody else's issue. `AGENTS.md` §5 asks for the reason rather than a number that
will 404, and a number that 404s onto the wrong issue is worse.

The gate is registered as `mobile-rail-overflow` in `scripts/measureGates.mjs`
with harness `measure-mobile-rail-overflow.mjs`, runnable as
`npm run measure:mobile-rail-overflow`; the vitest file is
`src/components/__tests__/RailMobileOverflow.test.tsx`. Registration moved with
the rename and **no threshold, case count or assertion changed with it** — the
gate's 4 cases, its 2.75rem touch floor and its "last row inside the scrollport"
verdict are the same numbers as before. `tests/unit/test_measure_gate_registry.py`
reads the registry by importing it, so the renamed entry is checked by that guard
on the lead's whole-tree run.
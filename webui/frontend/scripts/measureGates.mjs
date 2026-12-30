// Which `measure-*.mjs` harness runs in CI, and which one is deliberately not.
//
// Why this file exists
// --------------------
// `measure-ci.mjs` holds the gate list, and for a while it held it in a way
// nothing could check. `measure-rail-search-inset-1919` was registered as a
// line inside the JSDoc block above the array — a registration that parses to
// nothing, so the harness never ran, while the pytest whose job was to prove it
// was registered went green because the *string* was in the file.
//
// Every check that could have caught it was reading text:
//
//   - the gate list is a JS array, and a line in a comment is not an element;
//   - a test that greps the runner for a harness name passes on the comment;
//   - and the gate's absence is indistinguishable from a gate that passed,
//     because nothing ever asked whether it ran.
//
// So the list lives here, in a module with no side effects, and it is read by
// IMPORTING it rather than by grepping the file that runs it. An entry inside a
// comment cannot be an element of an imported array, which is the whole point:
// the parser is Node's, not a regular expression's.
//
// `tests/unit/test_measure_gate_registry.py` imports this module through Node
// and asserts the accounting — every `measure-*.mjs` on disk is either in
// `GATES`, in `MANUAL` with a reason, or gone. That last clause is what stops
// the next harness from being written and never asked about.
//
// The two lists
// -------------
// `GATES` runs on every `npm run measure:ci`, and its redness is `main`'s
// redness. An entry here is a promise that the harness has been observed to run
// and to report a verdict: `measureGateOutcome.mjs` fails a gate closed when it
// measures nothing, so a harness that cannot say PASS or FAIL cannot be gated
// honestly at all.
//
// `MANUAL` exists and is not enforced, with a reason per entry. That is an
// honest state — better than the third option, which is a harness nobody is
// asking about — and the reason is the interesting part: it says what is
// missing (a fixture, an assertion, a reachable tier), so the entry can be
// promoted when that thing exists rather than re-derived from scratch.
import { fileURLToPath } from 'node:url'

/**
 * The CI-runnable gates, in the order they are cheapest to fail.
 *
 * - `pinned-grid` reads `src/index.css`. Needs nothing built.
 * - `agents-page-avatar-1858` reads `src/index.css`, `src/lib/avatarTheme.ts`
 *   and `src/components/AgentAvatar.tsx` — the one dot placement table and the
 *   one size-tier table — and measures that each dot's CENTRE lands where the
 *   table says. It is here because the `cx`/`cy` (centre) vs `left`/`top`
 *   (top-left corner) reconciliation is a single `translate(-50%,-50%)` on a base
 *   rule, which no DOM assertion can see and which a keyframe can silently
 *   replace.
 * - `rail-chrome`, `rail-feedback`, `rail-search-inset`, `agent-pill-glyphs`
 *   and `rail-label-lines` read the BUILT `dist/assets/*.css`, so
 *   `npm run build` must have run first. They do not build on demand: a gate
 *   that quietly builds a different bundle than the one shipped is measuring
 *   fiction. The preflight in `measure-ci.mjs` turns a missing build into that
 *   named cause instead of a `readdirSync` throw inside the first gate.
 * - `chat-chrome` and `toast-composer` build and serve their own probe page on
 *   ephemeral ports.
 * - `viewport-height` builds its own probe through the app's own Tailwind
 *   pipeline and reads the COMPILED cascade, which is the half jsdom cannot
 *   reach and a declaration cannot prove: where no viewport unit is dynamic,
 *   `vh`/`svh`/`lvh`/`dvh` are the same number, so measuring that equality in
 *   a real engine is what makes the desktop half of the mobile fix provably
 *   free.
 * - `mobile-chrome-1913` and `mobile-chrome-1917` build and serve their own
 *   probes, and between them are the gates that run every case at BOTH 1.0x and
 *   1.5x text: 1.5x is a mainstream Android accessibility setting, and a control
 *   whose floor is in `rem` with a glyph inside it is exactly the thing that gets
 *   worse there. Both sweep both themes, because a geometry claim verified on one
 *   theme is a claim about half the product.
 * - `grouping-relation-1905` builds and serves its own probe and sweeps both
 *   themes at both text scales for the same reason. It measures that the
 *   concurrent drawing of a roster contains no arrow and no run step, that the
 *   sequential drawing's drawn ranks agree with the order it reports, and that
 *   the relation caption is legible — the last of which is the whole design, since
 *   the relation is carried in words rather than in colour.
 * - `model-catalog-1819` is the same shape for the same reasons: it mounts the
 *   real `AgentModelCatalog` inside a `z-index: 999` modal, sweeps both themes at
 *   both text scales, and measures the four things jsdom structurally cannot — a
 *   `rem` floor in real pixels, contrast over the COMPILED cascade, containment in
 *   the host (which is what `placement="inline"` exists for, and what a portalled
 *   overlay at `z-index: 100` would fail), and a 24px target for the favourite.
* - `role-badge-gold-2060` mounts `RoleBadgeIcon` in its own probe and sweeps both
 *   themes at both text scales, because an icon REPLACING text has to be legible
 *   at the smallest badge the rail draws or nothing else about the change matters.
 *   It measures the star's rendered box, the clear gap between the ring's stroked
 *   inner edge and the star's nearest tip, the gold's contrast against the surface
 *   the browser composites it over, and that no ancestor of the badge carries the
 *   role colour. The two text scales are not the same measurement twice: the badge
 *   is sized in px, so what moves with the root is the badge-to-root RATIO, and
 *   without that the 1.5x cases would measure 16px four times and report PASS.
* - `badge-working-ring-2110` mounts the real `ChatHeader` three times — a working
 *   seat, an idle seat, and a third carrying the PREVIOUS ring treatment under a
 *   probe-only rule — so every pixel claim is a DIFFERENCE between two real badges
 *   in the same build, and the badge's own box-shadow and the navbar's glass cancel
 *   instead of being mistaken for ink. It reads painted pixels out of its own
 *   `node:zlib` PNG decoder rather than trusting a resolved colour, which is the
 *   only way to catch a quieter ring that has quietly stopped being visible. It
 *   reports the ring's contrast against every surface the ring crosses, the bare
 *   surface between the ring and the badge's own border, the run structure that
 *   makes a dash pattern loud and a hairline quiet, and the whole thing under
 *   `prefers-reduced-motion: reduce` — the case where the ring is the only signal,
 *   because the avatar's own pulse is `animation: none !important` there.
 * - `chrome-breakpoints` mounts the live `ChatHeader`, the live `SettingsSheet` and the live
 *   `AgentSidebar` in TWO different rail configurations, because the two tiers are not
 *   interchangeable: `useRailResize` derives `isAvatarOnly` from `!narrow`, so a phone drawer
 *   is never the avatar-only rail and the section dividers are unreachable on one. It is the
 *   only gate here that reads RENDERED PIXELS for the navbar — `page.screenshot` is handed back
 *   to the same Chromium as an `Image` and read through `getImageData`, because "message text
 *   fades into the background rather than being clipped by a hard edge" is a claim about paint,
 *   and a declaration cannot answer it. It measures the settings breakpoint as a CHANGE across
 *   the app's own tier boundary (639/640) plus the width that used to be the second scheme
 *   (767), with the same mounted sheet and nothing else changed, and it compares the popout's
 *   row height against the SAME rail's ordinary row height so "large icons" is a comparison
 *   rather than a remembered number. Three falsifiers were run against it: removing the band
 *   fade, moving the settings band back to 767, and dropping the popout target to the mini row
 *   height each turn it red.
 * - `mobile-rail-overflow` mounts the real `AgentSidebar` in the drawer
 *   configuration a phone gets, at the same 320x537 viewport and the same two text
 *   scales as `mobile-chrome-1917`, with twelve pins and eight unpinned rows — the
 *   fixture the arithmetic needs, because the defect is a pinned grid taller than the
 *   drawer. It is in the gate for the four questions jsdom cannot answer and a class
 *   name cannot settle: whether the pinned grid is inside the list's scrollport or
 *   beside it, whether the LAST unpinned row lands inside that scrollport after the
 *   scrollport is driven to its end, whether the footer's More trigger is big enough
 *   to hit while the rows it conceals are ABSENT rather than merely invisible, and
 *   whether the document grew past the viewport while the menu was open. Reverting
 *   the placement pref and re-running it collapses the scroller from 341px to 16px
 *   and leaves the last row sitting ABOVE the scrollport, which is what makes this a
 *   gate and not a report.
 * - `pinned-role-row` mounts the real `AgentSidebar` through the real
 *   Vite + Tailwind + daisyUI pipeline and measures where a pinned tile's ROLE
 *   sits relative to its name, at three viewports (a tall desktop, a SHORT desktop
 *   and a 320px phone), both themes and both text scales. The role is metadata
 *   about the seat, so it reads under the face and the name in the tile's own
 *   flow, and the cell grows to fit it — the operator approved taller cells and
 *   required the fixed-width track to stay, because `FAV_TILE_TRACK_PX` and every
 *   rail detent derive from it. So every claim here is a box relation a stylesheet
 *   cannot settle: the badge's top against the name's bottom, both boxes inside
 *   the tile's own box, the badge no wider than the tile's content box (which is
 *   what the wrap declaration is FOR), the badge computing `position: static`,
 *   hovering moving nothing, a REAL Tab press landing on the badge and painting a
 *   focus indicator, a badged tile being taller than a role-free one while keeping
 *   the same width, and — at every viewport — the document not growing past the
 *   viewport. Restoring the superseded absolute top-left corner makes four of those
 *   fail, which is what makes it a gate rather than a report. The fixture carries a
 *   short built-in role, a 26-character custom role, a role-free pin, a team pin
 *   with its `+N` remainder, an approval-wait pin driven by the app's own
 *   `swarm:agent-attention` event, an unread pin and three avatar themes, because
 *   the face is the tallest element in the tile and a taller face moves the name
 *   and the badge with it.
 * - `bubble-width` mounts the real `AgentMessageBubble` rows in a probe carrying
 *   the transcript container, and sweeps both themes at both text scales, for the
 *   same reason as the rest: a width is a computed-box claim. It finds the
 *   width-carrying element by asking the engine which descendants have a non-`none`
 *   computed `max-width`, never by matching the class that declares it, so
 *   re-inlining the old literal reads as 0.80 and fails rather than passing on a
 *   string. What it gates is the PROPERTY and not the number — a generous message
 *   row that is still anchored, and a notice row measurably narrower than the
 *   conversation — because the token exists so the next lane can retune the width
 *   without also having to find this file.
 * - `agent-identity-2096` mounts BOTH hosts of the agent form — the edit
 *   sidepane under the navbar band and the add popup under the rail — and
 *   sweeps both themes at both text scales. It is in the gate for three
 *   questions no DOM assertion answers. First, whether each popup escapes the
 *   ancestor that would trap it: the rail carries `container-type: inline-size`
 *   (implied `contain: layout`, so a containing block for fixed descendants)
 *   and the navbar band is a `backdrop-filter` stacking context (#2094), while
 *   `Modal` uses a native `<dialog>` + `showModal()`, which is the top layer.
 *   The harness reads `:modal`, the popup's centre against the VIEWPORT's
 *   centre, and `elementFromPoint` — so "no portal is needed" is a measurement
 *   rather than an assumption, and a host that stopped using `showModal()` fails
 *   instead of quietly rendering under chrome. Second, the Advanced disclosure:
 *   it is a native `<details>`, and the harness Tabs to the summary, opens it
 *   with Enter and closes it with Space, then checks every field is still on the
 *   Tab path. Third, the one-component claim — both hosts are rendered for real
 *   and their `data-agent-field` sequences are compared, so a second copy of the
 *   form that put its fields in a different order fails here.
 * - `navbar-control-cluster-2118` mounts the REAL `ChatHeader` four times over — both context pickers
 *   usable, agent only, session only, neither — and sweeps both themes at both text scales across three
 *   widths. It is in the gate for the two questions the DOM half cannot answer. First, ORDER: both pickers
 *   used to render mid-cluster, so a capability the seat lacks split the usable controls into two groups
 *   with a gap to decode. The harness reads every PAINTED control box and asserts the left group lies
 *   entirely left of the active cluster — a relation between boxes, never a pixel offset against a
 *   literal. Second, STABILITY: all four headers are in ONE page at ONE width, so "switching seats does
 *   not move the active cluster" is a difference between four real layouts rather than a memory of one. It
 *   also walks real `Tab` presses, because tab order is the engine's focus machinery and no class
 *   assertion can see it.
 * - `routines-editor-1754` mounts the REAL `AgentCalendarView` under the product's own `rail-dock-row`
 *   and `os-agent-sidebar` classes, opens the REAL routine editor through the calendar's own "New
 *   routine" entry, and sweeps a desktop and a phone, both themes, at 1.0x and 1.5x text. It is in the
 *   gate because the shipped defect was invisible to every other check: the editor was a `fixed
 *   inset-0 z-50` sibling rendered BEFORE the `fixed inset-0 z-50` overlay that owns it, so the overlay
 *   painted over it and took every pointer event while the DOM, the aria and a `getByTestId` query all
 *   still found it. The harness asks the engine instead — a 5x5 `elementFromPoint` grid per control,
 *   each control's box against the viewport and against the dialog's own panel, the editor's own rect
 *   against the viewport (a `z-index` bump satisfies the grid and nothing else; a fixed descendant
 *   resolved against `contain: layout` or a `backdrop-filter` satisfies the order and fails this), the
 *   editor's position in the overlay's subtree, real unforced clicks through Save against a disposable
 *   fixture, and the Escape order after 14 real `Tab` presses — because a dialog outside the overlay's
 *   trap stays owned by the calendar for Escape and Tab however high its z-index is.
 * - `navbar-control-cluster-2118` also sweeps the floating identity badge, on a SECOND single-header
 *   probe page per phone viewport. Four headers in one page share one set of published custom
 *   properties, so the badge cannot be measured against whichever header measured last — which is the
 *   whole question. On that page the gate asserts the published extents against the boxes they were
 *   measured from, asks the ENGINE who owns each point (a 3x3 `elementFromPoint` grid per control),
 *   and compares the band's pixels with the badge painted and unpainted PER CONTROL. The shipped
 *   requirement-4 assertion read two rects and accepted the overlap as the badge's own clamp; that
 *   acceptance is gone rather than widened.
 * - `picker-geometry-2092` mounts the REAL header for a CLI seat and for an API seat, so the two
 *   session pickers are reached through their real owners (`CliSessionSwitcher` /
 *   `ApiSessionSwitcher`) and only the TRANSPORT is a fixture. It sweeps six viewports in both
 *   schemes at both text scales, including 1024x420 — the short viewport no other gate covers, and
 *   the one the pane's `calc(var(--os-viewport-h) - 4rem)` height exists for. It is in the gate for
 *   the questions a DOM assertion cannot ask: whether the WHOLE pane is inside the viewport and
 *   centred in it in BOTH axes (a centring class is not a position), whether the list scrolls INSIDE
 *   the pane rather than wrapping into columns the frame then clips, whether opening it changes the
 *   document's own width or height, whether a real unforced click on the LAST row lands, whether
 *   focus is on the filter on open and never leaves the pane across a full Tab cycle, whether Escape
 *   returns focus to the control that opened it, and whether a session list released AFTER its host
 *   was unmounted changes nothing. That last one is the only cancellation path any of this has, and
 *   it is asked here for the same reason it was missing before: nothing took it.
 * - `remote-instance-label-1752` mounts the REAL `RemotesCatalogPane` over a two-remote payload, so
 *   two instances of one kind are rendered by the component an operator configures from and only the
 *   transport is a fixture. It sweeps 1280 and 390 in both schemes at both text scales, and twice over
 *   — once with two remotes, once with one. It is in the gate because the existing owner of this claim
 *   is a component test that reads `textContent`, and `textContent` is the same string whether a name
 *   is on screen, clipped to nothing, painted under the Remove control or scrolled out of the pane.
 *   The success criterion is "shows that suffix where the remote name is shown", so this harness reads
 *   `innerText` — the RENDERED text — and asks the engine four further questions per name: is it
 *   visible, is it inside the viewport, is it clipped by its own box, and who owns the point at its
 *   own centre. It also asserts the single-remote payload paints the kind's own label with no suffix
 *   anywhere, which is that issue's "do not break single-remote installs" constraint measured rather
 *   than inferred from a fallback expression, and it writes the dark-mode captures criterion 4 asks
 *   for from the same run that asserts what the pixels are supposed to show. It is in `MANUAL`, not
 *   `GATES`: its first run measured a real cover over the second row's name, and gating a harness whose
 *   assertions currently fail would put a red gate on `main` for everyone. The `MANUAL` entry carries
 *   the measurement and the promotion condition.
 * - `remote-rail-row-1752` mounts the REAL `AgentSidebar`, because the AGENTS rail row is the THIRD
 *   surface that paints a remote's name and it is a different expression from the other two
 *   (`seatDisplayName(remote.title, …)`, not `remoteOptionLabel`), so the two gates above cannot
 *   speak for it. It is also the only one whose name element is declared to cut its own tail
 *   (`.os-rail-row-name` is nowrap/hidden/ellipsis, #556/#1880, with #1309's `min-width: 2.5rem`
 *   floor), and a suffix is the tail an ellipsis eats — so `textContent` cannot answer criterion 2
 *   here at all. It sweeps the rail WIDTH as a dimension rather than assuming one, because
 *   `defaultRailWidth` gives a laptop the 112px one-column detent and a desktop 256px, seeded through
 *   the app's own `swarm_rail_width` key, plus the fixed phone drawer. Two things it reports instead
 *   of asserting, with the reason in its own header: the name's ellipsis is #1880's declared cut (a
 *   test that forbade it would break that fix) and the name box running past the rail's right edge is
 *   #1309's rem floor meeting #1683's px detent. Both are printed with their pixel numbers so the
 *   cut is a measurement in the log rather than a silence.
 */
export const GATES = [
  { name: 'settings', script: 'measure-settings.mjs' },
  { name: 'speech-services', script: 'measure-speech-services.mjs' },
  { name: 'pinned-grid', script: 'measure-pinned-grid.mjs' },
  { name: 'agents-page-avatar-1858', script: 'measure-agents-page-avatar-1858.mjs' },
  { name: 'rail-chrome', script: 'measure-rail-chrome.mjs' },
  { name: 'rail-feedback-1911', script: 'measure-rail-feedback-1911.mjs' },
  { name: 'rail-search-inset-1919', script: 'measure-rail-search-inset-1919.mjs' },
  { name: 'agent-pill-glyphs-1916', script: 'measure-agent-pill-glyphs-1916.mjs' },
  { name: 'rail-label-lines-1921', script: 'measure-rail-label-lines-1921.mjs' },
  { name: 'navbar-edge-tint', script: 'measure-navbar-edge-tint.mjs' },
  { name: 'chrome-breakpoints', script: 'measure-chrome-breakpoints.mjs' },
  { name: 'chat-chrome', script: 'measure-chat-chrome.mjs' },
  { name: 'composer-dead-zone-1946', script: 'measure-composer-dead-zone-1946.mjs' },
  { name: 'composer-chip-face-1835', script: 'measure-composer-chip-face-1835.mjs' },
  { name: 'toast-composer', script: 'measure-toast-composer-1947.mjs' },
  { name: 'viewport-height', script: 'measure-viewport-height.mjs' },
  { name: 'mobile-chrome-1913', script: 'measure-mobile-chrome-1913.mjs' },
  { name: 'mobile-chrome-1915', script: 'measure-mobile-chrome-1915.mjs' },
  { name: 'mobile-chrome-1917', script: 'measure-mobile-chrome-1917.mjs' },
  { name: 'grouping-relation-1905', script: 'measure-grouping-relation-1905.mjs' },
  { name: 'model-catalog-1819', script: 'measure-model-catalog-1819.mjs' },
{ name: 'role-badge-gold-2060', script: 'measure-role-badge-gold-2060.mjs' },
  { name: 'bubble-width', script: 'measure-bubble-width.mjs' },
  // A group rail row's relation caption. It is here rather than folded into an
  // existing gate because every claim it makes is a COMPARISON between two
  // rendered rows -- the captioned one and the bare one -- and it mounts the
  // real `RailRowSlot`, the real `relationForRoster` and the real compiled
  // cascade at every rail tier, at 1.0x and 1.5x text, on both themes. It is
  // also the gate that decided the caption goes on the row's SECOND line: on
  // the name line the row's name measured 45px at the 204px tier.
  { name: 'rail-group-relation', script: 'measure-rail-group-relation.mjs' },
  { name: 'agent-identity-2096', script: 'measure-agent-identity-2096.mjs' },
  { name: 'badge-working-ring-2110', script: 'measure-badge-working-ring-2110.mjs' },
  { name: 'navbar-control-cluster-2118', script: 'measure-navbar-control-cluster-2118.mjs' },
  { name: 'picker-geometry-2092', script: 'measure-picker-geometry-2092.mjs' },
  { name: 'mobile-rail-overflow', script: 'measure-mobile-rail-overflow.mjs' },
  { name: 'pinned-role-row', script: 'measure-pinned-role-row.mjs' },
  { name: 'routines-editor-1754', script: 'measure-routines-editor-1754.mjs' },
  { name: 'role-wiring-input', script: 'measure-role-wiring-input.mjs' },
  { name: 'remote-option-labels-1752', script: 'measure-remote-option-labels-1752.mjs' },
  { name: 'remote-rail-row-1752', script: 'measure-remote-rail-row-1752.mjs' },
  { name: 'add-bot-menu', script: 'measure-add-bot-menu.mjs' },
  // Self-contained: the harness vite-builds a probe page, serves it, and prints
  // BLUEPRINT CHOOSER MEASURE PASS. A friendly-only break mode must print identical
  // names or the run fails, so a green result is not a checker comparing itself.
  { name: 'blueprint-chooser-2325', script: 'measure-blueprint-chooser-2325.mjs' },
]

/**
 * Harnesses that exist, are run by name, and are deliberately NOT in the gate.
 *
 * Every entry owes two things: a `reason` that says what is missing, and a
 * harness that still measures something true — an entry here is "this is not
 * enforced", not "this is broken and we stopped looking".
 */
export const MANUAL = [
  {
    name: 'pill-reveal',
    script: 'measure-pill-reveal-20261229.mjs',
    reason: 'Measures the edit affordance and rename geometry in the dedicated pill fixture. Requires a served SPA build and has not run through measure:ci.',
  },
  {
    name: 'pinned-channel-composite',
    script: 'measure-pinned-channel-composite-20261229.mjs',
    reason: 'Measures pinned channel composites in the bundled app with an isolated roster. Requires a served SPA build and has not run through measure:ci.',
  },
  {
    name: 'team-channel-pills',
    script: 'measure-team-channel-pills-20261229.mjs',
    reason: 'Measures channel member hit targets and keyboard and touch scrolling in the team fixture. Requires a served SPA build and has not run through measure:ci.',
  },
  {
    name: 'settings-cards',
    script: 'measure-settings-cards.mjs',
    reason:
      'Requires explicit build and receipt directories, and emits a JSON receipt rather than a gate verdict. ' +
      'Run by name against the production build to check desktop and mobile settings navigation.',
  },
  {
    name: 'avatar-body-reset-2519',
    script: 'measure-avatar-body-reset-2519.mjs',
    reason:
      'requires a served build of the app (BASE=...) at 320x537 to verify the Edit Agent Reset button ' +
      'stays within the clipped editor panel on narrow viewports; not run in headless CI gate without a running preview server.',
  },
  {
    name: 'side-pane-bottom-layout',
    script: 'measure-side-pane-bottom-layout.mjs',
    reason:
      'Builds the real SPA and sweeps 360/390/768/1280/1920 for the side-pane bottom hamburger. ' +
      'It is run by name from this change; it stays in MANUAL until a dated measure:ci record can absorb the extra denominator.',
  },
  {
    name: 'select-folder-hit-2317',
    script: 'measure-select-folder-hit-2317.mjs',
    reason:
      'requires a running preview of the built app at BASE, including its pill-chrome proof route. ' +
      'It does not start or stop that server itself; without it, navigation fails before any measurement. ' +
      'Keep its pointer/keyboard assertions and falsifier, and promote it when the runner owns the preview lifecycle.',
  },
  {
    name: 'external-receipt-2165',
    script: 'measure-external-receipt-2165.mjs',
    reason:
      'same fixture gap as `badge-pill-1715`: it drives the SERVED build, so it needs `BASE=<served app>` and the ' +
      'built `dist/` the app\'s own Tailwind pipeline produced — measuring `src/` would compile none of the ' +
      'utilities the card\'s layout comes from and report confident nonsense. It asserts real geometry (the ' +
      '128-character upstream reference and the 48-character correlation key are clipped rather than widening the ' +
      'card, the document never scrolls sideways at 375px, the copy control stays usable, and no state paints a ' +
      'result field), and it is declared here rather than gated only because `measure:ci` has no preview-server ' +
      'fixture to point BASE at. Promote it when one exists, the way `viewport-height` builds its own probe. ' +
      'The name deliberately avoids the substring `task-`, because `test_bundle_budget_1443` reads ' +
      '`package.json` for the credential prefix `sk-` and `task-2165` contains it — a harness name must not be ' +
      'able to trip a credential guard.',
  },
  {
    name: 'badge-pill-1715',
    script: 'measure-badge-pill-1715.mjs',
    reason:
      'needs a RUNNING APPLICATION: `BASE=<served app>` plus an authenticated session, because it asserts on the ' +
      'rendered app rather than on a harness page. That is a fixture gap, not a script gap — the harness is correct ' +
      'and gates CI as soon as a seeded-app fixture exists to point BASE at.',
  },
  {
    name: 'folder-pill-1704',
    script: 'measure-folder-pill-1704.mjs',
    reason:
      'same fixture gap as `badge-pill-1715`: it drives the served app, so it needs `BASE=<served app>` and seeded ' +
      'agent state.',
  },
  {
    name: 'top-chrome',
    script: 'measure-top-chrome.mjs',
    reason:
      'same fixture gap as `badge-pill-1715`: it measures the real chrome band of the served app, so it needs ' +
      '`BASE=<served app>` and an authenticated session.',
  },
  {
    name: 'rail-tier',
    script: 'measure-rail-tier.mjs',
    reason:
      'it REPORTS geometry and asserts nothing: there is no pass condition anywhere in it, it always exits 0, and ' +
      'the only verdict-shaped token it prints is `hit>=24px FAIL` — which it prints at 52px and 48px. Those two ' +
      'widths are not tiers: `snapDragWidth` gives the whole collapse zone exactly two outcomes, 0 below 52 and 70 ' +
      'at or above it, so 52 and 48 are positions between detents that no drag settles on. Gating it today would ' +
      'put a red gate on `main` for a width that does not exist. Everything else it reports is clean at every width: ' +
      'no avatar face over the pane, nothing clipped, and 36px hit targets at each reachable tier. Promote it when ' +
      'it asserts the reachable tiers and exits non-zero on a violation.',
  },
  {
    // #2190/#2193/#2194 - registered here rather than left undeclared, because an
    // undeclared harness is the exact failure this file's accounting exists to
    // forbid: `tests/unit/test_measure_gate_registry.py` reads the registry the
    // way the runner reads it and fails on a `measure-*.mjs` that is neither
    // gated nor declared here. That test was measured RED on the commit that
    // first added this harness, so the branch carried a failing repository guard
    // and a browser acceptance no CI path could reach.
    //
    // `MANUAL` rather than `GATES` is the honest disposition, not a demotion:
    // promotion is defined as "having first observed it run and report a
    // verdict", and that observation had not happened when this entry was
    // written. It has happened now — see the `reason` below, which records the
    // first verdict and the two failures that verdict exposed. The harness
    // mounts the REAL `SettingsSheet` over a stubbed `fetch`, so it makes no
    // claim that any pane's data loads - it owns the sheet's own chrome (nav,
    // debounced search, breadcrumb, the section URL parameter, the refusal
    // dialog, and the cancel/confirm recovery paths), and three of those claims
    // are about the engine's clock, the top layer, and focus, which jsdom cannot
    // reach at all. Promote it when a `measure:ci` run is green, and keep the
    // zero-survivor case (E1) when promoting: dropping it would turn a gate into
    // one that passes whenever the search filter auto-selects onto nothing.
    //
    // Promotion is still owed a `measure:ci` run, and that run has to carry the
    // settle fix this branch adds to the harness: promoted as it stood, C3 and H2
    // read the router one commit early and would put a red gate on `main` for a
    // product defect that does not exist. The `reason` below says so explicitly,
    // so promotion cannot be done by reading only this comment.
    name: 'settings-navigation-2190',
    script: 'measure-settings-navigation-2190.mjs',
    reason:
      'declared here rather than left undeclared because an unregistered `measure-*.mjs` fails ' +
      '`tests/unit/test_measure_gate_registry.py`, this repository own guard against a harness nobody asks about; that ' +
      'guard was measured RED on this harness before this entry existed. It is in `MANUAL`, not `GATES`, because ' +
      'promotion is defined to require one thing that had not happened when this entry was written — observing it ' +
      'run and report a verdict — and because a `measure:ci` run still has to carry the fix recorded below. ' +
      'THE FIRST VERDICT, and what it found: the harness ran on 2026-10-05 and reported 19/21, failing C3 (the back ' +
      'crumb "clears the parameter") and H2 (the confirmed section "is the one now in the URL"). Both were MEASUREMENT ' +
      'defects in this harness, not product defects, and that was established rather than assumed: an empty-result ' +
      '`setSearchParams` navigates correctly in isolation, and letting the engine settle for a few animation frames ' +
      'turns both green with NO product byte changed. The cause is that the sheet publishes from a `useEffect`, so its ' +
      'navigation commits one render pass after `waitSheetClosed()` (which resolves on `Modal`s own `[isOpen]` effect) ' +
      'and after `waitForPane()` (which resolves on the commit that moves the pane title). The fix is `settledSearch`, ' +
      'which waits for the router to stop changing `window.__search` and never waits for a particular value, so it ' +
      'cannot manufacture a pass: deleting the sheets strip keeps C3 red with it in place. Promote it when a ' +
      '`measure:ci` run is green, and keep E1 (a query matching nothing leaves the pane alone) when promoting, plus ' +
      'the settle at all five URL read sites — dropping the settle puts a red gate on `main` for a defect that is not ' +
      'in the product. ' +
      'Everything else about it is settled. It mounts the REAL `SettingsSheet` with the real nav, search, ' +
      'breadcrumb and `ConfirmDialog` over a stubbed `window.fetch`, and the three claims it owns are the ones a jsdom ' +
      'test cannot hold at all: that the search debounce is the engine clock and not a re-query after `waitFor` (it ' +
      'reads `performance.now()` on both sides of the keystroke and asserts the gap, so deleting the debounce turns it ' +
      'red), that the refusal dialog is a real top-layer box over a native `<dialog>` and the pane did not move under ' +
      'it, and that cancelling restores both the typed value AND focus. Its stated boundary, and the reason it is a ' +
      'browser harness rather than a served-instance walk: there is no backend behind it, so it says nothing about ' +
      'any pane loading data.',
  },
  {
    name: 'chat-structured-bubbles-2174',
    script: 'measure-chat-structured-bubbles-2174.mjs',
    reason:
      'it is in `MANUAL` for the same reason `remote-instance-label-1752` is: promotion has to run once inside ' +
      '`measure:ci`, and that has not been done. Everything else about it is settled. The claim it owns is the one ' +
      'a jsdom test structurally cannot hold: an assistant bubble whose prose is empty painted its ' +
      '`(empty response)` fallback ABOVE the question and tool cards it had just rendered, which is the operator ' +
      'report of "empty response above questions". #2174 fixed the component and shipped a component test; a ' +
      'component test has no engine, so it cannot say whether the span was painted, whether the card below it is ' +
      'on screen, or whether suppressing the placeholder also suppressed an error badge and an approval button. ' +
      'This harness mounts the REAL `ChatMessageList` with the real `ChatMessageBubble`, `QuestionCard` and ' +
      '`ToolCallPopup` and the real `responseSlots` reducers under the shipped `index.css`, faking only `fetch` ' +
      'and the ChatPage-owned thread store, and reads the answer through the engine: `innerText` rather than ' +
      '`textContent`, plus visibility, viewport containment, per-option clipping, and who owns the point at each ' +
      "option's own centre. It asserts six things, including the one a harness can silently get wrong in the " +
      'other direction: a genuinely empty completion STILL paints the fallback, so a green run cannot be a product ' +
      'that stopped saying anything. It also tears the document down and rebuilds it from the persisted rows, which ' +
      'is how the in-progress turn is checked across switch-away/back rather than across a tree that never ' +
      'unmounted. Its stated boundary: the WebSocket transport is a stand-in, so it makes no claim that the server ' +
      'emits these frames — `ChatPage.replySlotProjection.test.tsx` drives that path through the real socket, ' +
      'parser and dispatcher, and `consumers.py` owns the protocol. ' +
      'Worth knowing before promoting it: the harness was RED three times on its OWN bug, not on the product\'s — ' +
      'the probe root passed a props object where an element type belongs, which a built bundle reports only as ' +
      'minified `React error #130 args[]=object`, and reading the inline probe template back out needed a verbatim ' +
      'splice because a regex for its closing backtick stops at the probe\'s own first `const `. ' +
      '`scripts/debug-chat-structured-probe.mjs` and `scripts/emitChatStructuredProbe.mjs` exist for that and are ' +
      'not gates: they load the same probe once and print the page errors instead of asserting. Promote it when the ' +
      '`measure:ci` run is green, and keep the genuinely-empty case in it — dropping it would turn this gate into a ' +
      'harness that passes the moment the product goes silent.',
  },
  {
    name: 'remote-instance-label-1752',
    script: 'measure-remote-instance-label-1752.mjs',
    reason:
      'it MEASURED a real finding and is parked here rather than gated for the same reason `rail-tier` is: gating a ' +
      'harness whose assertions currently fail would put a red gate on `main` and hand every lane someone else’s ' +
      'defect. First measured run: with two remotes of one kind configured, both instance names are painted, ' +
      'unclipped and inside the viewport, but the SECOND row’s name is painted under a later node at its own centre ' +
      'in all eight dual cases (desktop and phone, both themes, both text scales), and on the phone at 1.5x that ' +
      'name sits at y≈1477 in an 844px viewport — below the fold — where `elementFromPoint` answers null. The cause ' +
      'IS established, by the chain the harness recorded and read: every node in both cover chains measured ' +
      '`position: static` with `z-index: auto`, so no overlay exists and H1 (a positioned cover) is falsified — a later ' +
      'static sibling cannot paint over an earlier one. The two names measured 320.72px apart inside a list REQ-149 caps ' +
      'at 18rem, because each row carried `ProviderRateLimitFields` and was eleven times the ~29px row that cap budgets ' +
      'for, so the second name was scrolled out of the list’s own painted box. `RemotesCatalogPane` now puts that editor ' +
      'behind a per-row `<details>`, the list’s cap is untouched, and the gate is GREEN: two distinct names painted, ' +
      'visible, in-viewport, unclipped and hit-testable at their own centres in both themes at both text scales at 1280 ' +
      'and 390, plus both dark-mode captures on disk. It stays in `MANUAL` for one reason only: promotion has to run ' +
      'inside `measure:ci` once, and that has not been done. Promote it when that run is green, and keep the ' +
      'single-remote constraint and the dark-mode captures in it — a promotion that drops either would answer less than ' +
      'this does.',
  },
  {
    name: 'interrupt-stop-2169',
    script: 'measure-interrupt-stop-2169.mjs',
    reason:
      'The self-contained browser probe reports failure counts and geometry, but its successful path ' +
      'does not print the PASS verdict required by measureGateOutcome. Keep it invokable manually; ' +
      'promote it only after adding an honest success verdict and observing it through the runner. ' +
      'Label truncation and bubble-width shifts are reported separately and are not asserted properties.',
  },
  {
    name: 'avatar-sculpture',
    script: 'measure-avatar-sculpture.mjs',
    reason:
      'Needs a running dev server (BASE) that serves the real AgentAvatar gallery. It checks unique clip ids, ' +
      'specular motion, per-card SVG containment at desktop/mobile/150% text, and reduced-motion opt-out, then prints PASS or FAIL. It stays ' +
      'manual until a measure:ci run is green with it in the denominator; promoting it first changes the gate ' +
      'count, and measure:ci does not start that server.',
  },
  {
    name: 'rail-search-hint',
    script: 'measure-rail-search-hint.mjs',
    reason:
      'It measures the Search chip against built CSS for both shortcut labels and prints a PASS verdict. ' +
      'It stays manual until a measure:ci run is green with it in the denominator; promoting it before ' +
      'that record changes the gate count. Keep both labels in the sweep — a ⌘K-only page stays green ' +
      'while Ctrl+K still covers Search.',
  },
]

// `import.meta.url` guard, so importing this file for its data runs nothing and
// the only way to print it is to ask: `node scripts/measureGates.mjs`.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify({ gates: GATES, manual: MANUAL }, null, 2))
}

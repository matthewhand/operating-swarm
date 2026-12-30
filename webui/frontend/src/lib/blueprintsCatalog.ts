/**
 * #1867 — one cache window for the blueprints catalogue.
 *
 * Why this module exists
 * ----------------------
 * `['blueprints']` is the most-mounted query in the SPA: the rail, the chat seat
 * list, the command palette, the agent editor, the add-agent wizard, the team
 * editor, the agent-router page and three settings panes all read it. Every one
 * of them is a separate `useQuery` with its own options, and React Query decides
 * "is this stale, should a new observer refetch" from the OBSERVER's options. So
 * a window declared on some mounts and inherited on others is not a window at
 * all: the mounts still on the client default keep refetching on their own
 * schedule, and the declared value buys nothing. One value, named once, imported
 * everywhere, is the only shape this can take.
 *
 * The value is 60s. It was arrived at, not inherited, and the reasoning is the
 * three points below rather than "the siblings already do this":
 *
 * 1. **The write side is event-driven, so `staleTime` is not the delivery
 *    mechanism for a change.** Every blueprint create/edit path in the app calls
 *    `invalidateQueries({ queryKey: ['blueprints'] })` in the same tab the moment
 *    the write returns — eight call sites across the wizard, the editor, the
 *    library scope bar, the rail row ops and the support-created card. A change
 *    the operator made in this tab therefore does not wait out any window at
 *    all. What the window actually governs is a change made OUTSIDE the tab: a
 *    blueprint file edited on disk, or a second browser tab. 60s bounds that.
 * 2. **The payload is not a static file list, so "catalogs change rarely" would
 *    be the wrong reason to pick a large number.** `GET /v1/blueprints/` folds
 *    each seat's last-activity instant in from the chat store, so it carries a
 *    genuinely time-varying component. That component is rendered as a
 *    human-scale "2 hours ago" label, for which a 60s refresh is already an
 *    order of magnitude finer than the label's own resolution — and going longer
 *    buys nothing the display can show.
 * 3. **60s is what the sibling catalogues on the same screen already declare**
 *    (`cli-agents`, `team-rosters`, `configured-remotes`, `remotes-list`,
 *    `seat-capabilities`). One catalogue policy on a page is worth more than a
 *    marginally better number for one key, because the next reader has only one
 *    number to reason about.
 *
 * The value deliberately NOT copied is the 5 minutes `AgentSidebar` gives its
 * per-CLI-agent activity poll. That number is about the cost of a fan-out over
 * fourteen keys, not about how fast a catalogue goes stale, and importing it
 * would bring along a reason that does not transfer.
 *
 * What a stale value costs: the rail can show a seat list that is up to 60s
 * behind a change made in another tab or on disk. Nothing in the transcript, the
 * composer or an active seat depends on this key, and the row the operator just
 * edited in this tab invalidates immediately, so the exposure is a seat list that
 * is briefly out of date — not a stale seat being used for a message.
 */

/**
 * The catalogue's cache window, in milliseconds. See the module header for how
 * it was chosen and for what a stale value costs.
 *
 * The query key itself stays spelled `['blueprints']` at each mount: it is the
 * query's identity, fourteen call sites already agree on it, and
 * `lib/__tests__/queryKeyDedup.test.ts` is what guards that. What this constant
 * replaces is the fourteen independent decisions about how long the value stays
 * fresh — of which twelve were made by nobody, because the option was omitted.
 */
export const BLUEPRINTS_STALE_TIME_MS = 60_000

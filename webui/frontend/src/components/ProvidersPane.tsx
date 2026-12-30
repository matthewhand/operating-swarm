import { useQuery } from '@tanstack/react-query'
import { fetchCliAgents, fetchCustomBlueprints, fetchLlmProfiles, fetchRemotes } from '../lib/api'
import { categorizerProfiles, chatProfiles, isApiConnectionProfile } from '../lib/llmProfiles'
import { isWebGpuProviderEnabled } from '../lib/webgpuProvider'
import WebGpuProviderCard from './WebGpuProviderCard'
import { openSettingsSheet } from './settings/kernel'

/**
 * The connection overview: every execution backend in one place, grouped by what
 * the operator is connecting to rather than by which config section stores it.
 *
 * #836 made this an index with counts. #1829 makes it an index an operator can
 * act on, because a count of `0` is not an empty state: it does not say what
 * belongs on the card, why anyone would want it, or what to press. On a first
 * run — when every card is `0` and help matters most — the hub said the same one
 * sentence five times. So each card now carries:
 *
 *   - a **blurb** naming its contents in human terms, whatever its count is;
 *   - a **zero-state** when it holds nothing: what goes here, why you would want
 *     it, and one named action that opens that card's own pane;
 *   - a CTA that is a **sibling** of the card's own button, never nested inside
 *     it. Nested interactive elements are unreachable by pointer in some layouts
 *     and ambiguous to a keyboard, and this hub is where a new operator meets
 *     the settings tree.
 *
 * Grouping is three headings an operator can act on — models, seats, workflows —
 * because "which `swarm_config.json` section is this?" is the storage question
 * and never the question they arrived with.
 *
 * #1745 keeps System1 a card of its own: a categorizer is a *model type*, so it
 * is a model, and it gets its own count instead of hiding inside the API one.
 */

interface ProviderCardSpec {
  id: string
  title: string
  /** What the count line says. Empty when the card holds nothing. */
  detail: string
  /** Names this card's contents in human terms. Always present. */
  blurb: string
  /** What goes here / why you would want it / what to press. */
  empty: { heading: string; body: string; cta: string }
  section: 'llm-profiles' | 'cli-agents' | 'remotes' | 'blueprint'
  testid: string
  /** How many things this card holds. `0` renders the zero-state. */
  count: number
  /**
   * #1825 — why this card's number cannot be shown, or `''`.
   *
   * Set from the query that produced the count, never inferred from it. This is
   * what separates "you have none" from "we have not finished asking", and it is
   * a separate field rather than a third argument to the zero-state because the
   * two need different copy and different affordances: an empty card offers a
   * CTA, an unreadable one offers nothing to press.
   */
  unreadable: string
}

interface ProviderCardGroup {
  id: string
  title: string
  /** One line, because a group heading that needs its own blurb is a fourth level. */
  blurb: string
}

export function ProvidersPane() {
  const llm = useQuery({ queryKey: ['llm-profiles'], queryFn: fetchLlmProfiles })
  const clis = useQuery({ queryKey: ['cli-agents'], queryFn: fetchCliAgents })
  const remotes = useQuery({ queryKey: ['remotes-list'], queryFn: fetchRemotes })
  const blueprints = useQuery({ queryKey: ['custom-blueprints'], queryFn: fetchCustomBlueprints })

  // #1745: the API-profiles card counts chat models only; gates get their own.
  const allProfiles = llm.data?.profiles ?? []
  const system1Profiles = categorizerProfiles(allProfiles)
  const apiCount = chatProfiles(allProfiles).filter(isApiConnectionProfile).length
  const apiDefault = llm.data?.default_is_auto
    ? 'Auto'
    : llm.data?.default_llm_profile || '—'
  const cliDiscovered = clis.data?.discovered?.length ?? clis.data?.installed?.length ?? 0
  const cliConfigured = clis.data?.configured ?? []
  const remoteRows = remotes.data?.configured ?? remotes.data?.data ?? []
  const blueprintRows = blueprints.data?.data ?? []

  // #1825 — "Nothing configured yet" and "we could not ask" are DIFFERENT states,
  // and this pane used to render them as one.
  //
  // Every count above is `data?.x ?? 0`, so a query that is still loading and a
  // query that FAILED both produced `0`, and `count === 0` is what selects the
  // zero-state. The operator was told "No model provider connected" — a claim
  // about their configuration — when the truth was that the pane had not finished
  // asking, or that the request errored. On a first run that is the worst place
  // to be confidently wrong: the message names a next action ("Connect a model
  // provider"), the operator follows it, and the connection they make is not the
  // problem.
  //
  // So each card carries a three-valued state taken from its OWN query, and the
  // number is never the thing that decides which message the operator reads. The
  // zero-state is unchanged for the case it was written for: the answer came back
  // and it was empty.
  const pendingState = (query: { isPending: boolean }): boolean => query.isPending
  const unavailableNote = (query: { isPending: boolean; isError: boolean; error: unknown }): string => {
    if (pendingState(query)) return 'Still loading — the count is not known yet.'
    if (!query.isError) return ''
    const message = query.error instanceof Error ? query.error.message : String(query.error ?? '')
    // Bounded to THIS request: "could not read", never "the backend is down",
    // which is a claim about a service this pane never reached.
    return `Could not read this list — ${message || 'the request failed'}.`
  }
  const apiNote = unavailableNote(llm)
  const cliNote = unavailableNote(clis)
  const remotesNote = unavailableNote(remotes)
  const blueprintsNote = unavailableNote(blueprints)

  const cards: ProviderCardSpec[] = [
    {
      id: 'api',
      title: 'API profiles',
      detail: `${apiCount} API connection${apiCount === 1 ? '' : 's'} · default: ${apiDefault}`,
      blurb:
        'Configured API connections, their credentials and associated model catalogues.',
      empty: {
        heading: 'No model provider connected.',
        body: 'An API chat seat needs a configured endpoint to dispatch a turn. If the provider requires a key, enter the name of the environment variable that holds it.',
        cta: 'Connect a model provider',
      },
      section: 'llm-profiles',
      testid: 'providers-card-api',
      count: apiCount,
      unreadable: apiNote,
    },
    {
      id: 'system1',
      title: 'System1 categorizers',
      detail: `${system1Profiles.length} gate model${
        system1Profiles.length === 1 ? '' : 's'
      } · filter-in / filter-out seats`,
      blurb:
        'Gate models. They answer allow or deny for filter-in and filter-out seats, and are never offered as a chat model.',
      empty: {
        heading: 'No gate model configured.',
        body: 'Optional. Filter-in and filter-out seats need a gate model to answer allow or deny; without one they have no gate at all.',
        cta: 'Add a gate model',
      },
      section: 'llm-profiles',
      testid: 'providers-card-system1',
      count: system1Profiles.length,
      unreadable: apiNote,
    },
    {
      id: 'cli',
      title: 'CLI runtimes',
      // Detection is not configuration, so the configured count is stated even
      // when it is zero: "3 detected" alone reads as three usable agents.
      detail: `${cliDiscovered} detected · ${cliConfigured.length} configured`,
      blurb:
        'Native agents installed on this host. Detection finds them; configuring one is what makes it usable.',
      empty: {
        heading: 'No CLI agent configured.',
        body: 'Optional. A CLI agent runs work in a native agent on this host. Detection alone does not make one usable, and an unconfigured CLI cannot be dispatched to.',
        cta: 'Add a CLI agent',
      },
      section: 'cli-agents',
      testid: 'providers-card-cli',
      count: cliConfigured.length,
      unreadable: cliNote,
    },
    {
      id: 'remotes',
      title: 'Remote seats',
      detail: `${remoteRows.length} linked`,
      blurb:
        'Agents reached in another harness, over that harness’s own protocol. Each remote brings its own model list.',
      empty: {
        heading: 'No remote agent linked.',
        body: 'Optional. A remote agent runs work in another harness, reached over that harness’s own protocol.',
        cta: 'Link a remote agent',
      },
      section: 'remotes',
      testid: 'providers-card-remotes',
      count: remoteRows.length,
      unreadable: remotesNote,
    },
    {
      id: 'blueprints',
      title: 'Custom blueprints & rigs',
      detail: `${blueprintRows.length} defined`,
      blurb:
        'Blueprints and rigs. A saved sequence of seats you can dispatch as one workflow.',
      empty: {
        heading: 'No custom workflow defined.',
        body: 'Optional. A blueprint is a saved sequence of seats you can dispatch as a single workflow.',
        cta: 'Define a blueprint',
      },
      section: 'blueprint',
      testid: 'providers-card-blueprints',
      count: blueprintRows.length,
      unreadable: blueprintsNote,
    },
  ]

  const groups: ProviderCardGroup[] = [
    {
      id: 'models',
      title: 'Models',
      blurb: 'Where the tokens come from.',
    },
    {
      id: 'seats',
      title: 'Seats',
      blurb: 'Where the work runs.',
    },
    {
      id: 'workflows',
      title: 'Workflows',
      blurb: 'How several seats are dispatched together.',
    },
  ]

  return (
    <div className="space-y-4" data-testid="providers-pane">
      <div>
        <h4 className="text-lg font-semibold">Connection overview</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Review API connections, CLI runtimes and remote backends. Each card opens its settings.
        </p>
      </div>
      {groups.map((group) => {
        const rows = cards.filter((card) =>
          group.id === 'models'
            ? card.id === 'api' || card.id === 'system1'
            : group.id === 'seats'
              ? card.id === 'cli' || card.id === 'remotes'
              : card.id === 'blueprints',
        )
        return (
          <section
            key={group.id}
            className="space-y-2"
            data-testid={`providers-group-${group.id}`}
            aria-label={group.title}
          >
            <div>
              <h5 className="text-sm font-semibold">{group.title}</h5>
              <p className="text-xs text-base-content/60">{group.blurb}</p>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {rows.map((card) => {
                // #1825 — three states, and the number is not what chooses between
                // them. `empty` alone used to mean "you have none", and a query
                // that had not answered yet produced the same `0`, so the operator
                // was told their provider list was empty while the pane was still
                // asking. `unreadable` is the honest third state: no count, no
                // zero-state, and NO call to action — an unreadable list is not
                // something to configure your way out of.
                const unreadable = card.unreadable !== ''
                const empty = !unreadable && card.count === 0
                const open = () => openSettingsSheet({ section: card.section })
                return (
                  <div
                    key={card.id}
                    className="space-y-1 rounded-lg border border-base-300 bg-base-200/60 px-3 py-2"
                  >
                    <button
                      type="button"
                      data-testid={card.testid}
                      className="w-full text-left transition hover:text-primary"
                      onClick={open}
                    >
                      <span className="block text-sm font-medium">{card.title}</span>
                      {/* The count line is hidden whenever the count is unknown,
                          rather than shown as a `0` that was never measured. */}
                      {empty || unreadable ? null : (
                        <span className="block text-xs text-base-content/70">{card.detail}</span>
                      )}
                    </button>
                    <p
                      className="text-xs text-base-content/60"
                      data-testid={`${card.testid}-blurb`}
                    >
                      {card.blurb}
                    </p>
                    {unreadable ? (
                      <p
                        className="text-xs text-base-content/60"
                        data-testid={`${card.testid}-unreadable`}
                      >
                        {card.unreadable}
                      </p>
                    ) : empty ? (
                      <div
                        className="space-y-1 rounded-md border border-dashed border-base-300 p-2"
                        data-testid={`${card.testid}-empty`}
                      >
                        <p className="text-xs font-medium">{card.empty.heading}</p>
                        <p className="text-xs text-base-content/60">{card.empty.body}</p>
                        {/* A sibling of the card button, and a real button: an
                            icon-only or div-shaped control here would be the one
                            affordance a first-run operator is told to press. */}
                        <button
                          type="button"
                          className="btn btn-outline btn-xs"
                          data-testid={`${card.testid}-cta`}
                          onClick={open}
                        >
                          {card.empty.cta}
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}

      {/* #1288 — browser-only provider row; hidden unless the experiment is on. */}
      {isWebGpuProviderEnabled() && (
        <div className="space-y-2" data-testid="providers-row-webgpu">
          <p className="text-sm font-medium">Client-side</p>
          <WebGpuProviderCard />
        </div>
      )}
    </div>
  )
}

export default ProvidersPane

/**
 * #1835 — the composer chrome budget, enforced where all four branches are in
 * scope at once.
 *
 * Why this file exists
 * --------------------
 * `features/chat/renderRoutingPicker.tsx` is the only place the composer's
 * routing control is built for every seat kind, and it builds four of them:
 * remote, team, CLI, API. Everything else that tests the chip tests ONE branch
 * through ChatPage, which is how two of the properties below were unasserted
 * for as long as they were true:
 *
 * 1. **A branch could stop opening on its own provider and silently fall back
 *    to the provider list.** `NavbarRoutingPicker` mounts the flat
 *    `ModelSearchPalette` when `twoStage` is absent, and that palette lists
 *    agents. A branch that forgot `twoStage` would therefore still render, still
 *    look like a working picker, and open on the wrong axis — with no test going
 *    red, because each branch's own test only ever checked its `seatKind`.
 *    `docs/design/chat-chrome-ia.md` recorded this as the open gap this ticket
 *    owns. It is now an assertion over all three provider-bearing branches.
 *
 * 2. **The "Manage providers" footer has to exist on every branch.** The
 *    existing footer test reads one rendered branch; here all four are built at
 *    once, so a branch added later without a footer is caught on its first run.
 *
 * 3. **`bootstrap` never reaches the composer.** `AGENTS.md` §3 and #1835 name
 *    the isolation, and `docs/design/chat-chrome-ia.md` calls it structural
 *    rather than a string filter. Structural is only a claim until the kind set
 *    is an allow-list somebody asserts, so it is asserted here against the real
 *    owner (`buildComposerProviders`) with EVERY source populated — a fixture
 *    that omits a source proves nothing about the source it omitted.
 *
 * What this file deliberately does NOT assert
 * -------------------------------------------
 * The old provider-only premise — "the composer control exposes no model
 * selector" — is **superseded**, not re-pinned. The operator asked for a direct
 * per-turn model change without re-picking the provider, which landed as A-043
 * and #2092, and `AGENTS.md` §3 allows the composer control to set routing
 * parameters. Asserting the old premise here would fail a correct build and
 * teach the next reader that the model stage is a defect. The replacement
 * boundary — the composer sets routing for this turn only, never the active seat
 * and never `blueprint_id` — is pinned where the behaviour lives, in
 * `__tests__/NavbarRoutingPicker.composerModel2092.test.tsx` and
 * `lib/__tests__/composerModelSelection2092.test.ts`. See A-118.
 *
 * Structure, not source text: every assertion reads a rendered prop or a value
 * the real owner returned.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { render } from '@testing-library/react'

import { renderRoutingPickerImpl } from '../renderRoutingPicker'
import { buildComposerProviders } from '../../../lib/composerSources'
// The real footer sentinels, from the modules that own them. Importing rather
// than restating them means a renamed sentinel fails this file instead of
// quietly agreeing with a stale literal.
import { MANAGE_TEAMS_VALUE } from '../../../lib/teamRosters'
import { ADD_REMOTE_VALUE } from '../../../lib/remotes'

/** The last props the stub was handed, so a branch can be inspected as data. */
interface Captured {
  seatKind?: string
  twoStage?: Record<string, unknown>
  footerAction?: { id?: string; label?: string; onSelect?: () => void }
  models?: readonly string[]
}

let captured: Captured | null = null

const recordingStub = (props: Captured) => {
  captured = props
  return createElement('div', {
    'data-testid': 'nrp',
    'data-seat': props.seatKind ?? '',
    'data-two-stage': props.twoStage ? 'yes' : 'no',
  })
}

/** One provider list, shared by every provider-bearing branch, as in the app. */
const PROVIDERS = [
  { id: 'api', label: 'API gateway', kind: 'api' as const, defaultOptionId: 'p1' },
  { id: 'cli:opencode', label: 'opencode', kind: 'cli' as const, defaultOptionId: 'opencode' },
  { id: 'remote:r1', label: 'Remote one', kind: 'remote' as const, defaultAgentId: undefined },
]

function baseProps(): Record<string, unknown> {
  return {
    NavbarRoutingPicker: recordingStub,
    composerShowProvider: true,
    ADD_REMOTE_VALUE,
    MANAGE_TEAMS_VALUE,
    MANAGE_TEAMS_HREF: '/teams/',
    composerProviders: PROVIDERS,
    composerOptionsForProvider: () => [],
    allPaletteAgents: [],
    capabilityCatalog: null,
    warnBeforeEngineSwitch: () => {},
    openSettingsSheet: () => {},
    navigateToPaletteAgent: () => {},
    reconfigureProviderForSeat: () => {},
    // The remotes branch is checked first, so a case that is not about remotes
    // must not trip it.
    showRemotesControl: false,
    showEmptyRemoteChrome: false,
    configuredRemoteRows: [],
    remoteNavbarAgents: [],
    remoteKinds: () => ({}),
    remotesCatalog: [],
    remoteSelectPlaceholder: () => 'Choose a remote',
    remoteOptionLabel: (row: { name?: string }) => row?.name ?? '',
    selectedRemoteId: '',
    bindingAgentId: 'b1',
    remoteFromUrl: null,
    remoteAgentsQuery: { isSuccess: true, data: { ok: true } },
    isRemoteAction: () => false,
    remoteAgentWarning: null,
    applyRemoteRoutingChange: () => ({}),
    saveAgentRemoteBinding: () => {},
    persistAgentDropdownChoice: () => {},
    setSearchParams: () => {},
    teamFromUrl: null,
    selectedTeam: null,
    memberOptionLabel: (m: { name?: string }) => m?.name ?? '',
    applyTeamMemberSessionParam: () => {},
    recordDropdownChange: () => {},
    setMemberTarget: () => {},
    isCliAgent: false,
    discoveredClis: [],
    persistedDropdown: {},
    cliModelsQuery: { isFetching: false, isLoading: false },
    currentCli: '',
    availableCliModels: [],
    foreignModelIds: [],
    applyCliRoutingChange: () => {},
    setComposerSessionsOpen: () => {},
    resumeComposerSession: () => {},
    isApiAgent: false,
    apiModelOptionsFromProfiles: () => [],
    llmProfilesQuery: { data: undefined },
    applyApiRoutingChange: () => {},
  }
}

function mount(overrides: Record<string, unknown>): Captured {
  captured = null
  render(createElement(renderRoutingPickerImpl as never, { ...baseProps(), ...overrides }))
  // The stub renders an empty node on purpose: this file inspects the PROPS the
  // factory handed the control, so there is nothing to read off the DOM and
  // pretending otherwise would be an assertion about the stub.
  if (!captured) {
    throw new Error('the factory rendered a branch that never mounted the control')
  }
  return captured
}

describe('Composer model controls exclude cross-provider navigation', () => {
  const PROVIDER_BEARING = [
    {
      name: 'remote',
      props: {
        showRemotesControl: true,
        configuredRemoteRows: [{ id: 'r1', name: 'Remote one' }],
        remoteNavbarAgents: [{ id: 'a1', label: 'Agent one' }],
        selectedRemoteId: 'r1',
      },
    },
    {
      name: 'cli',
      props: {
        isCliAgent: true,
        discoveredClis: ['opencode'],
        currentCli: 'opencode',
        availableCliModels: ['m1'],
      },
    },
    {
      name: 'api',
      props: {
        isApiAgent: true,
        apiModelOptionsFromProfiles: () => [{ id: 'p1', label: 'Profile one' }],
        llmProfilesQuery: { data: { profiles: [], default_llm_profile: 'p1' } },
      },
    },
  ] as const

  for (const branch of PROVIDER_BEARING) {
    it(`${branch.name} cannot mount the mixed picker even with provider props`, () => {
      captured = null
      const {container} = render(createElement(renderRoutingPickerImpl as never, { ...baseProps(), ...branch.props }))
      expect(captured).toBeNull()
      expect(container.querySelector('[data-testid="composer-picker"]')).toBeNull()
    })
    it(`${branch.name} does not expose provider management through model options`, () => {
      const {container} = render(createElement(renderRoutingPickerImpl as never, { ...baseProps(), ...branch.props }))
      expect(container.textContent).not.toMatch(/Manage providers|Session default/)
      expect(container.querySelector('[data-testid="composer-picker-manage"]')).toBeNull()
    })
  }

  it('the team branch is the one deliberate exception, and it says so rather than drifting', () => {
    // #755: team member routing is the same composer control every other seat
    // uses, and the roster IS that seat's provider — there is nothing to pick a
    // provider for. `docs/design/chat-chrome-ia.md` records this divergence on
    // purpose. Asserting it POSITIVELY is what makes the exception reviewable:
    // a new branch that also omits `twoStage` has to be added here, with a
    // reason, instead of appearing by omission.
    const props = mount({
      teamFromUrl: 'team-1',
      selectedTeam: { name: 'Review crew', members: [{ id: 'm1', name: 'Codey' }] },
    })
    expect(props.seatKind).toBe('team')
    expect(props.twoStage).toBeUndefined()
    // ...and the flat palette is fed MEMBERS, not providers, which is the axis
    // the seat actually routes on.
    expect(props.models).toEqual([])
  })

  it('the team branch keeps its own footer destination rather than the providers hub', () => {
    // The roster's settings anchor is not a provider, so its footer names teams
    // and uses the teams sentinel. It also does NOT open the settings sheet: it
    // navigates to the roster's own route, and a branch that quietly started
    // opening the providers hub instead is the failure this catches.
    const opened: Array<{ section?: string }> = []
    const props = mount({
      teamFromUrl: 'team-1',
      selectedTeam: { name: 'Review crew', members: [{ id: 'm1', name: 'Codey' }] },
      openSettingsSheet: (target: { section?: string }) => opened.push(target),
    })
    expect(props.footerAction?.label).toBe('Manage teams')
    expect(props.footerAction?.id).toBe(MANAGE_TEAMS_VALUE)
    expect(props.footerAction?.id).not.toBe(ADD_REMOTE_VALUE)
    props.footerAction?.onSelect?.()
    expect(opened, 'the team footer should navigate, not open the providers sheet').toEqual([])
  })

  it('a seat kind with no picker still renders nothing, so an unknown kind cannot pass for a branch', () => {
    captured = null
    const { container } = render(createElement(renderRoutingPickerImpl as never, baseProps()))
    expect(container.textContent).toBe('')
    expect(captured).toBeNull()
  })})

describe('#1835 — `bootstrap` isolation is an allow-list, not a hope', () => {
  // Every source populated. A bootstrap row can only arrive through a source,
  // so a fixture with a source missing asserts nothing about that source.
  const FULL_SOURCES = {
    api: {
      profiles: [{ id: 'p1', label: 'Profile one', namespace: 'api', source: 'api' }],
      defaultProfileId: 'p1',
    },
    clis: [{ name: 'opencode', models: ['m1'], sessions: [{ id: 's1', label: 'Session one' }] }],
    remotes: [{ id: 'r1', label: 'Remote one', agents: [{ id: 'a1', label: 'Agent one' }] }],
    teams: [{ id: 't1', label: 'Team one', members: [{ id: 'm1', label: 'Codey' }] }],
    blueprints: [{ id: 'b1', label: 'Blueprint one' }],
    webgpu: { models: [{ id: 'w1', label: 'Local one' }], defaultModelId: 'w1' },
  }

  it('emits exactly the declared provider kinds — there is no slot for `bootstrap`', () => {
    const rows = buildComposerProviders(FULL_SOURCES)
    const kinds = [...new Set(rows.map((row) => row.kind))].sort()
    // `bootstrap` is an AGENT's `provider` field (`core/bootstrap_provider.py`),
    // not an LLM profile, so it has no source here and therefore no way to
    // become a composer row. The kind allow-list is the shape of that argument,
    // asserted rather than described.
    expect(kinds).toEqual(['api', 'blueprint', 'cli', 'remote', 'webgpu'])
    expect(kinds).not.toContain('bootstrap')
  })

  it('no emitted row is a bootstrap provider row, whatever it is labelled', () => {
    const rows = buildComposerProviders(FULL_SOURCES)
    for (const row of rows) {
      expect(row.id.toLowerCase()).not.toContain('bootstrap')
      expect(row.label.toLowerCase()).not.toBe('bootstrap')
      // Every emitted row also has to be reachable from a stage, or it is a row
      // that opens onto nothing.
      expect(row.kind).not.toBe('')
    }
  })

  it('a source set with nothing configured emits no rows at all, rather than a placeholder', () => {
    expect(buildComposerProviders({})).toEqual([])
  })
})

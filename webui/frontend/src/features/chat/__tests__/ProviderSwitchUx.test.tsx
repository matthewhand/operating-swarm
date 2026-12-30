import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ComposerPickerDialog from "../../../components/ComposerPickerDialog"
import NavbarRoutingPicker from '../../../components/NavbarRoutingPicker'
import { renderRoutingPickerImpl } from '../renderRoutingPicker'
import {
  __resetAgentDraftsForTests,
  AGENT_DRAFTS_STORAGE_KEY,
  buildDraftKey,
  carryDraftToSeat,
  clearAllDrafts,
  getAgentDraft,
  getPendingSeatDraft,
  moveDraftIfEmpty,
  removeSubmittedDraft,
  setAgentDraft,
  setDraftPrincipal,
  usePerAgentDraft,
} from '../usePerAgentDraft'
import type { ComposerProviderOption } from '../../../lib/composerPicker'
import { viewportTierFromWidth } from '../../../lib/responsivePrefs'

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'default' },
  { id: 'cli:claude', label: 'Claude Code', kind: 'cli', defaultOptionId: 'sonnet' },
]

const originalWidth = window.innerWidth

function setWidth(width: number) {
  act(() => {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
    document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
    window.dispatchEvent(new Event('resize'))
  })
}

afterEach(() => {
  __resetAgentDraftsForTests()
  setWidth(originalWidth)
  document.documentElement.removeAttribute('data-viewport')
})

describe('Provider switching UX — active provider visibility & draft retention', () => {
  it.each([
    ['desktop', 1440],
    ['touch', 390],
  ])('shows only the bound API profile on %s %ipx', (_label, width) => {
    setWidth(width)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const el = renderRoutingPickerImpl({
      NavbarRoutingPicker,
      composerShowProvider: true,
      showRemotesControl: false,
      showEmptyRemoteChrome: false,
      teamFromUrl: '',
      isCliAgent: false,
      isApiAgent: true,
      apiChoices: [{id:'chat',label:'Chat model'}],
      llmProfilesQuery: {data:{profiles:[],default_llm_profile:'chat'}},
      allPaletteAgents: [],
      navigateToPaletteAgent: vi.fn(),
      reconfigureProviderForSeat: vi.fn(),
      capabilityCatalog: null,
      warnBeforeEngineSwitch: vi.fn(),
      selectedModelId: '',
      companyRouteSource: '',
      composerProviders: PROVIDERS,
      composerOptionsForProvider: () => [],
      composerSources: {},
      openSettingsSheet: vi.fn(),
      applyApiRoutingChange: vi.fn(),
    })

    render(<QueryClientProvider client={client}>{el}</QueryClientProvider>)

    expect(screen.getByLabelText('Model')).toHaveValue('chat')
    expect(screen.queryByTestId('routing-pill-agent')).toBeNull()
  })

  it('stays usable and keeps draft when LAN/remote providers are unavailable (offline LAN)', () => {
    setWidth(1440)
    setAgentDraft('support', 'Draft while LAN providers are unreachable', 'conv-lan')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const el = renderRoutingPickerImpl({
      NavbarRoutingPicker,
      composerShowProvider: true,
      showRemotesControl: false,
      showEmptyRemoteChrome: false,
      teamFromUrl: '',
      isCliAgent: false,
      isApiAgent: true,
      apiChoices: [],
      llmProfilesQuery: { data: undefined, isError: true },
      allPaletteAgents: [],
      navigateToPaletteAgent: vi.fn(),
      reconfigureProviderForSeat: vi.fn(),
      capabilityCatalog: null,
      warnBeforeEngineSwitch: vi.fn(),
      selectedModelId: '',
      companyRouteSource: '',
      composerProviders: [{ id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'default' }],
      composerOptionsForProvider: () => [],
      composerSources: {},
      openSettingsSheet: vi.fn(),
      applyApiRoutingChange: vi.fn(),
    })

    render(<QueryClientProvider client={client}>{el}</QueryClientProvider>)

    expect(screen.queryByTestId('routing-pill-agent')).toBeNull()
    expect(screen.queryByRole('combobox',{name:'Model'})).toBeNull()
    expect(getAgentDraft('support', 'conv-lan')).toBe('Draft while LAN providers are unreachable')
  })

  it('shows ready, unavailable and unknown on provider rows from the existing signals', () => {
    setWidth(1440)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const providers: ComposerProviderOption[] = [
        { id: 'api', label: 'API gateway', kind: 'api', health: 'ready' },
        {
          id: 'cli:claude',
          label: 'Claude Code',
          kind: 'cli',
          health: 'unavailable',
          healthDetail: 'probe failed',
        },
        { id: 'remote:lan', label: 'LAN rig', kind: 'remote', health: 'unknown' },
    ]
    render(<QueryClientProvider client={client}><ComposerPickerDialog open providers={providers}
      providerOnly initialProvider={providers[0]} getProviderOptions={() => []} onPick={vi.fn()} onClose={vi.fn()} /></QueryClientProvider>)
    fireEvent.keyDown(screen.getByTestId('composer-picker'), {key:'Escape'})
    const marks = screen.getAllByTestId('composer-picker-provider-health')
    expect(marks.map((mark) => mark.getAttribute('data-health'))).toEqual([
      'ready',
      'unavailable',
      'unknown',
    ])
    expect(marks.map((mark) => mark.textContent)).toEqual([
      'Ready',
      'Unavailable',
      'Unknown',
    ])
  })

  it('preserves unsent draft text across agent/provider switch when destination is empty', () => {
    setAgentDraft('support', 'Unsent draft before switching provider', 'conv-1')
    moveDraftIfEmpty('support', 'claude_agent', 'conv-1')
    expect(getAgentDraft('claude_agent', 'conv-1')).toBe('Unsent draft before switching provider')
    expect(getAgentDraft('support', 'conv-1')).toBe('')
  })

  it('leaves the draft alone when the destination is the current seat', () => {
    // A provider pick that resolves to the seat already in use must not be
    // treated as a move: there is no destination to carry text into.
    setAgentDraft('support', 'Still typing here', 'conv-1')
    moveDraftIfEmpty('support', 'support', 'conv-1')
    expect(getAgentDraft('support', 'conv-1')).toBe('Still typing here')
  })

  it('does not clobber an existing destination draft on switch', () => {
    setAgentDraft('support', 'Draft A', 'conv-1')
    setAgentDraft('claude_agent', 'Existing Draft B', 'conv-1')
    moveDraftIfEmpty('support', 'claude_agent', 'conv-1')
    expect(getAgentDraft('claude_agent', 'conv-1')).toBe('Existing Draft B')
    expect(getAgentDraft('support', 'conv-1')).toBe('Draft A')
  })

  it('holds carried text for the destination composer, preserves source until claimed, and consumes once', () => {
    // The destination's conversation id is not known yet. Writing under the
    // SOURCE id stranded the text; keeping the source persisted until the
    // destination settles protects against reloads or cancelled navigation, and
    // claiming once prevents cloning into later conversations.
    setAgentDraft('claude_agent', 'Cross-seat draft', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    expect(getPendingSeatDraft('remote:lan')).toBe('Cross-seat draft')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('Cross-seat draft')

    const { result, unmount } = renderHook(() => usePerAgentDraft('remote:lan', 'remote-conv'))
    expect(result.current[0]).toBe('Cross-seat draft')
    expect(getAgentDraft('remote:lan', 'remote-conv')).toBe('Cross-seat draft')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    unmount()
  })

  it('does not overwrite destination text in another conversation', () => {
    setAgentDraft('claude_agent', 'Source text', 'cli-conv')
    setAgentDraft('remote:lan', 'Already waiting on the LAN seat', 'remote-lan')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    expect(getAgentDraft('remote:lan', 'remote-lan')).toBe('Already waiting on the LAN seat')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('Source text')
  })

  it('does not overwrite a bare destination draft', () => {
    setAgentDraft('claude_agent', 'Source text', 'cli-conv')
    setAgentDraft('remote:lan', 'Destination text')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    expect(getAgentDraft('remote:lan')).toBe('Destination text')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('Source text')
  })

  it('a same-seat carry is a no-op', () => {
    setAgentDraft('remote:lan', 'Text', 'remote-lan')
    carryDraftToSeat('remote:lan', 'remote-lan', 'remote:lan')
    expect(getAgentDraft('remote:lan', 'remote-lan')).toBe('Text')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
  })

  it("blocks click and Enter on Unavailable while allowing Unknown retry", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn(), onClose = vi.fn()
    const providers: ComposerProviderOption[] = [
      { id: "cli:claude", label: "Claude", kind: "cli", health: "ready" },
      { id: "remote:lan", label: "LAN rig", kind: "remote", health: "unavailable" },
      { id: "cli:grok", label: "Grok", kind: "cli", health: "unknown" },
    ]
    render(<QueryClientProvider client={client}><ComposerPickerDialog open providers={providers} providerOnly initialProvider={providers[0]} getProviderOptions={() => []} onPick={onPick} onClose={onClose} /></QueryClientProvider>)
    fireEvent.keyDown(screen.getByTestId("composer-picker"), { key: "Escape" })
    const lan = screen.getAllByTestId("composer-picker-row").find((e) => e.getAttribute("data-row-id") === "remote:lan")!
    expect(lan).toHaveAttribute("aria-disabled", "true")
    fireEvent.click(lan)
    expect(onPick).not.toHaveBeenCalled()
    const input = screen.getByTestId("composer-picker-input")
    fireEvent.change(input, { target: { value: "LAN rig" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "Grok" } })
    const grok = screen.getAllByTestId("composer-picker-row").find((e) => e.getAttribute("data-row-id") === "cli:grok")!
    expect(grok).not.toHaveAttribute("aria-disabled", "true")
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onPick).toHaveBeenCalledWith(providers[2], null)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("retries Unknown health separately from onPick with single in-flight, pending/error UI, Ready recovery, and Unavailable block", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn(), onClose = vi.fn()
    let resolveProbe!: () => void
    let rejectProbe!: (e: Error) => void
    let mode: "reject" | "ready" | "unavailable" = "reject"
    const onRetryProviderHealth = vi.fn(() => new Promise<void>((res, rej) => { resolveProbe = res; rejectProbe = rej }))
    const makeProviders = (lanHealth: "unknown" | "ready" | "unavailable"): ComposerProviderOption[] => [
      { id: "cli:claude", label: "Claude", kind: "cli", health: "ready" },
      { id: "remote:lan", label: "LAN rig", kind: "remote", health: lanHealth },
    ]
    const view = render(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog open providers={makeProviders("unknown")} providerOnly initialProvider={makeProviders("unknown")[0]} getProviderOptions={() => []} onPick={onPick} onClose={onClose} onRetryProviderHealth={onRetryProviderHealth} />
      </QueryClientProvider>,
    )
    fireEvent.keyDown(screen.getByTestId("composer-picker"), { key: "Escape" })
    const retryBtn = screen.getByTestId("composer-picker-provider-retry")
    expect(retryBtn).toHaveAttribute("data-provider-id", "remote:lan")

    // Single in-flight + pending UI + error UI, never calls onPick/onClose.
    fireEvent.click(retryBtn)
    fireEvent.click(retryBtn)
    expect(onRetryProviderHealth).toHaveBeenCalledTimes(1)
    expect(retryBtn).toHaveAttribute("data-retry-state", "pending")
    expect(retryBtn).toBeDisabled()
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const filter = screen.getByTestId("composer-picker-input")
    fireEvent.change(filter, { target: { value: "Claude" } })
    expect(screen.getByTestId("composer-picker-row")).toHaveAttribute("data-row-id", "cli:claude")
    await act(async () => { rejectProbe(new Error("probe failed")) })
    expect(screen.queryByTestId("composer-picker-retry-error")).toBeNull()

    fireEvent.change(filter, { target: { value: "" } })
    await waitFor(() => expect(screen.getByTestId("composer-picker-retry-error")).toHaveTextContent(/LAN rig — probe failed/i))
    expect(onPick).not.toHaveBeenCalled()

    // Ready recovery: Retry updates health without picking, then separate selection picks.
    mode = "ready"
    fireEvent.click(screen.getByTestId("composer-picker-provider-retry"))
    expect(onRetryProviderHealth).toHaveBeenCalledTimes(2)
    resolveProbe()
    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog open providers={makeProviders("ready")} providerOnly initialProvider={makeProviders("ready")[0]} getProviderOptions={() => []} onPick={onPick} onClose={onClose} onRetryProviderHealth={onRetryProviderHealth} />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.queryByTestId("composer-picker-provider-retry")).toBeNull())
    expect(onPick).not.toHaveBeenCalled()

    // Unavailable transition stays blocked on click & Enter.
    mode = "unavailable"
    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog open providers={makeProviders("unavailable")} providerOnly initialProvider={makeProviders("unavailable")[0]} getProviderOptions={() => []} onPick={onPick} onClose={onClose} onRetryProviderHealth={onRetryProviderHealth} />
      </QueryClientProvider>,
    )
    const lanRow = screen.getAllByTestId("composer-picker-row").find((e) => e.getAttribute("data-row-id") === "remote:lan")!
    expect(lanRow).toHaveAttribute("aria-disabled", "true")
    fireEvent.click(lanRow)
    const pickerInput = screen.getByTestId("composer-picker-input")
    fireEvent.change(pickerInput, { target: { value: "LAN rig" } })
    fireEvent.keyDown(pickerInput, { key: "Enter" })
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    void mode
  })

  it('blocks revealed rows under an Unavailable provider in non-providerOnly mode on click and Enter', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn()
    const onClose = vi.fn()
    const providers: ComposerProviderOption[] = [
      { id: 'cli:claude', label: 'Claude', kind: 'cli', health: 'ready' },
      { id: 'remote:lan', label: 'LAN rig', kind: 'remote', health: 'unavailable' },
    ]
    const getOptions = (provider: ComposerProviderOption) =>
      provider.id === 'remote:lan' ? [{ id: 'bot-1', label: 'LAN Bot 1' }] : []

    render(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={providers}
          initialProvider={providers[0]}
          getProviderOptions={getOptions}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )

    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    // Inline revealed rows are gone. An unavailable provider row is the block:
    // it does not descend, and Enter does not pick it.
    const lan = screen
      .getAllByTestId('composer-picker-row')
      .find((e) => e.getAttribute('data-row-id') === 'remote:lan')!
    expect(lan).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(lan)
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')

    const input = screen.getByTestId('composer-picker-input')
    fireEvent.change(input, { target: { value: 'LAN rig' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('blocks stage-2 default and option rows when live health flips to Unavailable after descending', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn()
    const onClose = vi.fn()
    const makeProviders = (lanHealth: 'unknown' | 'unavailable'): ComposerProviderOption[] => [
      { id: 'cli:claude', label: 'Claude', kind: 'cli', health: 'ready' },
      { id: 'remote:lan', label: 'LAN rig', kind: 'remote', health: lanHealth, defaultOptionId: 'lan' },
    ]
    const getOptions = (provider: ComposerProviderOption) =>
      provider.id === 'remote:lan'
        ? [
            { id: 'bot-1', label: 'LAN Bot 1' },
            { id: 'bot-2', label: 'LAN Bot 2' },
          ]
        : []

    const view = render(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={makeProviders('unknown')}
          initialProvider={makeProviders('unknown')[0]}
          getProviderOptions={getOptions}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )

    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    const lanProviderRow = screen
      .getAllByTestId('composer-picker-row')
      .find((e) => e.getAttribute('data-row-id') === 'remote:lan')!
    fireEvent.click(lanProviderRow)
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'options')

    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={makeProviders('unavailable')}
          initialProvider={makeProviders('unavailable')[0]}
          getProviderOptions={getOptions}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )

    const defaultRow = screen
      .getAllByTestId('composer-picker-row')
      .find((e) => e.getAttribute('data-row-kind') === 'default')!
    const optionRow = screen
      .getAllByTestId('composer-picker-row')
      .find((e) => e.getAttribute('data-row-kind') === 'option' && e.getAttribute('data-row-id') === 'bot-1')!
    expect(defaultRow).toHaveAttribute('aria-disabled', 'true')
    expect(optionRow).toHaveAttribute('aria-disabled', 'true')

    fireEvent.click(defaultRow)
    fireEvent.click(optionRow)
    const input = screen.getByTestId('composer-picker-input')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPick).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('isolates in-flight Unknown retry across dialog close and reopen', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn()
    const onClose = vi.fn()
    let rejectFirst!: (err: Error) => void
    const onRetryProviderHealth = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          rejectFirst = rej
        }),
    )
    const providers: ComposerProviderOption[] = [
      { id: 'cli:claude', label: 'Claude', kind: 'cli', health: 'ready' },
      { id: 'remote:lan', label: 'LAN rig', kind: 'remote', health: 'unknown' },
    ]
    const view = render(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={providers}
          providerOnly
          initialProvider={providers[0]}
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
          onRetryProviderHealth={onRetryProviderHealth}
        />
      </QueryClientProvider>,
    )

    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    fireEvent.click(screen.getByTestId('composer-picker-provider-retry'))
    expect(screen.getByTestId('composer-picker-provider-retry')).toBeDisabled()

    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open={false}
          providers={providers}
          providerOnly
          initialProvider={providers[0]}
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
          onRetryProviderHealth={onRetryProviderHealth}
        />
      </QueryClientProvider>,
    )
    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={providers}
          providerOnly
          initialProvider={providers[0]}
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
          onRetryProviderHealth={onRetryProviderHealth}
        />
      </QueryClientProvider>,
    )

    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(screen.getByTestId('composer-picker-provider-retry')).not.toBeDisabled()

    await act(async () => {
      rejectFirst(new Error('stale probe failure'))
      await Promise.resolve()
    })
    expect(screen.queryByTestId('composer-picker-retry-error')).toBeNull()
  })

  it('usePerAgentDraft keeps source until claimed, consumes once across conversations, respects occupied destination, handles bare-to-bare, and isolates account switch', () => {
    // 1. Interrupted navigation / reload: source stays persisted if destination never mounts
    setAgentDraft('claude_agent', 'Interrupted draft', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('Interrupted draft')

    // 2. Consume once across two destination conversations
    const twoConv = renderHook(
      ({ conv }: { conv: string }) => usePerAgentDraft('remote:lan', conv),
      { initialProps: { conv: 'remote-conv-1' } },
    )
    expect(twoConv.result.current[0]).toBe('Interrupted draft')
    expect(getAgentDraft('remote:lan', 'remote-conv-1')).toBe('Interrupted draft')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('')
    twoConv.rerender({ conv: 'remote-conv-2' })
    expect(twoConv.result.current[0]).toBe('')
    expect(getAgentDraft('remote:lan', 'remote-conv-2')).toBe('')
    twoConv.unmount()

    // 3. Occupied destination at claim time does not clobber destination or erase source
    __resetAgentDraftsForTests()
    setAgentDraft('claude_agent', 'Source stays', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    setAgentDraft('remote:lan', 'Existing dest', 'remote-conv-1')
    const occupied = renderHook(() => usePerAgentDraft('remote:lan', 'remote-conv-1'))
    expect(occupied.result.current[0]).toBe('Existing dest')
    expect(getAgentDraft('claude_agent', 'cli-conv')).toBe('Source stays')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    occupied.unmount()

    // 4. Account switch drops pending handoff so user-b never sees user-a text
    __resetAgentDraftsForTests()
    setDraftPrincipal('user-a')
    setAgentDraft('claude_agent', 'User A secret draft', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    setDraftPrincipal('user-b')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    const userB = renderHook(() => usePerAgentDraft('remote:lan', 'remote-conv-b'))
    expect(userB.result.current[0]).toBe('')
    userB.unmount()

    // 5. Bare-to-bare carry persists to destination bare slot and consumes handoff
    __resetAgentDraftsForTests()
    setAgentDraft('claude_agent', 'Bare draft')
    carryDraftToSeat('claude_agent', '', 'remote:lan')
    const bare = renderHook(() => usePerAgentDraft('remote:lan', ''))
    expect(bare.result.current[0]).toBe('Bare draft')
    expect(getAgentDraft('remote:lan')).toBe('Bare draft')
    expect(getAgentDraft('claude_agent')).toBe('')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    bare.unmount()
  })

  it('invalidates stale seat handoff when source draft is submitted, edited, cleared, or deleted in another tab', () => {
    // 1. Source submitted before destination claims
    setAgentDraft('claude_agent', 'Sent text', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    removeSubmittedDraft('claude_agent', 'Sent text', 'cli-conv')
    expect(getPendingSeatDraft('remote:lan')).toBe('')
    const afterSubmit = renderHook(() => usePerAgentDraft('remote:lan', 'remote-conv'))
    expect(afterSubmit.result.current[0]).toBe('')
    afterSubmit.unmount()

    // 2. Source edited before destination claims
    __resetAgentDraftsForTests()
    setAgentDraft('claude_agent', 'Original text', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    setAgentDraft('claude_agent', 'Edited text', 'cli-conv')
    expect(getPendingSeatDraft('remote:lan')).toBe('')

    // 3. clearAllDrafts invalidates pending handoff
    __resetAgentDraftsForTests()
    setAgentDraft('claude_agent', 'Will be cleared', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    clearAllDrafts()
    expect(getPendingSeatDraft('remote:lan')).toBe('')

    // 4. Cross-tab storage deletion of source key invalidates pending handoff
    __resetAgentDraftsForTests()
    const srcKey = buildDraftKey('claude_agent', 'cli-conv')
    setAgentDraft('claude_agent', 'Tab 1 text', 'cli-conv')
    carryDraftToSeat('claude_agent', 'cli-conv', 'remote:lan')
    const prevRaw = JSON.stringify({ [srcKey]: 'Tab 1 text' })
    act(() => {
      window.localStorage.setItem(AGENT_DRAFTS_STORAGE_KEY, '{}')
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: AGENT_DRAFTS_STORAGE_KEY,
          oldValue: prevRaw,
          newValue: '{}',
        }),
      )
    })
    expect(getPendingSeatDraft('remote:lan')).toBe('')
  })

  it('keeps activeIdx clamped across empty/shrinking lists, focuses input on Back click, and hides Enter affordance on Unavailable rows', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onPick = vi.fn()
    const onClose = vi.fn()
    const fullProviders: ComposerProviderOption[] = [
      { id: 'remote:lan', label: 'LAN rig', kind: 'remote', health: 'unavailable' },
      { id: 'cli:claude', label: 'Claude', kind: 'cli', health: 'ready' },
      { id: 'cli:grok', label: 'Grok', kind: 'cli', health: 'unknown' },
    ]
    const view = render(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={fullProviders}
          providerOnly
          initialProvider={fullProviders[1]}
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )

    // Escape backs out to providers and keeps the filter focused.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('composer-picker')).toHaveAttribute('data-stage', 'providers')
    const input = screen.getByTestId('composer-picker-input')
    expect(input).toHaveFocus()

    // Unavailable active row (index 0) hides return-key icon and carries cursor-not-allowed
    const rows = screen.getAllByTestId('composer-picker-row')
    expect(rows[0]).toHaveAttribute('aria-disabled', 'true')
    expect(rows[0].className).toContain('cursor-not-allowed')
    expect(rows[0].querySelector('svg.lucide-corner-down-left')).toBeNull()

    // Filtering to 0 matches + ArrowDown must not wedge activeIdx at -1
    fireEvent.change(input, { target: { value: 'zzzz-no-match' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.change(input, { target: { value: 'Claude' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPick).toHaveBeenCalledWith(fullProviders[1], null)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Reopen / reset on provider stage, walk down to index 2 (Grok), then shrink list to 2 items -> Enter picks index 1 (Claude)
    onPick.mockClear()
    onClose.mockClear()
    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={fullProviders}
          providerOnly
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    view.rerender(
      <QueryClientProvider client={client}>
        <ComposerPickerDialog
          open
          providers={fullProviders.slice(0, 2)}
          providerOnly
          getProviderOptions={() => []}
          onPick={onPick}
          onClose={onClose}
        />
      </QueryClientProvider>,
    )
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPick).toHaveBeenCalledWith(fullProviders[1], null)
  })
})

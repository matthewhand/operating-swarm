/**
 * Effort on agent config is a live routing binding (REQ-866), not staged config.
 *
 * So the pick travels the path a routing-chip variant pick travels: one
 * `changed: 'effort'` change into `applyCliRoutingChange`, one persisted
 * per-agent dropdown record, one `Effort: … → …` status line. The round trip
 * below is what makes "no second source of truth" checkable rather than
 * asserted — the record written here is the one the routing chip reads back.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NavbarRoutingPicker } from '../../../components/NavbarRoutingPicker'
import { effortBindingForSeat, effortRouteChange } from '../../../lib/routingPath'
import { loadAgentDropdownChoice, saveLocalAgentDropdown } from '../../../lib/agentSettings'
import { useChatRouting } from '../useChatRouting'

vi.mock('../../../lib/cliSessionHop', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/cliSessionHop')>(
    '../../../lib/cliSessionHop',
  )
  return { ...actual, hopCliSession: vi.fn().mockResolvedValue({ status: '' }) }
})

const SEAT_MODELS = [
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high',
  'claude-sonnet-4-6',
]
const BOUND_MODEL = 'gemini-3.8-flash-medium'

function renderRouting() {
  const setSearchParams = vi.fn()
  const setThreads = vi.fn()
  const { result } = renderHook(() =>
    useChatRouting({
      threadKey: 'cli_agent',
      setThreads,
      teamFromUrl: '',
      remoteFromUrl: '',
      selectedBlueprint: 'cli_agent',
      conversationIdRef: { current: null },
      isRemoteAgent: false,
      isRemoteBackedTeam: false,
      isCliAgent: true,
      activeChatAgentId: 'cli_agent',
      currentCli: 'grok',
      activeRemoteId: '',
      dropdownAgentId: 'cli_agent',
      setSearchParams,
      addToast: vi.fn(),
    }),
  )
  return { result, setSearchParams, setThreads }
}

function statusLines(setThreads: ReturnType<typeof vi.fn>): string[] {
  if (setThreads.mock.calls.length === 0) return []
  const updater = setThreads.mock.calls[0][0] as (
    prev: Record<string, { text: string }[]>,
  ) => Record<string, { text: string }[]>
  return updater({}).cli_agent.map((message) => message.text)
}

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('effort pick round trip (REQ-866)', () => {
  it('writes the sibling model id and the effort, and says so in the transcript', () => {
    saveLocalAgentDropdown('cli_agent', { cli: 'grok', model: BOUND_MODEL, effort: 'medium' })
    const binding = effortBindingForSeat(SEAT_MODELS, BOUND_MODEL, 'medium')!
    const { result, setSearchParams, setThreads } = renderRouting()

    act(() => {
      result.current.applyCliRoutingChange(
        effortRouteChange({ agent: 'grok', binding, effort: 'high', boundModel: BOUND_MODEL }),
      )
    })

    // The persisted record is what the routing chip re-reads as preferredEffort,
    // so the model slot must carry the composed sibling id, not the base.
    expect(loadAgentDropdownChoice('cli_agent')).toMatchObject({
      model: 'gemini-3.8-flash-high',
      effort: 'high',
    })
    const updater = setSearchParams.mock.calls[0][0] as (prev: URLSearchParams) => URLSearchParams
    expect(updater(new URLSearchParams()).get('model')).toBe('gemini-3.8-flash-high')
    expect(statusLines(setThreads)).toEqual(['Effort: medium → high'])
  })

  it('reads back on the routing chip, so config and chip report one effort', () => {
    saveLocalAgentDropdown('cli_agent', { cli: 'grok', model: BOUND_MODEL, effort: 'medium' })
    const binding = effortBindingForSeat(SEAT_MODELS, BOUND_MODEL, 'medium')!
    const { result } = renderRouting()
    act(() => {
      result.current.applyCliRoutingChange(
        effortRouteChange({ agent: 'grok', binding, effort: 'high', boundModel: BOUND_MODEL }),
      )
    })

    const remembered = loadAgentDropdownChoice('cli_agent')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <NavbarRoutingPicker
          seatKind="cli"
          aria-label="CLI"
          agents={[{ id: 'grok', label: 'grok', kind: 'cli' }]}
          selectedAgent="grok"
          models={SEAT_MODELS}
          selectedModel={remembered.model ?? ''}
          preferredEffort={remembered.effort}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    )

    // The chip's full path carries the effort the config control just pinned.
    expect(screen.getByTestId('routing-pill-agent')).toHaveAttribute(
      'data-value',
      'gemini-3.8-flash / grok / high',
    )
  })

  it('records no status line when the effort did not actually change', () => {
    saveLocalAgentDropdown('cli_agent', { cli: 'grok', model: BOUND_MODEL, effort: 'high' })
    const binding = effortBindingForSeat(SEAT_MODELS, BOUND_MODEL, 'high')!
    const { result, setThreads } = renderRouting()
    act(() => {
      result.current.applyCliRoutingChange(
        effortRouteChange({ agent: 'grok', binding, effort: 'high', boundModel: BOUND_MODEL }),
      )
    })
    expect(statusLines(setThreads)).toEqual([])
  })
})
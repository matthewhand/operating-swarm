/**
 * #1324 — a hop that reports capability loss must toast a warning and
 * still land the switch (never block).
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useChatRouting } from '../useChatRouting'
import type { RoutingPathChange } from '../../../components/NavbarRoutingPicker'

const hopCliSession = vi.fn()

vi.mock('../../../lib/cliSessionHop', async (importOriginal) => ({
  // The seat-id helper is pure; only the network-facing hop is faked.
  railCliAgentId: (await importOriginal<typeof import('../../../lib/cliSessionHop')>()).railCliAgentId,
  crossKindHopForReconfigure: vi.fn(),
  hopCliSession: (...args: unknown[]) => hopCliSession(...args),
}))

afterEach(() => {
  hopCliSession.mockReset()
})

function agentChange(agent: string, previousAgent: string): RoutingPathChange {
  return {
    changed: 'agent',
    agent,
    model: '',
    modelBase: '',
    effort: null,
    previous: { agent: previousAgent, model: '', modelBase: '', effort: null },
  }
}

describe('#1324 useChatRouting engine-switch warning toast', () => {
  it('toasts capability_warning without blocking the hop status line', async () => {
    hopCliSession.mockResolvedValue({
      status: 'Started a new claude session (grok → claude). Carried summary context (12 tokens). Switching from grok to claude loses session list.',
      capability_warning: 'Switching from grok to claude loses session list.',
    })
    const addToast = vi.fn()
    const setThreads = vi.fn()
    const { result } = renderHook(() =>
      useChatRouting({
        threadKey: 'cli_agent',
        setThreads,
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: 'cli_agent',
        conversationIdRef: { current: 'thread-1' },
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: 'cli_agent',
        currentCli: 'grok',
        activeRemoteId: '',
        dropdownAgentId: 'cli_agent',
        setSearchParams: vi.fn(),
        addToast,
      }),
    )

    act(() => {
      result.current.applyCliRoutingChange(agentChange('claude', 'grok'))
    })

    await vi.waitFor(() => {
      expect(addToast).toHaveBeenCalledWith({
        type: 'warning',
        title: 'Engine switch',
        message: 'Switching from grok to claude loses session list.',
      })
    })
    expect(setThreads).toHaveBeenCalled()
  })

  it('does not toast when the hop reports no capability loss', async () => {
    hopCliSession.mockResolvedValue({
      status: 'Started a new agy session (grok → agy). Carried summary context (12 tokens).',
      capability_warning: null,
    })
    const addToast = vi.fn()
    const { result } = renderHook(() =>
      useChatRouting({
        threadKey: 'cli_agent',
        setThreads: vi.fn(),
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: 'cli_agent',
        conversationIdRef: { current: 'thread-1' },
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: 'cli_agent',
        currentCli: 'grok',
        activeRemoteId: '',
        dropdownAgentId: 'cli_agent',
        setSearchParams: vi.fn(),
        addToast,
      }),
    )

    act(() => {
      result.current.applyCliRoutingChange(agentChange('agy', 'grok'))
    })

    await vi.waitFor(() => expect(hopCliSession).toHaveBeenCalled())
    expect(addToast).not.toHaveBeenCalled()
  })

  it('toasts an acknowledged loss before the hop runs, and does not toast twice', async () => {
    const order: string[] = []
    hopCliSession.mockImplementation(() => {
      order.push('hop')
      return Promise.resolve({
        status: 'Started a new claude session (grok → claude). Switching from grok to claude loses session list.',
        capability_warning: 'Switching from grok to claude loses session list.',
      })
    })
    const addToast = vi.fn(() => {
      order.push('toast')
    })
    const setSearchParams = vi.fn()
    const { result } = renderHook(() =>
      useChatRouting({
        threadKey: 'cli_agent',
        setThreads: vi.fn(),
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: 'cli_agent',
        conversationIdRef: { current: 'thread-1' },
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: 'cli_agent',
        currentCli: 'grok',
        activeRemoteId: '',
        dropdownAgentId: 'cli_agent',
        setSearchParams,
        addToast,
      }),
    )

    act(() => {
      result.current.applyCliRoutingChange({
        ...agentChange('claude', 'grok'),
        capabilityWarning: 'Switching from grok to claude loses session list.',
      })
    })

    await vi.waitFor(() => expect(hopCliSession).toHaveBeenCalled())
    expect(order[0]).toBe('toast')
    expect(order.filter((step) => step === 'toast')).toEqual(['toast'])
    expect(setSearchParams).toHaveBeenCalled()
    expect(addToast).toHaveBeenCalledTimes(1)

    addToast.mockClear()
    act(() => {
      result.current.applyCliRoutingChange({
        ...agentChange('claude', 'grok'),
        capabilityWarning: 'Switching from grok to claude loses session list.',
      })
    })
    await vi.waitFor(() => expect(hopCliSession).toHaveBeenCalledTimes(2))
    expect(addToast).toHaveBeenCalledTimes(1)
  })
})


describe('AGY project engine switches', () => {
  const seat = 'project-agy'
  const cid = 'seeded-project-conversation'

  function setup() {
    const conversationIdRef = { current: cid }
    const setThreads = vi.fn()
    const setSearchParams = vi.fn()
    const addToast = vi.fn()
    const view = renderHook<ReturnType<typeof useChatRouting>, { activeSeat: string; cliFromUrl?: string }>(
      ({ activeSeat, cliFromUrl }) => useChatRouting({
        threadKey: cid,
        setThreads,
        teamFromUrl: '',
        remoteFromUrl: '',
        selectedBlueprint: activeSeat,
        conversationIdRef,
        isRemoteAgent: false,
        isRemoteBackedTeam: false,
        isCliAgent: true,
        activeChatAgentId: activeSeat,
        currentCli: cliFromUrl || 'agy',
        cliFromUrl,
        activeRemoteId: '',
        dropdownAgentId: activeSeat,
        setSearchParams,
        addToast,
      }),
      { initialProps: { activeSeat: seat } },
    )
    return { ...view, setThreads, setSearchParams, addToast }
  }

  it('waits for the hop and changes only CLI routing on the seeded project', async () => {
    hopCliSession.mockResolvedValue({ status: '' })
    const view = setup()
    await act(async () => {
      view.result.current.applyCliRoutingChange({
        ...agentChange('codex', 'agy'),
        model: 'gpt-model',
      })
      view.result.current.applyCliRoutingChange(agentChange('claude', 'agy'))
      expect(view.setSearchParams).not.toHaveBeenCalled()
      expect(view.result.current.isProjectCliHopPending()).toBe(true)
      expect(hopCliSession).toHaveBeenCalledTimes(1)
    })

    expect(hopCliSession).toHaveBeenCalledWith({
      agentId: seat,
      conversationId: cid,
      kind: 'cli',
      fromCli: 'agy',
      toCli: 'codex',
      credential: 'session',
    })
    expect(view.setSearchParams).toHaveBeenCalledTimes(1)
    const [update, options] = view.setSearchParams.mock.calls[0]
    const current = new URLSearchParams({ blueprint: seat, session: cid, cli: 'agy', model: 'older' })
    expect(Object.fromEntries(update(current))).toEqual({
      blueprint: seat, session: cid, cli: 'codex', model: 'gpt-model',
    })
    expect(options).toEqual({ replace: true })
    expect(view.result.current.isProjectCliHopPending()).toBe(true)
    view.rerender({ activeSeat: seat, cliFromUrl: 'codex' })
    expect(view.result.current.isProjectCliHopPending()).toBe(false)
  })

  it('keeps current routing when the server rejects a project hop', async () => {
    hopCliSession.mockRejectedValue(new Error('Project folder unavailable'))
    const view = setup()
    await act(async () => view.result.current.applyCliRoutingChange(agentChange('codex', 'agy')))
    expect(view.result.current.isProjectCliHopPending()).toBe(false)
    expect(view.setSearchParams).not.toHaveBeenCalled()
    expect(view.addToast).toHaveBeenCalledWith({
      type: 'error', title: 'Could not hop CLI session', message: 'Project folder unavailable',
    })
  })

  it('ignores a hop completion after leaving and reopening the same project', async () => {
    let resolveHop!: (hop: { status: string }) => void
    hopCliSession.mockReturnValue(new Promise((resolve) => { resolveHop = resolve }))
    const view = setup()
    act(() => view.result.current.applyCliRoutingChange(agentChange('codex', 'agy')))
    view.rerender({ activeSeat: 'other-agy' })
    view.rerender({ activeSeat: seat })
    act(() => view.result.current.applyCliRoutingChange(agentChange('claude', 'agy')))
    await act(async () => resolveHop({ status: 'Prepared' }))
    expect(hopCliSession).toHaveBeenCalledTimes(1)
    expect(view.setSearchParams).not.toHaveBeenCalled()
    expect(view.setThreads).not.toHaveBeenCalled()
  })

  it('ignores a hop completion after unmount', async () => {
    let resolveHop!: (hop: { status: string }) => void
    hopCliSession.mockReturnValue(new Promise((resolve) => { resolveHop = resolve }))
    const view = setup()
    act(() => view.result.current.applyCliRoutingChange(agentChange('codex', 'agy')))
    view.unmount()
    await act(async () => resolveHop({ status: 'Prepared' }))
    expect(view.setSearchParams).not.toHaveBeenCalled()
    expect(view.setThreads).not.toHaveBeenCalled()
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  crossKindHopForReconfigure,
  formatContextCarriedStatus,
  hopContinueTargets,
  hopCliSession,
  isContextCarriedStatus,
  reconfigureHopForSeat,
  reconfigureHopIsIdentity,
} from '../cliSessionHop'
import { DEFAULT_HOP_MODE, loadHopPrefs, saveHopPrefs } from '../sessionHopPrefs'

describe('cliSessionHop', () => {
  afterEach(() => {
    window.localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('formats a carried-context line distinct from the dropdown-change chrome', () => {
    const line = formatContextCarriedStatus('grok', 'agy', 'summary', 847)
    expect(line).toBe(
      'Started a new agy session (grok → agy). Carried summary context (847 tokens).',
    )
    expect(isContextCarriedStatus(line)).toBe(true)
    expect(isContextCarriedStatus('CLI: grok → agy')).toBe(false)
  })

  it('lists continue-on targets without the current CLI', () => {
    expect(hopContinueTargets('grok', ['grok', 'agy', 'opencode'])).toEqual(['agy', 'opencode'])
  })

  it('posts hop with prefs and no secret-shaped payload', async () => {
    saveHopPrefs({ mode: 'summary', tokenBudget: 4000 })
    const hopPayload = {
      object: 'cli_session_hop',
      agent_id: 'cli_agent',
      conversation_id: 'thread-1',
      from_cli: 'grok',
      to_cli: 'agy',
      kind: 'cli',
      cli_session_id: null,
      mode: 'summary',
      tokens: 12,
      token_budget: 4000,
      omitted: ['secrets', 'tool_noise'],
      empty: false,
      status:
        'Started a new agy session (grok → agy). Carried summary context (12 tokens).',
      export_warning: null,
      import: 'swarm',
      injection: { text: 'seed', mode: 'summary', tokens: 12, empty: false },
    }
    // A-132 — the hop reads this person's preference from the shared `UserPreference`
    // row first, so the mocked transport has to answer *two* endpoints. Returning the
    // hop payload for the preferences GET as well is what made this fail first: the
    // assertion was reading `calls[0]`, which is now the preferences read, and calling
    // a missing `from_cli` a broken hop. The hop POST is found by URL from here on, so
    // the assertion keeps saying what it was written to say.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(typeof input === 'string' ? input : ((input as Request).url ?? input))
      const body = url.includes('/v1/preferences/')
        ? { object: 'user_preferences', principal: 'p', guest: false, empty: true, values: {} }
        : hopPayload
      return { ok: true, status: 200, json: async () => body } as unknown as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await hopCliSession({
      agentId: 'cli_agent',
      fromCli: 'grok',
      toCli: 'agy',
      conversationId: 'thread-1',
    })
    expect(result.cli_session_id).toBeNull()
    expect(result.status).toContain('Carried summary context')
    const hopCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/v1/cli-sessions/hop/'),
    )
    expect(hopCall, 'the hop POST is not in the mocked calls at all').toBeTruthy()
    const init = hopCall?.[1] as RequestInit
    const body = JSON.parse(String(init.body || '{}'))
    expect(body.from_cli).toBe('grok')
    expect(body.to_cli).toBe('agy')
    expect(body.mode).toBe(DEFAULT_HOP_MODE)
    expect(JSON.stringify(body)).not.toMatch(/sk-[A-Za-z0-9]/)
  })
})

describe('sessionHopPrefs', () => {
  afterEach(() => {
    window.localStorage.clear()
  })

  it('defaults to summary and persists full', () => {
    expect(loadHopPrefs()).toEqual({ mode: 'summary', tokenBudget: 4000 })
    saveHopPrefs({ mode: 'full', tokenBudget: 8000 })
    expect(loadHopPrefs()).toEqual({ mode: 'full', tokenBudget: 8000 })
  })
})

describe('#1436 reconfigureHopForSeat', () => {
  it('keeps a remote seat on remote instead of hardcoding api', () => {
    const spec = reconfigureHopForSeat({
      seatKind: 'remote',
      seatId: 'remote:herdr',
      conversationId: 'thread-1',
      profile: 'claude-work',
      currentRemoteId: 'herdr',
    })
    expect(spec.toKind).toBe('remote')
    expect(reconfigureHopIsIdentity(spec)).toBe(false)
    expect(spec.toAgent).toBe('remote:herdr')
    expect(spec.toCli).toBe('remote:herdr')
    expect(spec.toLabel).toBe('claude-work')
    expect(spec.fromLabel).toBe('herdr')
  })

  it('keeps a CLI seat keyed by the current CLI', () => {
    const spec = reconfigureHopForSeat({
      seatKind: 'cli',
      seatId: 'cli_agent',
      conversationId: 'thread-1',
      profile: 'claude-work',
      currentCli: 'grok',
    })
    expect(spec.toKind).toBe('cli')
    expect(spec.toCli).toBe('grok')
    expect(spec.toAgent).toBe('grok')
    expect(spec.toLabel).toBe('claude-work')
    // Profile is a banner label. Both ends are the current CLI, which
    // hop_backend rejects — the caller must not POST this hop.
    expect(spec.fromCli).toBe('grok')
    expect(reconfigureHopIsIdentity(spec)).toBe(true)
  })

  it('still keys an API seat by the seat record', () => {
    const spec = reconfigureHopForSeat({
      seatKind: 'api',
      seatId: 'support',
      conversationId: 'thread-1',
      profile: 'auxiliary',
    })
    expect(spec.toKind).toBe('api')
    expect(spec.toAgent).toBe('support')
    expect(spec.toCli).toBe('support')
  })
})

describe('#900 crossKindHopForReconfigure', () => {
  it('keys api destinations by the seat record id (consumer match)', () => {
    const spec = crossKindHopForReconfigure({
      seatId: 'support',
      conversationId: 'thread-1',
      fromCli: 'grok',
      toCli: 'auxiliary',
      toKind: 'api',
      toBackendId: 'auxiliary',
    })
    expect(spec.agentId).toBe('support')
    expect(spec.toCli).toBe('support')
    expect(spec.toAgent).toBe('support')
    expect(spec.toKind).toBe('api')
    expect(spec.toLabel).toBe('auxiliary')
    expect(spec.fromLabel).toBe('grok')
    expect(spec.conversationId).toBe('thread-1')
  })

  it('keys cli destinations by the adapter name (prepare_cli_turn match)', () => {
    const spec = crossKindHopForReconfigure({
      seatId: 'support',
      conversationId: '',
      fromCli: 'api',
      toCli: 'agy',
      toKind: 'cli',
      toBackendId: 'agy',
    })
    expect(spec.toCli).toBe('agy')
    expect(spec.toAgent).toBe('agy')
  })

  it('falls back to the cli_agent seat id when the seat is empty', () => {
    const spec = crossKindHopForReconfigure({
      seatId: '',
      conversationId: '',
      fromCli: '',
      toCli: 'auxiliary',
      toKind: 'api',
      toBackendId: 'auxiliary',
    })
    expect(spec.agentId).toBe('cli_agent')
    expect(spec.fromCli).toBe('prior')
  })
})

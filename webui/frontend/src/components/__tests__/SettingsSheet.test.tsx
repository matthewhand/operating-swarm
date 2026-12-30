import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsSheet, { settingsDetailFromQuery, type SettingsSection } from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import {
  BUMP_COMPLETED_KEY,
  BUMP_SCOPE_KEY,
  HOSTNAME_OVERRIDE_KEY,
  RETENTION_MODE_KEY,
  SETTINGS_LAYOUT_KEY,
} from '../../lib/settingsPrefs'
import { HOSTNAME_CHANGED_EVENT } from '../../lib/hostname'
import { OPEN_CALENDAR_EVENT, OPEN_PLUGINS_EVENT } from '../../lib/chromeOverlay'
import { OPEN_TEAM_COMPOSER_EVENT } from '../teamComposerKernel'

function renderSheet({
  isOpen = true,
  blueprintId,
  initialSection,
  definitionKind,
  definitionId,
  initialSurface = 'operator',
  initialOpenNavigation = false,
}: {
  isOpen?: boolean
  blueprintId?: string
  initialSection?: SettingsSection
  definitionKind?: 'role' | 'blueprint' | 'team'
  definitionId?: string
  initialSurface?: 'simple' | 'operator'
  initialOpenNavigation?: boolean
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const onClose = vi.fn()
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet
          isOpen={isOpen}
          onClose={onClose}
          blueprintId={blueprintId}
          initialSection={initialSection}
          definitionKind={definitionKind}
          definitionId={definitionId}
          initialSurface={initialSurface}
          initialOpenNavigation={initialOpenNavigation}
        />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { ...view, onClose, client }
}

describe('settingsDetailFromQuery (#254)', () => {
  it('maps the Django dump banner and named sections onto the SPA sheet', () => {
    expect(settingsDetailFromQuery(null)).toBeNull()
    expect(settingsDetailFromQuery('')).toBeNull()
    expect(settingsDetailFromQuery('true')).toEqual({})
    expect(settingsDetailFromQuery('1')).toEqual({})
    expect(settingsDetailFromQuery('cli-agents')).toEqual({ section: 'cli-agents' })
    expect(settingsDetailFromQuery('llm-profiles')).toEqual({ section: 'llm-profiles' })
    expect(settingsDetailFromQuery('not-a-section')).toEqual({})
  })
})

describe('SettingsSheet', () => {
  afterEach(() => {
    localStorage.removeItem(HOSTNAME_OVERRIDE_KEY)
    localStorage.removeItem(RETENTION_MODE_KEY)
    localStorage.removeItem(BUMP_COMPLETED_KEY)
    localStorage.removeItem(BUMP_SCOPE_KEY)
    localStorage.removeItem(SETTINGS_LAYOUT_KEY)
    localStorage.removeItem('swarm_theme')
    localStorage.removeItem('swarm_theme_navbar')
    localStorage.removeItem('swarm_mcp_servers')
    vi.unstubAllGlobals()
  })

  it('opens as a centered DaisyUI dialog with menu sections', () => {
    renderSheet()
    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(dialog).toHaveClass('modal')
    expect(dialog).not.toHaveClass('modal-end')
    expect(dialog).not.toHaveClass('modal-start')
    expect(dialog).not.toHaveClass('drawer')
    expect(dialog.className).not.toMatch(/btn-group/)
    expect(screen.getByText('Operating Swarm')).toBeInTheDocument()

    const remotesToggle = screen.getByRole('button', { name: 'Remote agents' })
    expect(remotesToggle).not.toHaveClass('menu-dropdown-toggle')
    expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Definition' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Blueprints' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Hermes' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'OMB' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rakazo' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retention' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hostname' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model providers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'MCP servers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'CLI agents' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Roles' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rail' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Image generation' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Speech' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'System' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plugins' })).toBeInTheDocument()
    expect(screen.getByText('Operating Swarm')).toBeInTheDocument()
    expect(screen.queryByText('Open Swarm')).not.toBeInTheDocument()
  })

  it('defaults the rail bump toggle on and persists off', () => {
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Rail' }))
    const toggle = screen.getByRole('checkbox', { name: 'Bump completed agents to top' })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(localStorage.getItem(BUMP_COMPLETED_KEY)).toBe('0')
  })

  it('#552: the bump scope is a sub-toggle, default Only Unassigned, hidden when the bump is off', () => {
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Rail' }))

    expect(screen.getByTestId('bump-completed-scope')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Only Unassigned' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'All sections' })).not.toBeChecked()

    fireEvent.click(screen.getByRole('radio', { name: 'All sections' }))
    expect(screen.getByRole('radio', { name: 'All sections' })).toBeChecked()
    expect(localStorage.getItem(BUMP_SCOPE_KEY)).toBe('all')

    // Subordinate to the master toggle — not a second switch.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bump completed agents to top' }))
    expect(screen.queryByTestId('bump-completed-scope')).not.toBeInTheDocument()
  })

  it('adds a local MCP server from Plugins without storing secrets', async () => {
    const servers: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/v1/mcp-plugins/') && method === 'POST' && !url.includes('discover')) {
          const body = JSON.parse(String(init?.body || '{}'))
          servers.push({
            name: String(body.name || '')
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-'),
            label: body.name,
            kind: body.kind,
            enabled: true,
            command: body.command || '',
            args: body.args || [],
            url: '',
            env: {},
            headers: {},
            provides: body.provides || [],
            note: body.note || '',
            tools: [],
          })
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'mcp_plugins', scope: 'global_servers_per_chat_tools', servers }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'mcp_plugins', scope: 'global_servers_per_chat_tools', servers }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    expect(screen.getByTestId('os-plugins-settings')).toHaveTextContent(/never paste a token/i)
    fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
    expect(await screen.findByRole('list', { name: 'Configured MCP servers' })).toHaveTextContent('Fetch')
    expect(localStorage.getItem('swarm_mcp_servers') || '').not.toMatch(/api[_-]?key|token|secret/i)
  })

  it('shows remotes empty state and honest server link for retention', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          kinds: [
            { id: 'hermes', label: 'Hermes' },
            { id: 'omb', label: 'OpenMousBot' },
            { id: 'rakazo', label: 'Rakazo' },
            { id: 'swarm', label: 'Swarm' },
          ],
          configured: [],
          data: [],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))
    expect(await screen.findByRole('button', { name: /Add remote/i })).toBeInTheDocument()
    expect(screen.getByText(/No remotes configured/i)).toBeInTheDocument()
    // #573: kinds are not enumerated on the page — they live behind Add remote.
    expect(screen.queryByTestId('remotes-kind-popup')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('remotes-add-button'))
    expect(await screen.findByTestId('remotes-kind-popup')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'OMB' })).not.toBeInTheDocument()
    expect(screen.queryByText(/\bOMB\b/)).not.toBeInTheDocument()

    // #573: swarm is chosen in the popup (already open from above); the form
    // then shows its nested-swarm copy.
    fireEvent.click(screen.getByTestId('remote-kind-swarm'))
    expect(screen.getByText(/do not add this instance as its own remote/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retention' }))
    expect(screen.getByRole('heading', { name: 'Retention' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save retention' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Server retention dashboard/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('settings-retention-pane')).toBeInTheDocument()
  })

  it('LLM profiles shows the empty-models copy when /v1/llm-profiles/ returns none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [],
          default_llm_profile: '',
          default_is_auto: true,
          override_per_task: false,
          task_llm_profiles: {},
          auto_picks: {},
          warnings: [],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByRole('heading', { name: 'Connections and model catalogues' })).toBeInTheDocument()
    expect(await screen.findByText(/No connected models yet/i)).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'No models connected' })).toBeInTheDocument()
  })

  it('LLM profiles shows the operator fallback when /v1/llm-profiles/ errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ error: 'down' }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(
      await screen.findByText(/Could not load configured profiles/i, undefined, { timeout: 4000 }),
    ).toBeInTheDocument()
  })

  it('opens Roles without unmounting the settings sheet when /v1/roles/ is malformed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/roles')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'list',
              data: [{ id: 'support', name: 'Support', description: 'Helper' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [] }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
    expect(await screen.findByTestId('settings-roles-pane')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { hidden: true })).toHaveClass('modal-open')
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument()
  })

  it('renders Add LLM profile as an opaque overlay with collapsed advanced fields (#115)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo) => {
        const url = String(input)
        if (url.includes('/v1/llm-profiles/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'llm_profiles',
              default_llm_profile: 'test-model',
              override_per_task: false,
              task_llm_profiles: {},
              profiles: [{ id: 'test-model', source: 'llm', owned_by: 'openai', model: 'gpt-4o' }],
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', data: [] }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    const addBtn = await screen.findByRole('button', { name: 'Add LLM profile' })
    expect(addBtn).toBeInTheDocument()
    fireEvent.click(addBtn)

    const overlay = await screen.findByTestId('llm-profile-add-overlay')
    expect(overlay).toBeInTheDocument()
    expect(overlay.className).toContain('bg-base-100')
    expect(overlay.className).toContain('border-base-300')
    expect(overlay.className).toContain('shadow-xl')

    // #1829 renamed the disclosure "Technical details"; the assertion below is
    // unchanged and is the point of the test — it is closed on open.
    const advBtn = screen.getByTestId('llm-profile-technical-details-toggle')
    expect(advBtn).toHaveTextContent('Technical details')
    expect(advBtn).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('llm-profile-add-advanced')).not.toBeInTheDocument()

    fireEvent.click(advBtn)
    expect(advBtn).toHaveAttribute('aria-expanded', 'true')
    const advancedPane = await screen.findByTestId('llm-profile-add-advanced')
    expect(advancedPane).toBeInTheDocument()
    expect(screen.getByPlaceholderText('0.2')).toBeInTheDocument() // temperature
    expect(screen.getByPlaceholderText('4096')).toBeInTheDocument() // max tokens
    expect(screen.getByPlaceholderText('60')).toBeInTheDocument() // timeout
  })

  it('adds an OpenMousBot remote then lists it in Settings and the dropdown', async () => {
    const configured: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        // Only the create call is the subject here. #453 added a target list on
        // pane mount, which POSTs to /v1/remotes/<id>/operate/ once a remote is
        // added — treating that as a create would push a duplicate entry.
        if (url.includes('/v1/remotes/') && !url.includes('/operate/') && method === 'POST') {
          const body = JSON.parse(String(init?.body || '{}')) as { kind?: string }
          const created = {
            id: body.kind || 'omb',
            kind: body.kind || 'omb',
            label: body.kind === 'omb' ? 'OpenMousBot' : body.kind,
            title: 'OpenMousBot',
            host_label: '',
            base_url: 'http://127.0.0.1:8802',
            source: 'config',
          }
          configured.push(created)
          return { ok: true, status: 201, json: async () => created } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            kinds: [
              { id: 'hermes', label: 'Hermes' },
              { id: 'omb', label: 'OpenMousBot' },
              { id: 'rakazo', label: 'Rakazo' },
            ],
            configured,
            data: [],
          }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))
    // #573: Add remote opens the kind picker; pick OpenMousBot there.
    fireEvent.click(await screen.findByTestId('remotes-add-button'))
    const kindPopup = screen.getByTestId('remotes-kind-popup')
    expect(kindPopup).toBeInTheDocument()
    fireEvent.click(within(kindPopup).getByTestId('remote-kind-omb'))
    fireEvent.change(screen.getByRole('textbox', { name: 'URL' }), {
      target: { value: 'http://127.0.0.1:8802' },
    })
    fireEvent.submit(screen.getByLabelText('Add remote form'))

    const rows = await screen.findByRole('list', { name: 'Configured remotes' })
    expect(within(rows).getByText('OpenMousBot')).toBeInTheDocument()
    expect(within(rows).getByText('http://127.0.0.1:8802')).toBeInTheDocument()
    const remoteSelect = screen.getByRole('combobox', { name: 'Remote' })
    expect(within(remoteSelect).getByRole('option', { name: 'OpenMousBot' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'OMB' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'OMB' })).not.toBeInTheDocument()
  })

  it('health, list bots, and send on an added OpenMousBot remote', async () => {
    const configured: Array<Record<string, unknown>> = [
      {
        id: 'omb',
        kind: 'omb',
        label: 'OpenMousBot',
        title: 'OpenMousBot',
        host_label: '',
        base_url: 'http://127.0.0.1:8802',
        source: 'config',
        api_key_env: 'OMB_API_KEY',
      },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/health/') && method === 'POST') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              remote: 'omb',
              ok: true,
              state: 'UP',
              detail: 'OpenMousBot /api/health',
            }),
          } as Response
        }
        if (url.includes('/operate/') && method === 'POST') {
          const body = JSON.parse(String(init?.body || '{}')) as { op?: string }
          if (body.op === 'send') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                remote: 'omb',
                op: 'send',
                ok: true,
                detail: 'started OpenMousBot turn',
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              remote: 'omb',
              op: 'list',
              ok: true,
              detail: 'OpenMousBot listed 1 bot(s)',
              data: { bots: [{ id: 'bot-9', name: 'alpha' }] },
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            kinds: [{ id: 'omb', label: 'OpenMousBot' }],
            configured,
            data: configured,
          }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))
    expect(await screen.findByRole('heading', { name: 'OpenMousBot' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'OMB' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }))
    expect(await screen.findByText('Connection UP')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'List bots' }))
    fireEvent.click(await screen.findByRole('button', { name: /^alpha$/i }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Test message' }), {
      target: { value: 'hello' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send test message' }))
    expect(await screen.findByText(/started OpenMousBot turn/)).toBeInTheDocument()
    expect(screen.queryByText(/\bOMB\b/)).not.toBeInTheDocument()
  })

  // #572: every settings section must contribute searchable text, so a new
  // section cannot arrive unsearchable.
  it('every settings section declares searchable content (#572)', async () => {
    const { SETTINGS_SECTIONS, SETTINGS_SEARCH_CONTENT } = await import('../SettingsSheet')
    for (const section of SETTINGS_SECTIONS) {
      const texts = SETTINGS_SEARCH_CONTENT[section]
      expect(texts, `section ${section} has a content index`).toBeTruthy()
      expect(
        texts.length,
        `section ${section} contributes searchable text`,
      ).toBeGreaterThan(0)
      for (const text of texts) {
        expect(text.trim(), `section ${section} entry is not blank`).not.toBe('')
      }
    }
  })

  // #572 acceptance: an exact control label visible only inside a settings
  // page finds its section — previously it returned nothing.
  it('search finds a control by its own visible name inside a page (#572)', async () => {
    const { SETTINGS_SEARCH_CONTENT } = await import('../SettingsSheet')
    // 'Override per task' renders only inside the LLM profiles pane.
    expect(SETTINGS_SEARCH_CONTENT['llm-profiles']).toContain('Override per task')
    // And the nav predicate agrees — render and search.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [] }),
    } as Response))
    renderSheet()
    const search = screen.getByLabelText('Search settings')
    fireEvent.change(search, { target: { value: 'Override per task' } })
    // #2193 — the rail is filtered by the *debounced* value, so the assertion has
    // to wait for the debounce rather than read the DOM in the same tick. The
    // point of the debounce is precisely that this query is not yet applied, so
    // the wait is the property being asserted, not test flake.
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Retention' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Model providers' })).toBeInTheDocument()
  })

  // #2193 — the debounce itself, and the auto-select it feeds.
  it('filters on a debounce and then selects the first surviving section (#2193)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [] }),
    } as Response))
    renderSheet()
    const search = screen.getByLabelText('Search settings')
    // Start on Retention, which the next query filters out.
    expect(screen.getByRole('heading', { name: 'Retention settings' })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'seat doctor' } })
    // Still Retention immediately after the keystroke: the rail has not been
    // re-filtered yet, which is the debounce doing its job.
    expect(screen.getByRole('heading', { name: 'Retention settings' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Seat doctor settings' })).toBeInTheDocument()
    })
    // And the parameter was not thrown away on the way: the live one is the
    // keyword-searched section, so the pane followed the surviving set.
    expect(screen.getByRole('button', { name: 'Seat doctor' })).toHaveClass('menu-active')
  })

  // #2193 — a query that matches nothing must NOT select anything. The
  // zero-results state #2078 added is the real empty state, and an auto-select
  // that papered over it with an arbitrary pane would be worse than no
  // auto-select at all.
  it('leaves the section alone when a search matches nothing (#2193)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: 'list', data: [] }),
    } as Response))
    renderSheet()
    const search = screen.getByLabelText('Search settings')
    fireEvent.change(search, { target: { value: 'zzzz-no-such-section' } })
    await waitFor(() => {
      expect(screen.getByTestId('settings-nav-empty')).toBeInTheDocument()
    })
    expect(screen.getByRole('heading', { name: 'Retention settings' })).toBeInTheDocument()
  })

  it('backend audit renders server evidence and ignores browser route hints', async () => {
    const legacyKey = 'swarm_backend_audit'
    window.localStorage.setItem(legacyKey, JSON.stringify([
      { agentId: 'browser-only', agentName: 'Browser only', kind: 'api', backend: 'default' },
    ]))
    const request = vi.fn(async (input: RequestInfo | URL) => ({
      ok: true,
      status: 200,
      json: async () => String(input) === '/v1/chat/backend-audit/' ? { rows: [
        { id: '1', source: 'durable_job', seat: 'api_agent', status: 'failed',
          requested_provider: 'api-router', at: '2026-01-01T10:00:00Z' },
        { id: '2', source: 'assistant_turn', seat: 'cli_agent', status: 'completed',
          actual_provider: 'codex', at: '2026-01-01T09:00:00Z' },
      ] } : { object: 'list', data: [] },
    } as Response))
    vi.stubGlobal('fetch', request)
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Backend audit' }))

    const rows = await screen.findAllByTestId('backend-audit-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Requestedapi-router')
    expect(rows[0]).toHaveTextContent('Failed')
    expect(rows[0]).toHaveTextContent('Unknown')
    expect(rows[1]).toHaveTextContent('codex')
    expect(screen.queryByText('Browser only')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path === '/v1/chat/backend-audit/')).toHaveLength(2))
    expect(window.localStorage.getItem(legacyKey)).not.toBeNull()
  })

  it('kind popup exposes configured instance counts and supports additional named connections', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'list',
          kinds: [
            { id: 'hermes', label: 'Hermes' },
            { id: 'omb', label: 'OpenMousBot' },
            { id: 'trueforge', label: 'TrueForge' },
          ],
          configured: [
            {
              id: 'omb',
              kind: 'omb',
              label: 'OpenMousBot',
              title: 'OpenMousBot',
              host_label: '',
              base_url: 'http://127.0.0.1:8802',
              source: 'config',
            },
            {
              id: 'trueforge_a',
              kind: 'trueforge',
              label: 'TrueForge',
              title: 'TrueForge A',
              host_label: '',
              base_url: 'http://127.0.0.1:8791',
              source: 'config',
            },
          ],
          data: [],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))
    fireEvent.click(await screen.findByTestId('remotes-add-button'))

    const omb = screen.getByTestId('remote-kind-omb')
    expect(omb).toBeEnabled()
    expect(omb).toHaveTextContent('1 configured')
    // trueforge is deliberately multi-instance (#503): one instance configured
    // does not disable adding another.
    const trueforge = screen.getByTestId('remote-kind-trueforge')
    expect(trueforge).toBeEnabled()
    const hermes = screen.getByTestId('remote-kind-hermes')
    expect(hermes).toBeEnabled()
  })

  it('reloads the pane when the Remote picker changes, so one remote never keeps another\'s targets (#453)', async () => {
    const configured = [
      {
        id: 'omb',
        kind: 'omb',
        label: 'OpenMousBot',
        title: 'OpenMousBot',
        host_label: '',
        base_url: 'http://127.0.0.1:8802',
        source: 'config',
      },
      {
        id: 'herdr',
        kind: 'herdr',
        label: 'Herdr',
        title: 'Herdr',
        host_label: '',
        base_url: '',
        source: 'builtin',
      },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/operate/') && method === 'POST') {
          if (url.includes('/herdr/operate/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                remote: 'herdr',
                op: 'list',
                ok: true,
                detail: 'Herdr native catalogue ready',
                data: { machines: [{ id: 'local', label: 'Local workstation' }] },
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              remote: 'omb',
              op: 'list',
              ok: true,
              detail: 'OpenMousBot listed 1 bot(s)',
              data: { bots: [{ id: '3a383904-ec73-444c-ba8b-9805a05d18e3', name: 'hide-qa-beta' }] },
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            kinds: [
              { id: 'omb', label: 'OpenMousBot' },
              { id: 'herdr', label: 'Herdr' },
            ],
            configured,
            data: configured,
          }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Remote agents' }))

    expect(await screen.findByRole('heading', { name: 'OpenMousBot' })).toBeInTheDocument()
    expect(screen.getByLabelText('Bot id')).toHaveValue('')
    fireEvent.click(await screen.findByRole('button', { name: 'hide-qa-beta' }))
    expect(screen.getByLabelText('Bot id')).toHaveValue('3a383904-ec73-444c-ba8b-9805a05d18e3')

    fireEvent.change(screen.getByRole('combobox', { name: 'Remote' }), { target: { value: 'herdr' } })

    expect(await screen.findByRole('heading', { name: 'Herdr' })).toBeInTheDocument()
    expect(await screen.findByText('Local workstation')).toBeVisible()
    expect(screen.queryByLabelText('CLI / pane')).toBeNull()
    expect(screen.queryByLabelText('Test message')).toBeNull()
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/herdr/operate/'))
      .map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { op: 'herdr-native-catalog', machine_id: 'local' },
    ])
    expect(screen.queryByText(/hide-qa-beta/)).not.toBeInTheDocument()
  })

  it('shows the in-sheet retention pane without a Django eject (REQ-188B-1 / #1442)', async () => {
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Retention' }))
    expect(screen.getByRole('heading', { name: 'Retention' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save retention' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Server retention dashboard/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('settings-retention-pane')).toBeInTheDocument()
  })

  it('persists a hostname override, toasts on save, and dispatches HOSTNAME_CHANGED_EVENT (REQ-188B-2)', async () => {
    let dispatchedHost = ''
    const onHostChanged = (event: Event) => {
      dispatchedHost = (event as CustomEvent<{ hostname: string }>).detail?.hostname ?? ''
    }
    window.addEventListener(HOSTNAME_CHANGED_EVENT, onHostChanged)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/v1/preferences/') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body || '{}'))
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: false,
              favourites: [],
              hidden_agents: [],
              hostname_override: body.hostname_override,
              values: {},
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )

    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Hostname' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Hostname override' }), {
      target: { value: 'swarm.example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save hostname' }))
    expect(localStorage.getItem(HOSTNAME_OVERRIDE_KEY)).toBe('swarm.example.com')
    expect(await screen.findByText('Hostname saved')).toBeInTheDocument()
    expect(dispatchedHost).toBe('swarm.example.com')

    window.removeEventListener(HOSTNAME_CHANGED_EVENT, onHostChanged)
  })

  it('does not toast Hostname saved when the account PATCH fails (#329)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/v1/preferences/') && method === 'PATCH') {
          return { ok: false, status: 500, json: async () => ({ error: 'nope' }) } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Hostname' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Hostname override' }), {
      target: { value: 'swarm.example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save hostname' }))
    expect(await screen.findByText('Hostname not saved')).toBeInTheDocument()
    expect(screen.queryByText('Hostname saved')).not.toBeInTheDocument()
  })

  it('does not clobber an in-progress hostname edit when a slow prefs GET lands (#329)', async () => {
    let releaseGet: () => void = () => {}
    const delayedGet = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = (init?.method || 'GET').toUpperCase()
        if (url.includes('/v1/preferences/') && method !== 'PATCH') {
          await delayedGet
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: false,
              favourites: [],
              hidden_agents: [],
              hostname_override: 'from-server.example.com',
              values: {},
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Hostname' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Hostname override' }), {
      target: { value: 'typed.example.com' },
    })
    await act(async () => {
      releaseGet()
      await delayedGet
    })
    expect(screen.getByRole('textbox', { name: 'Hostname override' })).toHaveValue(
      'typed.example.com',
    )
  })

  it('lists configured profiles and persists the Default picker', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/v1/llm-profiles') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body || '{}'))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'llm_profiles',
            profiles: [
              { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
              { id: 'gpt-4o-mini', object: 'llm_profile', source: 'config', owned_by: 'openai' },
            ],
            default_llm_profile: body.default_llm_profile,
            default_is_auto: false,
            override_per_task: Boolean(body.override_per_task),
            task_llm_profiles: body.task_llm_profiles || {},
            auto_picks: { default: 'gpt-5.6-terra' },
            warnings: [],
            routes: {},
            task_classes: ['orchestration', 'auxiliary', 'delegation'],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [
            { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
            { id: 'gpt-4o-mini', object: 'llm_profile', source: 'config', owned_by: 'openai' },
          ],
          default_llm_profile: 'gpt-5.6-terra',
          default_is_auto: true,
          override_per_task: false,
          task_llm_profiles: {
            orchestration: 'gpt-5.6-terra',
            auxiliary: 'gpt-4o-mini',
            delegation: 'gpt-5.6-terra',
          },
          auto_picks: { default: 'gpt-5.6-terra', auxiliary: 'gpt-4o-mini' },
          warnings: [],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
          provenance: {
            default_llm_profile: {
              kind: 'overrides_env',
              label: 'Overrides env DEFAULT_LLM',
              env_var: 'DEFAULT_LLM',
              helper: '.env still has DEFAULT_LLM; this instance uses Settings.',
            },
          },
        }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByRole('list', { name: 'Provider connections and model catalogues' })).toBeInTheDocument()
    expect(screen.queryByTestId('rate-limits-llm-gpt-4o-mini')).toBeNull()
    fireEvent.click(screen.getByLabelText('Advanced gpt-4o-mini'))
    expect(await screen.findByTestId('rate-limits-llm-gpt-4o-mini')).toBeInTheDocument()
    expect(screen.getByTestId('rate-limits-llm-gpt-4o-mini').textContent).not.toMatch(/Django/i)
    expect(await screen.findByText('Overrides env DEFAULT_LLM')).toBeInTheDocument()
    const defaultSelect = await screen.findByLabelText('Default')
    expect(defaultSelect).toHaveValue('gpt-5.6-terra')
    fireEvent.change(defaultSelect, { target: { value: 'gpt-4o-mini' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save LLM profiles' }))
    expect(await screen.findByText('LLM profiles saved')).toBeInTheDocument()
    const patchCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes('/v1/llm-profiles') && call[1]?.method === 'PATCH',
    )
    expect(patchCall).toBeTruthy()
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      default_llm_profile: 'gpt-4o-mini',
      override_per_task: false,
    })
  })

  it('hides the per-task map when override is off', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [
            { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
            { id: 'o3', object: 'llm_profile', source: 'config', owned_by: 'openai' },
          ],
          default_llm_profile: 'gpt-5.6-terra',
          default_is_auto: false,
          override_per_task: false,
          task_llm_profiles: { delegation: 'o3' },
          auto_picks: { default: 'gpt-5.6-terra' },
          warnings: [],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByLabelText('Default')).toBeInTheDocument()
    // #575: the flag now lives inside the override popup; the button opens it.
    fireEvent.click(screen.getByTestId('override-per-task-button'))
    expect(screen.getByTestId('override-per-task-popup')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Override per task' })).toHaveAttribute(
      'aria-checked',
      'false',
    )
    expect(screen.queryByLabelText('Delegation (design / coding)')).not.toBeInTheDocument()
  })

  // #575: the popup names which kinds can be overridden per task — API
  // enabled, cli/remote disabled *with a reason*, per the #511 treatment.
  it('override popup lists API enabled and cli/remote disabled with reasons', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [
            { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
          ],
          default_llm_profile: 'gpt-5.6-terra',
          default_is_auto: false,
          override_per_task: false,
          task_llm_profiles: {},
          auto_picks: {},
          warnings: [],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByLabelText('Default')).toBeInTheDocument()
    expect(screen.getByTestId('override-per-task-state')).toHaveTextContent('Off')
    fireEvent.click(screen.getByTestId('override-per-task-button'))

    expect(screen.getByTestId('override-kind-api-on')).toBeInTheDocument()
    const cliOff = screen.getByTestId('override-kind-cli-off')
    expect(cliOff).toBeInTheDocument()
    const remoteOff = screen.getByTestId('override-kind-remote-off')
    expect(remoteOff).toBeInTheDocument()
    const cliTip = cliOff.parentElement as HTMLElement
    expect(cliTip.getAttribute('data-tip') || '').toMatch(/API-only/i)
    const remoteTip = remoteOff.parentElement as HTMLElement
    expect(remoteTip.getAttribute('data-tip') || '').toMatch(/API-only/i)

    // The switch inside the popup round-trips the flag; the badge follows.
    fireEvent.click(screen.getByTestId('override-per-task-switch'))
    expect(screen.getByRole('switch', { name: 'Override per task' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByTestId('override-per-task-state')).toHaveTextContent('On')
  })

  it('shows the per-task map when override is on', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [
            { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
            { id: 'o3', object: 'llm_profile', source: 'config', owned_by: 'openai' },
          ],
          default_llm_profile: 'gpt-5.6-terra',
          default_is_auto: false,
          override_per_task: true,
          task_llm_profiles: {
            orchestration: 'gpt-5.6-terra',
            auxiliary: 'gpt-5.6-terra',
            delegation: 'o3',
          },
          auto_picks: { default: 'gpt-5.6-terra' },
          warnings: [],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByLabelText('Delegation (design / coding)')).toHaveValue('o3')
    // #935 expanded the task-class set; the auxiliary label gained the
    // session-labelling mention.
    expect(screen.getByLabelText(/Auxiliary \(code summary/)).toBeInTheDocument()
    // #575: the map renders outside the popup (as before); the switch that
    // controls the flag is inside the popup — open it to read the state.
    expect(screen.getByTestId('override-per-task-state')).toHaveTextContent('On')
    fireEvent.click(screen.getByTestId('override-per-task-button'))
    expect(screen.getByRole('switch', { name: 'Override per task' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('strips REQ ticket jargon from list-models status copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [],
          default_llm_profile: '',
          default_is_auto: true,
          override_per_task: false,
          task_llm_profiles: {},
          auto_picks: {},
          warnings: ['No connected cli_agents; skipped REQ-44 list-models probe.'],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/CLI/i)
    expect(alert).not.toHaveTextContent(/REQ-/)
    expect(alert).not.toHaveTextContent(/#\d+/)
  })

  it('warns when a selected profile is missing from the catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'llm_profiles',
          profiles: [
            { id: 'gpt-5.6-terra', object: 'llm_profile', source: 'config', owned_by: 'openai' },
          ],
          default_llm_profile: 'missing-slug',
          default_is_auto: false,
          override_per_task: false,
          task_llm_profiles: {},
          auto_picks: { default: 'gpt-5.6-terra' },
          warnings: ["LLM profile 'missing-slug' not found; falling back to 'gpt-5.6-terra'."],
          routes: {},
          task_classes: ['orchestration', 'auxiliary', 'delegation'],
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Model providers' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/missing-slug/)
    expect(screen.getByRole('alert')).toHaveTextContent(/gpt-5.6-terra/)
  })

  it('shows a System section with local store facts and no Django copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          path: '~/share/swarm/store.db',
          size_bytes: 13_002_342,
          size_label: '12.4 MB',
          created: true,
          conversation_count: 3,
          message_count: 11,
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'System' }))
    const heading = await screen.findByRole('heading', { name: 'System' })
    expect(await screen.findByText('12.4 MB')).toBeInTheDocument()
    expect(screen.getByText('~/share/swarm/store.db')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('11')).toBeInTheDocument()
    expect(screen.getByText(/local database on this machine/i)).toBeInTheDocument()
    const pane = heading.closest('section')
    const copy = pane?.textContent ?? ''
    // #2192 replaces the premise of the old `not.toMatch(/Django/i)` line. That
    // assertion was correct for its time — the System pane reported *facts*
    // about this deployment and had no business mentioning the framework — and
    // #2192 now requires exactly one Django mention here: a labelled link to the
    // admin index, in the pane that already reports what this deployment is,
    // because #1832's rule is that a genuinely-needed Django view belongs behind
    // an in-pane link rather than in the nav. What still must NOT appear is the
    // framework's own vocabulary leaking into the facts.
    expect(copy).toMatch(/Django settings index/i)
    expect(copy).not.toMatch(/sqlite3/i)
    expect(copy).not.toMatch(/\bORM\b/i)
  })

  it('shows 0 and not created yet when the local store is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          created: false,
          size_bytes: 0,
          path: '',
          conversation_count: 0,
          message_count: 0,
        }),
      } as Response),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'System' }))
    expect((await screen.findAllByText('not created yet')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Conversations').closest('div')).toHaveTextContent('0')
    expect(screen.getByText('Messages').closest('div')).toHaveTextContent('0')
    const pane = screen.getByRole('heading', { name: 'System' }).closest('section')
    // #2192 — same premise replacement as above: the one Django mention the
    // System pane is now required to carry, and nothing more.
    expect(pane?.textContent).toMatch(/Django settings index/i)
  })

  it('displays an error alert and retry button when /v1/system/ fails instead of painting empty store (REQ-188C-2)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/v1/system')) {
          return {
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            json: async () => ({ error: 'daemon error' }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', kinds: [], configured: [], data: [] }),
        } as Response
      }),
    )
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'System' }))
    expect(await screen.findByTestId('system-store-error')).toBeInTheDocument()
    expect(
      screen.getByText(/Failed to load local database facts. Check local daemon connection./i),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText('not created yet')).not.toBeInTheDocument()
  })

  // #2192 — premise replaced, not deleted. The old test asserted the sheet's
  // chrome carried an "Operator dump" link on `/settings/`; #2192 requires that
  // escape hatch to be gone from the nav and the footer, with the same view
  // reachable as a *labelled link inside a pane*. So the assertions are now the
  // two halves of the new contract: nothing named "Operator dump" anywhere in the
  // chrome, and exactly one `/settings/` link, inside the System pane, under a
  // name that says what it opens.
  it('has no Operator dump escape hatch in the sheet chrome (#2192)', () => {
    renderSheet()
    expect(screen.queryByRole('link', { name: 'Operator dump' })).not.toBeInTheDocument()
    expect(screen.queryByText('Operator dump')).not.toBeInTheDocument()
    const footer = document.querySelector('.os-settings-footer')
    expect(footer?.textContent ?? '').not.toMatch(/Django/i)
    expect(footer?.querySelector('a')).toBeNull()
  })

  it('keeps the Django view reachable as a labelled link inside the System pane (#2192)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ path: '', size_bytes: 0, created: false }),
    } as Response))
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'System' }))
    const link = await screen.findByTestId('settings-operator-dump-link')
    expect(link).toHaveAttribute('href', '/settings/')
    expect(link).toHaveTextContent('Open the Django settings index')
    // The Django view itself is not deleted — only the escape hatch is.
    expect(screen.getByTestId('settings-operator-dump')).toBeInTheDocument()
  })
})

describe('SettingsSheet blueprint editor', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens as a centered DaisyUI sheet selected to Blueprint', () => {
    renderSheet({ blueprintId: 'gate' })
    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(dialog).toHaveClass('modal')
    expect(dialog).not.toHaveClass('modal-end')
    expect(dialog).not.toHaveClass('modal-start')
    expect(dialog).not.toHaveClass('drawer')
    expect(screen.getByRole('button', { name: 'Blueprints' })).toHaveClass('menu-active')
    expect(screen.getByRole('heading', { name: 'Blueprints' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Blueprint details' })).toBeInTheDocument()
  })

  it('selects the assigned blueprint in the Blueprints list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/source')) {
          return { ok: false, status: 404, json: async () => ({}) } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              {
                id: 'codey',
                object: 'blueprint',
                name: 'Codey',
                description: 'Code assistant',
                abbreviation: null,
                required_mcp_servers: [],
                tags: [],
                installed: true,
                compiled: true,
              },
            ],
          }),
        } as Response
      }),
    )
    renderSheet({ blueprintId: 'codey' })
    const list = await screen.findByRole('list', { name: 'Blueprint catalog' })
    const selected = await within(list).findByRole('button', { name: /^Codey/ })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'System' })).toBeInTheDocument()
  })

  it('#87: pre-selects the handed blueprint when a section is handed as well', async () => {
    // AgentEditor's "Edit blueprint…" hands {section: 'blueprint', blueprintId}.
    // The open effect used to take the initialSection branch and skip the
    // selection, leaving every option aria-selected=false.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/source')) {
          return { ok: false, status: 404, json: async () => ({}) } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              {
                id: 'codey',
                object: 'blueprint',
                name: 'Codey',
                description: 'Code assistant',
                abbreviation: null,
                required_mcp_servers: [],
                tags: [],
                installed: true,
                compiled: true,
              },
            ],
          }),
        } as Response
      }),
    )
    // The sheet lives mounted in the app; the id/section arrive when the user
    // opens it from AgentEditor, i.e. after the initial (id-less) mount.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (isOpen: boolean, handOff?: { blueprintId: string; section: 'blueprint' }) => (
      <QueryClientProvider client={client}>
        <ToastProvider>
          <SettingsSheet
            isOpen={isOpen}
            onClose={vi.fn()}
            blueprintId={handOff?.blueprintId}
            initialSection={handOff?.section}
          />
        </ToastProvider>
      </QueryClientProvider>
    )
    const { rerender } = render(tree(false))
    rerender(tree(true, { blueprintId: 'codey', section: 'blueprint' }))
    const list = await screen.findByRole('list', { name: 'Blueprint catalog' })
    const selected = await within(list).findByRole('button', { name: /^Codey/ })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Blueprints' })).toHaveClass('menu-active')
  })

  it('REQ-75: catalog shows a role badge and omits a webui kind', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/source')) {
          return { ok: false, status: 404, json: async () => ({}) } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              {
                id: 'fixture_gate',
                object: 'blueprint',
                name: 'Fixture Gate',
                description: 'REQ-75 fixture',
                abbreviation: null,
                required_mcp_servers: [],
                tags: [],
                installed: true,
                compiled: true,
                role: 'gate',
              },
              {
                id: 'django_chat',
                object: 'blueprint',
                name: 'Django Chat',
                description: 'HTTP-only leftover',
                abbreviation: null,
                required_mcp_servers: [],
                tags: [],
                installed: true,
                compiled: true,
                webui: true,
              },
            ],
          }),
        } as Response
      }),
    )
    renderSheet({ blueprintId: 'fixture_gate' })
    const list = await screen.findByRole('list', { name: 'Blueprint catalog' })
    const gated = await within(list).findByRole('button', { name: /^Fixture Gate/ })
    expect(gated).toHaveAttribute('data-role', 'gate')
    expect(within(gated).getByText('Belay')).toHaveClass('os-agent-role-badge')
    expect(within(list).queryByRole('button', { name: /^Django Chat/ })).not.toBeInTheDocument()
  })

  it('shows highlighted gate YES/NO Python when source is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ error: 'blueprint not found' }),
      } as Response),
    )
    renderSheet({ blueprintId: 'gate' })
    fireEvent.click(screen.getByText('Advanced · Python source'))
    const code = await screen.findByLabelText(/Safety blueprint Python/i)
    expect(code).toHaveClass('os-code-python')
    expect(code.textContent).toMatch(/YES/)
    expect(code.textContent).toMatch(/NO/)
    expect(code.querySelector('.os-py-kw')).toBeTruthy()
    expect(screen.getByTitle('src/swarm/core/tool_gate.py')).toHaveTextContent('tool_gate')
    expect(screen.queryByText(/Teams drop-zone/i)).not.toBeInTheDocument()
  })

  it('shows skeptic retry recipe', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ error: 'blueprint not found' }),
      } as Response),
    )
    renderSheet({ blueprintId: 'skeptic' })
    fireEvent.click(screen.getByText('Advanced · Python source'))
    const code = await screen.findByLabelText(/Skeptic blueprint Python/i)
    expect(code.textContent).toMatch(/SKEPTIC_MAX_RETRIES/)
    expect(code.textContent).toMatch(/retry/)
  })

  it('renders live source when the API returns Python', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          id: 'support',
          files: [{ name: 'blueprint_support.py', path: 'blueprint_support.py' }],
          primary: 'blueprint_support.py',
          selected: 'blueprint_support.py',
          content: 'def ask_user(question):\n    return question\n',
        }),
      } as Response),
    )
    renderSheet({ blueprintId: 'support' })
    fireEvent.click(screen.getByText('Advanced · Python source'))
    const code = await screen.findByLabelText(/Support blueprint Python/i)
    await waitFor(() => {
      expect(code.textContent).toMatch(/ask_user/)
    })
    expect(screen.getByRole('link', { name: 'blueprint_support.py' })).toHaveAttribute(
      'href',
      '/v1/blueprints/support/source?file=blueprint_support.py',
    )
  })

  it('REQ-19 #334: switches Blueprint file tabs and refetches the selected file', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      const selected = url.includes('roles.py') ? 'roles.py' : 'blueprint_support.py'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'support',
          files: [
            { name: 'blueprint_support.py', path: 'blueprint_support.py' },
            { name: 'roles.py', path: 'roles.py' },
          ],
          primary: 'blueprint_support.py',
          selected,
          content:
            selected === 'roles.py'
              ? 'ROLE = "support"\n'
              : 'def ask_user(question):\n    return question\n',
        }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    renderSheet({ blueprintId: 'support' })
    fireEvent.click(screen.getByText('Advanced · Python source'))
    const tabs = await screen.findByRole('tablist', { name: 'Blueprint files' })
    expect(within(tabs).getByRole('tab', { name: 'blueprint_support.py' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    fireEvent.click(within(tabs).getByRole('tab', { name: 'roles.py' }))
    await waitFor(() => {
      expect(screen.getByLabelText(/Support blueprint Python/i).textContent).toMatch(/ROLE/)
    })
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('file=roles.py'))).toBe(
      true,
    )
  })

  it('calls onClose from the sheet Close button', () => {
    const { onClose } = renderSheet({ blueprintId: 'gate' })
    fireEvent.click(screen.getByRole('button', { name: /^Close$/ }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('SettingsSheet definition pane (REQ-42)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens focused on the role definition with the static explanation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          kind: 'role',
          id: 'gate',
          title: 'Gate',
          role: 'gate',
          explanation: 'Gate is a YES/NO classifier.',
          source: 'GATE_INSTRUCTIONS',
          injected: {
            system_prompt: '',
            tools: {},
            metadata: {},
            handoff: '',
            extra: 'fixture',
          },
          default_llm: { configured: false, model: null },
        }),
      } as Response),
    )
    renderSheet({
      blueprintId: 'gate',
      initialSection: 'definition',
      definitionKind: 'role',
      definitionId: 'gate',
    })
    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(dialog).not.toHaveClass('modal-end')
    expect(dialog).not.toHaveClass('modal-start')
    expect(screen.getByRole('button', { name: 'Definition' })).toHaveClass('menu-active')
    const pane = await screen.findByRole('region', { name: /gate/i })
    expect(pane).toHaveAttribute('data-definition-id', 'gate')
    expect(screen.getByTestId('definition-explanation').textContent).toMatch(/YES\/NO/)
    expect(screen.queryByLabelText(/Gate blueprint Python/i)).not.toBeInTheDocument()
  })

  describe('SettingsSheet General/Visuals (REQ-110)', () => {
    it('sets light, dark, and system theme preferences via dropdown', () => {
      renderSheet()
      fireEvent.click(screen.getByRole('button', { name: 'General' }))

      const select = screen.getByRole('combobox', { name: 'Theme' })
      expect(select).toBeInTheDocument()
      // #847: 'system' is the default theme state.
      expect(select).toHaveValue('system')

      // Switch to light
      fireEvent.change(select, { target: { value: 'light' } })
      expect(select).toHaveValue('light')
      expect(localStorage.getItem('swarm_theme')).toBe('light')

      // Switch to system
      fireEvent.change(select, { target: { value: 'system' } })
      expect(select).toHaveValue('system')
      expect(localStorage.getItem('swarm_theme')).toBe('system')

      // Switch to dark
      fireEvent.change(select, { target: { value: 'dark' } })
      expect(select).toHaveValue('dark')
      expect(localStorage.getItem('swarm_theme')).toBe('dark')
    })

    it('opts in Stream replies and persists the user toggle (#220)', () => {
      renderSheet()
      fireEvent.click(screen.getByRole('button', { name: 'General' }))

      const toggle = screen.getByRole('checkbox', { name: 'Stream replies' })
      expect(toggle).not.toBeChecked()
      fireEvent.click(toggle)
      expect(toggle).toBeChecked()
      expect(localStorage.getItem('os.streamReplies')).toBe('1')
    })

    it('sets the navbar theme-control visibility mode and persists it (#847)', () => {
      renderSheet()
      fireEvent.click(screen.getByRole('button', { name: 'General' }))

      const select = screen.getByRole('combobox', { name: 'Light/dark toggle in top bar' })
      expect(select).toBeInTheDocument()
      expect(select).toHaveValue('if_not_system')

      fireEvent.change(select, { target: { value: 'always' } })
      expect(select).toHaveValue('always')
      expect(localStorage.getItem('swarm_theme_navbar_mode')).toBe('always')

      fireEvent.change(select, { target: { value: 'never' } })
      expect(select).toHaveValue('never')
      expect(localStorage.getItem('swarm_theme_navbar_mode')).toBe('never')

      fireEvent.change(select, { target: { value: 'if_not_system' } })
      expect(select).toHaveValue('if_not_system')
      expect(localStorage.getItem('swarm_theme_navbar_mode')).toBe('if_not_system')
    })

    it('shows Auto-compress at default 80 and PATCHes 50 without Django copy', async () => {
      const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/preferences/') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body || '{}'))
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: false,
              favourites: [],
              hidden_agents: [],
              hostname_override: '',
              context_auto_compress_pct: body.context_auto_compress_pct,
              values: {},
            }),
          } as Response
        }
        if (url.includes('/v1/preferences/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: true,
              favourites: [],
              hidden_agents: [],
              hostname_override: '',
              context_auto_compress_pct: 80,
              values: {},
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      })
      vi.stubGlobal('fetch', fetchMock)
      renderSheet()
      fireEvent.click(screen.getByRole('button', { name: 'General' }))
      const input = await screen.findByTestId('auto-compress-pct')
      expect(input).toHaveValue(80)
      fireEvent.change(input, { target: { value: '50' } })
      expect(input).toHaveValue(50)
      await waitFor(() => {
        const patch = fetchMock.mock.calls.find(
          (entry) => String(entry[0]).includes('/v1/preferences/') && entry[1]?.method === 'PATCH',
        )
        expect(patch).toBeTruthy()
        expect(JSON.parse(String(patch?.[1]?.body || '{}')).context_auto_compress_pct).toBe(50)
      })
      const pane = screen.getByLabelText('Auto-compress at percent').closest('section')
      expect(pane?.textContent).not.toMatch(/Django/i)
    })

    it('shows Compress vs Cull defaults and PATCHes cull knobs without Django copy', async () => {
      const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/preferences/') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body || '{}'))
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: false,
              favourites: [],
              hidden_agents: [],
              hostname_override: '',
              context_auto_compress_pct: 80,
              context_strategy: body.context_strategy ?? 'compress',
              context_cull_trigger_pct: body.context_cull_trigger_pct ?? 90,
              context_cull_fraction_pct: body.context_cull_fraction_pct ?? 50,
              values: {},
            }),
          } as Response
        }
        if (url.includes('/v1/preferences/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              object: 'user_preferences',
              empty: true,
              favourites: [],
              hidden_agents: [],
              hostname_override: '',
              context_auto_compress_pct: 80,
              context_strategy: 'compress',
              context_cull_trigger_pct: 90,
              context_cull_fraction_pct: 50,
              values: {},
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      })
      vi.stubGlobal('fetch', fetchMock)
      renderSheet()
      fireEvent.click(screen.getByRole('button', { name: 'General' }))
      expect(await screen.findByTestId('cull-trigger-pct')).toHaveValue(90)
      expect(screen.getByTestId('cull-fraction-pct')).toHaveValue(50)
      fireEvent.click(screen.getByTestId('context-strategy-cull'))
      fireEvent.change(screen.getByTestId('cull-trigger-pct'), { target: { value: '85' } })
      fireEvent.change(screen.getByTestId('cull-fraction-pct'), { target: { value: '40' } })
      await waitFor(() => {
        const patches = fetchMock.mock.calls.filter(
          (entry) => String(entry[0]).includes('/v1/preferences/') && entry[1]?.method === 'PATCH',
        )
        const bodies = patches.map((entry) => JSON.parse(String(entry[1]?.body || '{}')))
        expect(bodies.some((body) => body.context_strategy === 'cull')).toBe(true)
        expect(bodies.some((body) => body.context_cull_trigger_pct === 85)).toBe(true)
        expect(bodies.some((body) => body.context_cull_fraction_pct === 40)).toBe(true)
      })
      const pane = screen.getByTestId('context-strategy').closest('section')
      expect(pane?.textContent).not.toMatch(/Django/i)
    })
  })

  it('writes an MCP server via PATCH /v1/config/sections/mcpServers/', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/v1/config/sections/mcpServers') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body || '{}'))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'config_section',
            section: 'mcpServers',
            data: body.upsert || {},
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'config_section', section: 'mcpServers', data: {} }),
      } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    renderSheet()
    fireEvent.click(screen.getByRole('button', { name: 'MCP servers' }))
    expect(await screen.findByText(/No MCP servers/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add MCP server/i }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'filesystem' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), { target: { value: 'npx' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }))
    expect(await screen.findByText('MCP server saved')).toBeInTheDocument()
    const patchCall = fetchMock.mock.calls.find(
      (call) => String(call[0]).includes('/v1/config/sections/mcpServers') && call[1]?.method === 'PATCH',
    )
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      upsert: { filesystem: { command: 'npx' } },
    })
    expect(JSON.stringify(patchCall?.[1]?.body)).not.toMatch(/sk-/)
  })

  it('retains a close button in the centered modal', () => {
    const { onClose } = renderSheet()
    const conceal = screen.getByRole('button', { name: 'Close settings' })
    expect(conceal).toHaveAttribute('title', 'Close settings')
    expect(screen.getByText('Operating Swarm')).toBeInTheDocument()
    fireEvent.click(conceal)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('SettingsSheet consolidation, layout, and mobile entry', () => {
  afterEach(() => {
    localStorage.removeItem(SETTINGS_LAYOUT_KEY)
    vi.unstubAllGlobals()
  })

  it('defaults to grid view with category icons and captions, and persists list/grid toggle locally', () => {
    const first = renderSheet()
    const shell = document.querySelector('.os-settings-shell')
    expect(shell).toHaveAttribute('data-settings-layout', 'grid')
    const gridBtn = screen.getByRole('button', { name: 'Grid view' })
    const listBtn = screen.getByRole('button', { name: 'List view' })
    expect(gridBtn).toHaveAttribute('aria-pressed', 'true')
    expect(listBtn).toHaveAttribute('aria-pressed', 'false')
    expect(document.querySelectorAll('svg.os-settings-nav__category-icon')).toHaveLength(4)
    expect(screen.getByText('Personalize the workspace and appearance.')).toBeInTheDocument()
    expect(screen.getByText('Plugins, routines, groups and connections.')).toBeInTheDocument()

    fireEvent.click(listBtn)
    expect(shell).toHaveAttribute('data-settings-layout', 'list')
    expect(listBtn).toHaveAttribute('aria-pressed', 'true')
    expect(gridBtn).toHaveAttribute('aria-pressed', 'false')
    expect(localStorage.getItem(SETTINGS_LAYOUT_KEY)).toBe('list')
    expect(document.querySelectorAll('svg.os-settings-nav__category-icon')).toHaveLength(0)
    expect(screen.queryByText('Personalize the workspace and appearance.')).not.toBeInTheDocument()
    expect(screen.queryByText('Plugins, routines, groups and connections.')).not.toBeInTheDocument()

    first.unmount()
    renderSheet()
    const remountedShell = document.querySelector('.os-settings-shell')
    expect(remountedShell).toHaveAttribute('data-settings-layout', 'list')
    expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }))
    expect(remountedShell).toHaveAttribute('data-settings-layout', 'grid')
    expect(localStorage.getItem(SETTINGS_LAYOUT_KEY)).toBe('grid')
  })

  it('Workspace controls pane opens consolidated tools/overlays and host sections', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response),
    )
    const events: string[] = []
    const recordPlugins = () => events.push(OPEN_PLUGINS_EVENT)
    const recordCalendar = () => events.push(OPEN_CALENDAR_EVENT)
    const recordTeamComposer = () => events.push(OPEN_TEAM_COMPOSER_EVENT)
    window.addEventListener(OPEN_PLUGINS_EVENT, recordPlugins)
    window.addEventListener(OPEN_CALENDAR_EVENT, recordCalendar)
    window.addEventListener(OPEN_TEAM_COMPOSER_EVENT, recordTeamComposer)
    try {
      const { onClose } = renderSheet({ initialSection: 'workspace' })
      expect(screen.getByRole('heading', { name: 'Workspace controls settings' })).toBeInTheDocument()
      const pane = document.querySelector('.os-settings-pane') as HTMLElement

      fireEvent.click(within(pane).getByRole('button', { name: 'Plugins' }))
      fireEvent.click(within(pane).getByRole('button', { name: 'Routines' }))
      fireEvent.click(within(pane).getByRole('button', { name: 'Groups' }))
      expect(onClose).toHaveBeenCalledTimes(3)
      expect(events).toEqual([
        OPEN_PLUGINS_EVENT,
        OPEN_CALENDAR_EVENT,
        OPEN_TEAM_COMPOSER_EVENT,
      ])

      fireEvent.click(within(pane).getByRole('button', { name: 'Hostname override' }))
      expect(screen.getByRole('heading', { name: 'Hostname settings' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Workspace controls' }))
      fireEvent.click(within(pane).getByRole('button', { name: 'Remote endpoints' }))
      expect(screen.getByRole('heading', { name: 'Remote agents settings' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Workspace controls' }))
      fireEvent.click(within(pane).getByRole('button', { name: 'Connection overview' }))
      expect(screen.getByRole('heading', { name: 'Connection overview settings' })).toBeInTheDocument()
    } finally {
      window.removeEventListener(OPEN_PLUGINS_EVENT, recordPlugins)
      window.removeEventListener(OPEN_CALENDAR_EVENT, recordCalendar)
      window.removeEventListener(OPEN_TEAM_COMPOSER_EVENT, recordTeamComposer)
    }
  })

  it('opens the section index on 390px mobile for generic entry and re-opens on layout toggle', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    try {
      const generic = renderSheet({ initialSection: 'workspace', initialOpenNavigation: true })
      const shell = document.querySelector('.os-settings-shell')
      expect(shell).toHaveAttribute('data-navigation-open', 'true')

      fireEvent.click(screen.getByRole('button', { name: 'Workspace controls' }))
      expect(shell).toHaveAttribute('data-navigation-open', 'false')
      expect(screen.getByRole('heading', { name: 'Workspace controls settings' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'List view' }))
      expect(shell).toHaveAttribute('data-navigation-open', 'true')
      generic.unmount()

      renderSheet({ initialSection: 'general' })
      expect(document.querySelector('.os-settings-shell')).toHaveAttribute(
        'data-navigation-open',
        'false',
      )
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, 'innerWidth', originalDescriptor)
      }
    }
  })
})

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import SettingsSheet, { OPEN_SETTINGS_EVENT, type OpenSettingsDetail } from '../SettingsSheet'
import { ToastProvider } from '../DaisyUI'
import { AGENT_EDITS_KEY, assignedBlueprintId, loadAgentEdit, loadInferenceList, saveInferenceList } from '../../lib/agentEdits'
import { AGENT_REMOTE_BINDINGS_KEY } from '../../lib/agentRemote'
import { resetAgentProfileCache } from '../../lib/agentProfile'

/** #1127: the editor is a vertical-tab surface — tests navigate like users. */
function openEditorTab(name: string | RegExp) {
  fireEvent.click(within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name }))
}

/** The recipe control is a button plus the in-dialog list, not a native select. */
async function chooseBlueprint(name: RegExp | string) {
  const trigger = await screen.findByLabelText('Blueprint')
  await waitFor(() => expect(trigger).toBeEnabled())
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('option', { name }))
}

/**
 * #1819 — the model control is the searchable catalog, not a native `<select>`.
 *
 * These assertions used to read `<option>` children off a combobox. The claim each
 * one makes is about **which ids reach the model control** — that a CLI seat offers
 * only what its probe returned, that an API seat offers only API-namespace rows, that
 * neither offers a catalog agent id or the other's namespace — and none of that is
 * about the element. So the queries moved to the catalog's `role="option"` rows and
 * the ids asserted are unchanged. A `<select>`-shaped assertion would have passed on
 * a control that offered everything, which is the failure these tests exist for.
 */
async function openModelCatalog(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByTestId('agent-model-catalog-trigger'))
  return within(await within(dialog).findByRole('listbox', { name: 'Models' }))
}

/** The model id the catalog is offering, as an ordered list. */
function modelRowIds(dialog: HTMLElement): string[] {
  return within(dialog)
    .getAllByRole('option')
    .map((row) => row.getAttribute('data-model-id') ?? '')
}


const catalog = [
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Code assistant',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
  },
  {
    id: 'stewie',
    object: 'blueprint' as const,
    name: 'Stewie',
    description: 'Helpful agent',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
  },
  {
    id: 'fixture_gate',
    object: 'blueprint' as const,
    name: 'Fixture Gate',
    description: 'REQ-75 fixture',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    role: 'gate',
  },
  {
    id: 'django_chat',
    object: 'blueprint' as const,
    name: 'Django Chat',
    description: 'HTTP-only leftover',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    webui: true,
  },
]

/**
 * The two default-model keys out of a request body, or blanks.
 *
 * A GET carries no body, so this answers blanks — which is what makes "the
 * editor hydrates from a server that has no opinion" expressible as "the server
 * answered with an empty pair" rather than as a special case in each stub.
 */
function patchedDefaultModel(init?: RequestInit): Record<string, unknown> {
  const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {}
  return {
    default_model: body.default_model ?? '',
    default_model_provider: body.default_model_provider ?? '',
  }
}

/**
 * Every PATCH the editor sent to an agent's settings resource, with the body it
 * sent. `url` is the bare path so the assertion does not depend on the API
 * host, and `body` is narrowed to the two default-model keys so an unrelated
 * settings write does not make this match by accident.
 */
function modelDefaultPatches(): Array<{ url: string; body: Record<string, unknown> }> {
  const mock = globalThis.fetch as unknown as { mock?: { calls: unknown[][] } }
  const raw = mock?.mock?.calls ?? []
  return raw.flatMap(([input, init]) => {
    const url = String(input)
    if (String((init as RequestInit)?.method || 'GET').toUpperCase() !== 'PATCH') return []
    if (!url.includes('/settings/')) return []
    const body = (init as RequestInit)?.body
    const parsed = typeof body === 'string' && body ? JSON.parse(body) : {}
    return [
      {
        url: url.slice(url.indexOf('/v1/agents/')),
        body: {
          default_model: parsed.default_model ?? '',
          default_model_provider: parsed.default_model_provider ?? '',
        },
      },
    ]
  })
}

/**
 * The agent settings resource.
 *
 * #1834 made this endpoint load-bearing for the editor's model controls: a pick
 * is PATCHed here and only mirrored into `AGENT_EDITS_KEY` once the server has
 * confirmed it. The catch-all below answers every URL with a blueprint list, so
 * without this branch the PATCH "succeeds" with a payload carrying no
 * `default_model` — which the writer correctly reads as *not stored*, and the
 * control correctly snaps back. A test that then asserts a local write is
 * asserting the absence of a server round-trip.
 */
function settingsResponse(body: Record<string, unknown>): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      object: 'agent_settings',
      new_chat_per_task: false,
      use_suggestions: false,
      command_allowlist: { allow: [], deny: [], ask: [] },
      mcp_tool_grants: [],
      mcp_tool_grants_set: false,
      default_model: '',
      default_model_provider: '',
      ...body,
    }),
  } as Response
}

function stubCatalog() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method || 'GET').toUpperCase()
      if (url.includes('/v1/agents/') && url.includes('/settings/')) {
        const sent =
          typeof init?.body === 'string' && init.body
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {}
        // Echo the pair back, which is what the real view does after a merge.
        return settingsResponse({
          default_model: sent.default_model ?? '',
          default_model_provider: sent.default_model_provider ?? '',
        })
      }
      if (url.includes('/v1/agents/') && url.includes('/skills')) {
        if (method === 'POST') {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              object: 'agent_skill',
              agent_id: 'codey',
              name: 'conventional-commit',
              description: 'Write a conventional commit.',
              instructions: 'Write a conventional commit message.',
              source: 'library',
            }),
          } as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'agent_skill_list',
            agent_id: 'codey',
            skills: [],
            gettingStarted: null,
            first_run_pending: false,
          }),
        } as Response
      }
      if (url.includes('/v1/skills')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [
              {
                name: 'conventional-commit',
                id: 'conventional-commit',
                description: 'Write a conventional commit.',
                path: 'skills/conventional-commit/SKILL.md',
                assets: [],
              },
            ],
          }),
        } as Response
      }
      if (url.includes('/v1/models')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            data: [{ id: 'default', object: 'model', created: 0, owned_by: 'swarm' }],
          }),
        } as Response
      }
      if (url.includes('/v1/blueprints') && url.includes('/source')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: 'blueprint not found' }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: catalog }),
      } as Response
    }),
  )
}

function renderEditor({
  isOpen = true,
  agentId = 'support',
}: {
  isOpen?: boolean
  agentId?: string
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const onClose = vi.fn()
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen={isOpen} onClose={onClose} agentId={agentId} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { ...view, onClose, client }
}

function EditorThenSettings({ agentId = 'support' }: { agentId?: string }) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsBlueprintId, setSettingsBlueprintId] = useState<string | null>(null)
  const [editorOpen, setEditorOpen] = useState(true)

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenSettingsDetail>).detail
      setSettingsBlueprintId(detail?.blueprintId ?? null)
      setSettingsOpen(true)
    }
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen)
  }, [])

  return (
    <ToastProvider>
      <AgentEditor isOpen={editorOpen} onClose={() => setEditorOpen(false)} agentId={agentId} />
      <SettingsSheet
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        blueprintId={settingsBlueprintId}
        initialSurface="operator"
      />
    </ToastProvider>
  )
}

describe('AgentEditor (REQ-58)', () => {
  afterEach(() => {
    localStorage.removeItem(AGENT_EDITS_KEY)
    localStorage.removeItem(AGENT_REMOTE_BINDINGS_KEY)
    resetAgentProfileCache()
    vi.unstubAllGlobals()
  })

  it('filters the actual inference catalog while preserving a saved read-only selection', async () => {
    stubCatalog()
    const fetchBase = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/v1/remotes')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            object: 'list', kinds: [],
            configured: [
              { id: 'sendable', kind: 'hermes', label: 'Sendable', title: 'Sendable', base_url: '/fixture/sendable', source: 'config', capabilities: { send: true } },
              { id: 'legacy', kind: 'hermes', label: 'Legacy', title: 'Legacy', base_url: '/fixture/legacy', source: 'config' },
              { id: 'blocked', kind: 'hermes', label: 'Blocked', title: 'Blocked', base_url: '/fixture/blocked', source: 'config', capabilities: { send: false } },
              { id: 'native-inventory', kind: 'orca-ide', label: 'Orca inventory', title: 'Orca inventory', base_url: '', source: 'config', capabilities: { send: true } },
              { id: 'other-inventory', kind: 'orca-ade', label: 'Other inventory', title: 'Other inventory', base_url: '', source: 'config', capabilities: { send: true } },
            ],
          }),
        } as Response
      }
      return fetchBase(input, init)
    }))
    saveInferenceList('codey', [{ kind: 'remote', id: 'native-inventory', label: 'Retained inventory selection' }])
    const saved = loadInferenceList('codey')
    renderEditor({ agentId: 'codey' })
    const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
    openEditorTab(/Model \/ Provider/i)
    const select = await within(dialog).findByRole('combobox', { name: 'Add inference option' })
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Legacy (remote)' })).toHaveValue('remote:legacy'))
    const values = within(select).getAllByRole('option').map(option => (option as HTMLOptionElement).value)
    expect(values).toContain('remote:sendable')
    expect(values).not.toContain('remote:blocked')
    expect(values).not.toContain('remote:native-inventory')
    expect(values).not.toContain('remote:other-inventory')
    expect(loadInferenceList('codey')).toEqual(saved)
    expect(within(dialog).getByTestId('inference-list-row')).toHaveAttribute('data-seat', 'remote:native-inventory')
    expect(modelDefaultPatches()).toEqual([])
  })

  it('moves selection and focus through vertical tabs with arrows, Home and End', async () => {
    stubCatalog()
    renderEditor()
    const nav = screen.getByTestId('agent-editor-tabs')
    const basics = within(nav).getByRole('tab', { name: 'Basics' })
    fireEvent.click(basics)
    basics.focus()
    fireEvent.keyDown(basics, { key: 'ArrowDown' })
    const subagents = within(nav).getByRole('tab', { name: 'Subagents' })
    expect(subagents).toHaveFocus()
    expect(subagents).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(subagents, { key: 'ArrowDown' })
    const routines = within(nav).getByRole('tab', { name: 'Routines' })
    expect(routines).toHaveFocus()
    expect(routines).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: 'Routines' })).toBeVisible()
    fireEvent.keyDown(routines, { key: 'End' })
    const advanced = within(nav).getByRole('tab', { name: 'Advanced' })
    expect(advanced).toHaveFocus()
    expect(advanced).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(advanced, { key: 'ArrowDown' })
    expect(basics).toHaveFocus()
    fireEvent.keyDown(basics, { key: 'ArrowUp' })
    expect(advanced).toHaveFocus()
    fireEvent.keyDown(advanced, { key: 'Home' })
    expect(basics).toHaveFocus()
    expect(within(nav).getAllByRole('tab').filter(tab => tab.tabIndex === 0)).toEqual([basics])
    expect(sessionStorage.getItem('swarm_agent_editor_tab')).toBe('basics')
  })

  it('keeps modified keys and panel input editing out of tab navigation', async () => {
    stubCatalog()
    renderEditor()
    const media = within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Media' })
    fireEvent.click(media)
    media.focus()
    expect(fireEvent.keyDown(media, { key: 'ArrowDown', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(media, { key: 'End', altKey: true })).toBe(true)
    expect(fireEvent.keyDown(media, { key: 'ArrowDown', isComposing: true })).toBe(true)
    expect(media).toHaveFocus()
    const prompt = screen.getByLabelText('Avatar prompt')
    fireEvent.change(prompt, { target: { value: 'An unfinished avatar idea' } })
    prompt.focus()
    expect(fireEvent.keyDown(prompt, { key: 'Home' })).toBe(true)
    expect(prompt).toHaveFocus()
    expect(media).toHaveAttribute('aria-selected', 'true')
  })

  it('uses a phone section chooser while preserving active section and drafts on resize', async () => {
    vi.stubGlobal('innerWidth', 390)
    stubCatalog()
    const view = renderEditor()
    const chooser = screen.getByRole('combobox', { name: 'Agent settings section' })
    expect(chooser).toHaveFocus()
    expect(within(chooser).getAllByRole('option')).toHaveLength(9)
    expect(within(chooser).getByRole('option', { name: 'Subagents' })).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    fireEvent.change(chooser, { target: { value: 'media' } })
    const prompt = screen.getByLabelText('Avatar prompt')
    fireEvent.change(prompt, { target: { value: 'Keep this unfinished idea' } })
    fireEvent.change(chooser, { target: { value: 'role' } })
    expect(screen.getByRole('tabpanel', { name: 'Role & wiring' })).toBeVisible()
    vi.stubGlobal('innerWidth', 768)
    act(() => window.dispatchEvent(new Event('resize')))
    expect(screen.queryByRole('combobox', { name: 'Agent settings section' })).not.toBeInTheDocument()
    const role = within(screen.getByTestId('agent-editor-tabs')).getByRole('tab', { name: 'Role & wiring' })
    expect(role).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(role, { key: 'ArrowDown' })
    expect(screen.getByLabelText('Avatar prompt')).toHaveValue('Keep this unfinished idea')
    vi.stubGlobal('innerWidth', 390)
    act(() => window.dispatchEvent(new Event('orientationchange')))
    expect(screen.getByRole('combobox', { name: 'Agent settings section' })).toHaveValue('media')
    view.unmount()
    act(() => window.dispatchEvent(new Event('resize')))
    expect(screen.queryByRole('dialog', { hidden: true })).not.toBeInTheDocument()
  })

  it('attaches a discovered skill on an API / Blueprint seat', async () => {
    stubCatalog()
    renderEditor({ agentId: 'codey' })
    const checkbox = await screen.findByTestId('agent-skill-conventional-commit')
    fireEvent.click(checkbox)
    await waitFor(() => {
      expect(loadAgentEdit('codey').skills).toEqual(['conventional-commit'])
    })
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) => {
      const url = String(input)
      return url.includes('/v1/agents/codey/skills') && String(init?.method || '').toUpperCase() === 'POST'
    })).toBe(true)
  })

  // D6: the seat id is the fallback recipe id. The generic API gateway has no
  // blueprint source, so fetching its personas 404s on every editor open.
  // The editor must not issue that request for `api_agent`.
  it('D6: does not fetch personas for the generic api_agent gateway', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        urls.push(url)
        if (url.includes('/v1/skills')) {
          return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
        }
        if (url.includes('/v1/models')) {
          return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
        }
        return { ok: true, status: 200, json: async () => ({ object: 'list', data: catalog }) } as Response
      }),
    )
    renderEditor({ agentId: 'api_agent' })
    await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
    await waitFor(() => {
      expect(urls.some((u) => u.includes('/v1/blueprints'))).toBe(true)
    })
    expect(urls.some((u) => u.includes('/v1/blueprints/api_agent/personas'))).toBe(false)
  })

  it('D6: still fetches personas for a real blueprint seat', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        urls.push(url)
        if (url.includes('/v1/skills')) {
          return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
        }
        if (url.includes('/v1/models')) {
          return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
        }
        if (url.includes('/personas')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'blueprint.personas', id: 'codey', count: 2, personas: [{ name: 'A' }, { name: 'B' }] }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({ object: 'list', data: catalog }) } as Response
      }),
    )
    renderEditor({ agentId: 'codey' })
    await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
    await waitFor(() => {
      expect(urls.some((u) => u.includes('/v1/blueprints/codey/personas'))).toBe(true)
    })
  })

  it('is agent-scoped: name, role, blueprint picker — no Remotes or System nav', async () => {
    stubCatalog()
    renderEditor()

    const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
    expect(dialog).toHaveClass('modal')
    // #1677: Name is click-to-edit, so the control present at rest is its
    // labelled trigger. The claim here is "the editor is agent-scoped and owns
    // a Name control", which is unchanged.
    expect(within(dialog).getByTestId('agent-field-name-trigger')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Role')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Blueprint')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Remote agents' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'System' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /CLI catalog/i })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('navigation', { name: 'Settings sections' })).not.toBeInTheDocument()
    expect(within(dialog).queryByText('Hermes')).not.toBeInTheDocument()
    openEditorTab(/Model \/ Provider/i)
    expect(await within(dialog).findByRole('button', { name: /Edit blueprint/i })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /Templates/i })).toBeInTheDocument()
  })

  it('REQ-170: when name equals the recipe, Blueprint is secondary Recipe meta', async () => {
    stubCatalog()
    renderEditor({ agentId: 'codey' })

    const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
    // #1677: Name is click-to-edit. Open it, confirm it is seeded with the
    // recipe name, then commit a new one and watch the Blueprint picker flip
    // from "Recipe meta" to a real selection — the behaviour under test.
    fireEvent.click(within(dialog).getByTestId('agent-field-name-trigger'))
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Name')).toHaveValue('Codey')
    })
    expect(within(dialog).getByTestId('blueprint-recipe-meta')).toHaveTextContent('Recipe: codey')
    expect(within(dialog).queryByText('Blueprint', { selector: 'label' })).not.toBeInTheDocument()
    expect(within(dialog).getByLabelText('Blueprint')).toHaveAttribute('data-recipe-id', 'codey')

    const nameEditor = within(dialog).getByLabelText('Name')
    fireEvent.change(nameEditor, { target: { value: 'Desk' } })
    fireEvent.keyDown(nameEditor, { key: 'Enter' })
    await waitFor(() => {
      expect(within(dialog).getByTestId('agent-field-name-trigger')).toHaveTextContent('Desk')
    })
    expect(within(dialog).queryByTestId('blueprint-recipe-meta')).not.toBeInTheDocument()
    expect(within(dialog).getByLabelText('Blueprint')).toBeInTheDocument()
  })

  it('assigns a blueprint from the picker and persists it on that agent', async () => {
    stubCatalog()
    renderEditor({ agentId: 'support' })

    openEditorTab(/Model \/ Provider/i)
    await chooseBlueprint('Codey')
    expect(assignedBlueprintId('support')).toBe('codey')
    expect(JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}').support.blueprintId).toBe(
      'codey',
    )
    expect(screen.getByLabelText('Blueprint')).toHaveAttribute('data-recipe-id', 'codey')
  })

  it('REQ-75: picking a gate fixture applies the Gate role; webui kind is absent', async () => {
    stubCatalog()
    renderEditor({ agentId: 'codey' })

    openEditorTab(/Model \/ Provider/i)
    const trigger = await screen.findByLabelText('Blueprint')
    await waitFor(() => expect(trigger).toBeEnabled())
    fireEvent.click(trigger)
    expect(await screen.findByRole('option', { name: /Fixture Gate/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Django Chat/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /Fixture Gate/ }))
    expect(assignedBlueprintId('codey')).toBe('fixture_gate')
    expect(loadAgentEdit('codey').role).toBe('gate')
    expect(screen.getByLabelText('Role')).toHaveValue('gate')
    expect(screen.getByTestId('role-override-rule').textContent).toMatch(/wins over the blueprint default/i)
  })

  it('REQ-75: editor role override survives a later blueprint re-pick', async () => {
    stubCatalog()
    renderEditor({ agentId: 'codey' })

    const roleSelect = await screen.findByLabelText('Role')
    fireEvent.change(roleSelect, { target: { value: 'skeptic' } })
    expect(loadAgentEdit('codey').roleOverridden).toBe(true)

    openEditorTab(/Model \/ Provider/i)
    await chooseBlueprint(/Fixture Gate/)
    expect(assignedBlueprintId('codey')).toBe('fixture_gate')
    expect(loadAgentEdit('codey').role).toBe('skeptic')
    expect(screen.getByLabelText('Role')).toHaveValue('skeptic')
  })

  it('Edit blueprint opens Settings → Blueprints with the assigned item selected', async () => {
    stubCatalog()
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <EditorThenSettings agentId="support" />
      </QueryClientProvider>,
    )

    openEditorTab(/Model \/ Provider/i)
    await chooseBlueprint('Codey')
    fireEvent.click(screen.getByRole('button', { name: /Edit blueprint/i }))

    const settings = await screen.findByRole('dialog', { name: 'Settings', hidden: true })
    const nav = within(settings).getByRole('navigation', { name: 'Settings sections' })
    expect(within(nav).getByRole('button', { name: 'Blueprints' })).toHaveClass('menu-active')
    expect(within(nav).getByRole('button', { name: 'Remote agents' })).toBeInTheDocument()

    const list = await within(settings).findByRole('list', { name: 'Blueprint catalog' })
    const selected = within(list).getByRole('button', { name: /^Codey/ })
    expect(selected).toHaveAttribute('aria-pressed', 'true')
    expect(within(list).getByRole('button', { name: /^Stewie/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  describe('AgentEditor role explanations & LLM override by kind (REQ-124)', () => {
    it('shows role explanation blurb and updates on change', async () => {
      stubCatalog()
      renderEditor({ agentId: 'codey' })

      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      const explanation = within(dialog).getByTestId('role-explanation')
      expect(explanation).toBeInTheDocument()
      expect(explanation.textContent).toMatch(/worker blueprint/i)

      const roleSelect = within(dialog).getByLabelText('Role')
      // Primary rather than support: support is retired — absorbed by Primary —
      // so it is no longer offered. What this test pins is that the blurb
      // tracks the *selected* role, which any offered role proves; the role it
      // used to use happened to be one the product has since retired.
      fireEvent.change(roleSelect, { target: { value: 'primary' } })
      expect(explanation.textContent).toMatch(/Primary is the day-to-day hub role, held by OS Bot by default/i)

      fireEvent.change(roleSelect, { target: { value: 'gate' } })
      expect(explanation.textContent).toMatch(/Gate is a YES\/NO/i)

      fireEvent.change(roleSelect, { target: { value: 'skeptic' } })
      expect(explanation.textContent).toMatch(/Skeptic is a bounded retry/i)

      fireEvent.change(roleSelect, { target: { value: 'suggestions' } })
      expect(explanation.textContent).toMatch(/quick-select/i)
    })

    it('remote agent: LLM override is disabled with explanation', async () => {
      stubCatalog()
      renderEditor({ agentId: 'remote-omb' })

      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)
      expect(within(dialog).getByText(/Remotes keep their own models/i)).toBeInTheDocument()
      expect(within(dialog).queryByRole('combobox', { name: /CLI override/i })).not.toBeInTheDocument()
      expect(within(dialog).queryByRole('combobox', { name: /API profile override/i })).not.toBeInTheDocument()
    })

    it('remote agent: requires picking a configured remote', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/v1/remotes')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                object: 'list',
                kinds: [{ id: 'omb', label: 'OpenMousBot' }],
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
                ],
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )
      renderEditor({ agentId: 'remote-omb' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)
      const select = await within(dialog).findByRole('combobox', { name: 'Remote' })
      expect(within(select).getByRole('option', { name: 'default' })).toBeInTheDocument()
      expect(within(select).getByRole('option', { name: 'OpenMousBot' })).toBeInTheDocument()
      expect(within(select).queryByRole('option', { name: 'No remotes' })).not.toBeInTheDocument()
    })

    it('CLI agent: renders CLIs and models, not agents from catalog', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.includes('/settings/')) {
            return settingsResponse(patchedDefaultModel(init))
          }
          if (url.includes('/v1/cli-agents/copilot/models/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                cli: 'copilot',
                models: ['gpt-4o', 'o1-mini'],
              }),
            } as Response
          }
          if (url.includes('/v1/cli-agents/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                clis: ['copilot', 'claude-cli'],
                native_consensus: {},
                catalog: {},
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )

      renderEditor({ agentId: 'cli_agent' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)

      const cliSelect = await within(dialog).findByRole('combobox', { name: 'CLI override' })
      expect(within(cliSelect).getByRole('option', { name: 'copilot' })).toBeInTheDocument()
      expect(within(cliSelect).getByRole('option', { name: 'claude-cli' })).toBeInTheDocument()
      // Agents must NOT be listed
      expect(within(cliSelect).queryByRole('option', { name: 'Codey' })).not.toBeInTheDocument()
      expect(within(cliSelect).queryByRole('option', { name: 'Stewie' })).not.toBeInTheDocument()

      const modelList = await openModelCatalog(dialog)
      await waitFor(() => {
        expect(modelRowIds(dialog)).toContain('gpt-4o')
      })
      expect(modelList.queryByTestId('os-model-row-Codey')).not.toBeInTheDocument()
      expect(modelList.queryByTestId('os-model-row-Stewie')).not.toBeInTheDocument()

      expect(within(dialog).getByTestId('default-llm-label')).toBeInTheDocument()
      expect(within(dialog).getByTestId('agent-workspace-binding')).toBeInTheDocument()
      expect(within(dialog).getByTestId('input-cli-folder')).toBeInTheDocument()
      expect(within(dialog).getByText(/Working directory for this CLI agent/i)).toBeInTheDocument()
      expect(within(dialog).getByTestId('toggle-workspaces')).toBeDisabled()

      // #1834: a model pick is a server write, so the bag is a *mirror* and
      // lands after the PATCH confirms — awaiting it is not loosening the
      // assertion, it is asserting the round-trip that now has to happen.
      fireEvent.change(cliSelect, { target: { value: 'copilot' } })
      // Already open from the assertion above, so this is the row click a user
      // makes — the write path below is the same one either way.
      fireEvent.click(modelList.getByTestId('os-model-row-gpt-4o'))
      fireEvent.change(within(dialog).getByTestId('input-cli-folder'), {
        target: { value: '/home/dev/tool' },
      })
      fireEvent.change(within(dialog).getByTestId('input-github-repo'), {
        target: { value: 'acme/app' },
      })
      await waitFor(() => {
        const row = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['cli_agent']
        expect(row?.llmOverride).toBe('gpt-4o')
      })
      const stored = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['cli_agent']
      expect(stored.cliOverride).toBe('copilot')
      expect(stored.folder).toBe('/home/dev/tool')
      expect(stored.githubRepo).toBe('acme/app')
      // The bag is a cache: the settings resource is where the value lives.
      expect(modelDefaultPatches()).toContainEqual({
        url: '/v1/agents/cli_agent/settings/',
        body: { default_model: 'gpt-4o', default_model_provider: '' },
      })
    })

    it('CLI agent: folder whitespace-only local edit does not block hydration from server settings', async () => {
      localStorage.setItem(
        AGENT_EDITS_KEY,
        JSON.stringify({
          cli_agent: { folder: '   ' },
        }),
      )
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/settings/')) {
            return settingsResponse({ folder: '/server/path/workspace' })
          }
          if (url.includes('/v1/cli-agents/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ clis: ['copilot'], native_consensus: {}, catalog: {} }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )

      renderEditor({ agentId: 'cli_agent' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Advanced/i)

      const folderInput = await within(dialog).findByTestId('input-cli-folder')
      await waitFor(() => {
        expect(folderInput).toHaveValue('/server/path/workspace')
      })

      fireEvent.change(folderInput, {
        target: { value: '   /new/workspace/path   ' },
      })
      await waitFor(() => {
        const stored = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['cli_agent']
        expect(stored?.folder).toBe('/new/workspace/path')
      })
    })

    it('CLI agent: model options come only from the CLI probe, never LLM profiles', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/v1/cli-agents/copilot/models/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ cli: 'copilot', models: ['gpt-4o', 'o1-mini'] }),
            } as Response
          }
          if (url.includes('/v1/cli-agents/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                clis: ['copilot'],
                native_consensus: {},
                catalog: {},
              }),
            } as Response
          }
          if (url.includes('/v1/llm-profiles/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                object: 'llm_profiles',
                profiles: [
                  { id: 'orchestration', name: 'User chat', model: 'litellm/orchestration' },
                ],
                default_llm_profile: 'orchestration',
                task_llm_profiles: {},
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )

      renderEditor({ agentId: 'cli_agent' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)

      const modelList = await openModelCatalog(dialog)
      await waitFor(() => {
        expect(modelRowIds(dialog)).toContain('gpt-4o')
      })
      // API / LLM-profile ids are a different namespace and must never leak
      // into the CLI model dropdown (#612).
      expect(
        modelList.queryByTestId('os-model-row-litellm/orchestration'),
      ).not.toBeInTheDocument()
      expect(modelList.queryByTestId('os-model-row-orchestration')).not.toBeInTheDocument()
    })

    it('API agent: renders profiles and models, not agents from catalog', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.includes('/settings/')) {
            return settingsResponse(patchedDefaultModel(init))
          }
          if (url.includes('/v1/llm-profiles/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                object: 'llm_profiles',
                profiles: [
                  { id: 'custom-profile', name: 'Custom Profile', model: 'gpt-4o' },
                ],
                default_llm_profile: 'orchestration',
                task_llm_profiles: {},
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )

      renderEditor({ agentId: 'codey' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)

      const profileSelect = await within(dialog).findByRole('combobox', { name: 'API profile override' })
      expect(within(profileSelect).getByRole('option', { name: /User chat \/ orchestration/i })).toBeInTheDocument()
      expect(within(profileSelect).getByRole('option', { name: 'Custom Profile' })).toBeInTheDocument()

      const modelList = await openModelCatalog(dialog)
      expect(modelRowIds(dialog)).toContain('gpt-4o')
      // Bug fixed: Agent names filtered out
      expect(modelList.queryByTestId('os-model-row-codey')).not.toBeInTheDocument()
      expect(modelList.queryByTestId('os-model-row-stewie')).not.toBeInTheDocument()

      expect(within(dialog).getByTestId('default-llm-label')).toHaveTextContent(/Default would be:\s*orchestration/i)
      expect(within(dialog).getByTestId('agent-workspace-binding')).toHaveAttribute(
        'data-workspace-kind',
        'api',
      )
      expect(within(dialog).getByTestId('workspace-kind-stub')).toBeInTheDocument()

      // #1834: the profile and the model are ONE default, written to the settings
      // resource and mirrored into the bag only once the server has taken it.
      fireEvent.change(profileSelect, { target: { value: 'custom-profile' } })
      fireEvent.click(modelList.getByTestId('os-model-row-gpt-4o'))
      await waitFor(() => {
        const row = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['codey']
        expect(row?.llmOverride).toBe('gpt-4o')
      })
      const stored = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['codey']
      expect(stored.profileOverride).toBe('custom-profile')
      expect(modelDefaultPatches()).toContainEqual({
        url: '/v1/agents/codey/settings/',
        body: { default_model: 'gpt-4o', default_model_provider: 'custom-profile' },
      })

      // Clear restores default. `validate_agent_default` refuses a provider with
      // no model, so clearing EITHER half has to clear the pair — otherwise
      // "inherit" is unreachable and the save is rejected. #1819 moved "clear"
      // out of a `<select>`'s empty `<option>` and onto its own control, because a
      // searchable catalog has no row to spare for a fake model; the claim is
      // unchanged, so the assertion is.
      fireEvent.change(profileSelect, { target: { value: '' } })
      // The pick above closed the catalog, and the control only exists while it is
      // open — which is the same as the old dropdown, whose empty entry was only
      // reachable with the list showing.
      await openModelCatalog(dialog)
      fireEvent.click(within(dialog).getByTestId('agent-model-catalog-inherit'))
      await waitFor(() => {
        expect(modelDefaultPatches()).toContainEqual({
          url: '/v1/agents/codey/settings/',
          body: { default_model: '', default_model_provider: '' },
        })
      })
      await waitFor(() => {
        const cleared = JSON.parse(localStorage.getItem(AGENT_EDITS_KEY) || '{}')['codey']
        expect(cleared?.profileOverride).toBeUndefined()
        expect(cleared?.llmOverride).toBeUndefined()
      })
    })

    it('API agent: CLI/remote profile rows never reach the API controls', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/v1/llm-profiles/')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                object: 'llm_profiles',
                profiles: [
                  {
                    id: 'custom-profile',
                    name: 'Custom Profile',
                    model: 'gpt-4o',
                    source: 'config',
                    namespace: 'api',
                  },
                  { id: 'agy', name: 'agy-cli', source: 'cli', namespace: 'cli' },
                  {
                    id: 'opencode-go/x',
                    model: 'opencode-go/x',
                    source: 'list_models',
                    namespace: 'cli',
                  },
                  { id: 'hermes', name: 'hermes-remote', source: 'remote', namespace: 'remote' },
                ],
                default_llm_profile: 'orchestration',
                task_llm_profiles: {},
              }),
            } as Response
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ object: 'list', data: catalog }),
          } as Response
        }),
      )

      renderEditor({ agentId: 'codey' })
      const dialog = await screen.findByRole('dialog', { name: /Edit /i, hidden: true })
      openEditorTab(/Model \/ Provider/i)

      const profileSelect = await within(dialog).findByRole('combobox', {
        name: 'API profile override',
      })
      const modelList = await openModelCatalog(dialog)
      await waitFor(() => {
        expect(
          within(profileSelect).getByRole('option', { name: 'Custom Profile' }),
        ).toBeInTheDocument()
      })
      expect(within(profileSelect).queryByRole('option', { name: 'agy-cli' })).not.toBeInTheDocument()
      expect(
        within(profileSelect).queryByRole('option', { name: 'hermes-remote' }),
      ).not.toBeInTheDocument()
      // A CLI seat's model id is a different namespace and must never reach an
      // API seat's model catalog either.
      expect(
        modelList.queryByTestId('os-model-row-opencode-go/x'),
      ).not.toBeInTheDocument()
    })
  })
})

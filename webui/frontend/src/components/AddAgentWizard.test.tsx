import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AddAgentWizard from './AddAgentWizard'
import * as api from '../lib/api'
import { OPENMOUSBOT_LABEL } from '../lib/remotesCatalog'
import * as agentEdits from '../lib/agentEdits'
import type { Company } from '../lib/api/types'

function renderWizard(props: Partial<Parameters<typeof AddAgentWizard>[0]> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const onClose = vi.fn()
  const onCreated = vi.fn()
  const onSelectAgent = vi.fn()

  const view = render(
    <QueryClientProvider client={queryClient}>
      <AddAgentWizard
        isOpen={true}
        onClose={onClose}
        onCreated={onCreated}
        onSelectAgent={onSelectAgent}
        {...props}
      />
    </QueryClientProvider>,
  )

  return { ...view, onClose, onCreated, onSelectAgent, queryClient }
}

/**
 * #2096 — the system instruction moved behind a collapsed disclosure, in this
 * host exactly as in the edit pane. Every test that types a prompt has to open
 * it first, which is the cost of the reordering made visible: a field that was
 * three rows down is now one disclosure away.
 *
 * The click is on the summary and the assertion is on the `<details>`' own
 * `open` attribute, so this passes only if the disclosure is genuinely operable
 * — a test that poked `details.open = true` directly would pass whether or not
 * an operator could ever reach the field.
 */
function openAdvanced() {
  const disclosure = screen.getByTestId('agent-identity-advanced')
  expect(disclosure).not.toHaveAttribute('open')
  fireEvent.click(within(disclosure).getByText('Advanced'))
  expect(disclosure).toHaveAttribute('open')
  return disclosure
}

describe('AddAgentWizard (REQ-109, REQ-165, REQ-167)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    vi.spyOn(api, 'fetchBlueprints').mockResolvedValue({ object: 'list', data: [] })
    vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({ object: 'list', data: [] })
    vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({
      clis: [],
      native_consensus: {},
      catalog: {},
      rail: [],
      remote: {
        opencode: { capability: 'serve', how: 'serve', default_port: 4096 },
        kilocode: { capability: 'serve', how: 'serve', default_port: 4096 },
        grok: { capability: 'none', how: 'none' },
      },
      remote_boxes: [{ id: 'gpu-box', host: 'dev-gpu.lan', port: 4096 }],
    })
    vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
      object: 'list',
      kinds: [{ id: 'omb', label: 'OpenMousBot' }],
      configured: [],
      data: [],
    })
    vi.spyOn(api, 'fetchCompanies').mockResolvedValue({
      object: 'list',
      data: [
        {
          object: 'company',
          id: 'acme-id',
          name: 'Acme',
          slug: 'acme',
          model_policy: {
            mode: 'allow_all',
            allowed_models: [],
            denied_models: [],
            default_model: '',
          },
          default_model: '',
        },
      ],
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('renders four agent kinds; Remote tab lists impls, not a Herdr kind', async () => {
    renderWizard()

    expect(screen.getByTestId('add-agent-wizard')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-cli')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-api')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-blueprint')).toBeInTheDocument()
    expect(screen.getByTestId('kind-option-blueprint')).toHaveTextContent('Blueprint')
    expect(screen.getByTestId('kind-option-remote')).toBeInTheDocument()
    expect(screen.queryByTestId('kind-option-herdr')).not.toBeInTheDocument()
    expect(screen.getByTestId('kind-option-remote')).toHaveTextContent('Remote')

    fireEvent.click(screen.getByTestId('kind-option-remote'))
    const implSelect = await screen.findByTestId('select-remote-kind')
    expect(within(implSelect).getByRole('option', { name: OPENMOUSBOT_LABEL })).toBeInTheDocument()
    expect(within(implSelect).getByRole('option', { name: 'Hermes' })).toBeInTheDocument()
    expect(within(implSelect).getByRole('option', { name: 'Herdr' })).toBeInTheDocument()
    expect(within(implSelect).queryByRole('option', { name: 'Generic Remote Agent' })).not.toBeInTheDocument()
    expect(screen.queryByText(/^OMB$/)).not.toBeInTheDocument()
  })

  it.each([false, true])('opens Orca settings without creating a dispatch seat (configured: %s)', async (configured) => {
    const rows = configured ? [{
      id: 'orca-local',
      kind: 'orca',
      title: 'Local Orca',
      base_url: '',
      configured: true,
      usable: true,
      capabilities: { send: false },
    }] : []
    vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
      object: 'list', kinds: [{ id: 'orca', label: 'Orca' }], configured: rows, data: rows,
    })
    const createRemote = vi.spyOn(api, 'createRemote')
    const openSettings = vi.fn()
    window.addEventListener('swarm:open-settings', openSettings)
    try {
      const { onCreated } = renderWizard()
      fireEvent.click(screen.getByTestId('kind-option-remote'))
      const type = screen.getByRole('combobox', { name: 'Remote type' })
      expect(within(type).getAllByRole('option', { name: 'Orca' })).toHaveLength(1)
      fireEvent.change(type, { target: { value: 'orca' } })
      expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument()
      expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
      expect(screen.queryByTestId('company-attach-field')).not.toBeInTheDocument()
      const settings = screen.getByRole('button', { name: 'Open Remote settings' })
      await waitFor(() => expect(settings).toBeEnabled())
      fireEvent.click(settings)
      expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({
        detail: { section: 'remotes', remoteId: configured ? 'orca-local' : undefined, addRemote: !configured },
      }))
      expect(createRemote).not.toHaveBeenCalled()
      expect(onCreated).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('swarm:open-settings', openSettings)
    }
  })

  it('shows manage surface on choosing CLI or API, with empty state when none exist', () => {
    renderWizard()

    // Select CLI kind -> shows manage surface
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    expect(screen.getByTestId('manage-agent-surface')).toBeInTheDocument()
    expect(screen.getByText(/No CLI agents yet/i)).toBeInTheDocument()
    expect(screen.getByTestId('empty-add-btn')).toBeInTheDocument()
  })

  it('navigates to configure form from empty manage state and cancels back', () => {
    const { onClose, onCreated } = renderWizard()

    // Select CLI kind to see manage surface
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    expect(screen.getByTestId('empty-add-btn')).toBeInTheDocument()

    // Click Add CLI Agent
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()

    // Click Cancel returns to manage surface (Cancel leaves no changes)
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.getByTestId('manage-agent-surface')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('creates a CLI agent with optional Folder field on happy-path submit', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      id: 'custom_cli_agent',
      name: 'My CLI Tool',
      description: 'CLI: custom-tool',
      category: 'cli',
      tags: ['cli'],
      requirements: '',
      code: '# CLI agent: My CLI Tool\n# Command: custom-tool\n# Folder: /home/dev/tool\n',
      required_mcp_servers: [],
      env_vars: [],
    })

    const { onCreated, onClose } = renderWizard()

    // Select CLI -> manage surface -> Add new
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(screen.getByTestId('input-cli-name')).toBeInTheDocument()

    expect(screen.getByTestId('agent-workspace-binding')).toBeInTheDocument()
    expect(screen.getByTestId('input-cli-folder')).toBeInTheDocument()
    expect(screen.getByText(/Working directory for this CLI agent/i)).toBeInTheDocument()
    expect(screen.getByTestId('input-github-repo')).toBeInTheDocument()
    expect(screen.getByTestId('toggle-workspaces')).toBeDisabled()

    // Fill in inputs
    fireEvent.change(screen.getByTestId('input-cli-name'), {
      target: { value: 'My CLI Tool' },
    })
    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: 'custom-tool' },
    })
    fireEvent.change(screen.getByTestId('input-cli-folder'), {
      target: { value: '/home/dev/tool' },
    })
    fireEvent.change(screen.getByTestId('input-github-repo'), {
      target: { value: 'acme/app' },
    })

    // Submit
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'My CLI Tool',
          category: 'cli',
          kind: 'cli',
          command: 'custom-tool',
          rail: true,
          source: 'add-agent',
          company_id: 'acme-id',
          code: expect.stringContaining('# Folder: /home/dev/tool'),
        }),
      )
      expect(onCreated).toHaveBeenCalledWith({
        id: 'custom_cli_agent',
        name: 'My CLI Tool',
        kind: 'cli',
      })
      expect(onClose).toHaveBeenCalled()
      expect(agentEdits.loadAgentEdit('custom_cli_agent')).toEqual(
        expect.objectContaining({
          folder: '/home/dev/tool',
          githubRepo: 'acme/app',
        }),
      )
    })
  })

  it('gates remote connection fields on catalog capability', async () => {
    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))

    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: 'grok -p' },
    })
    expect(screen.queryByTestId('cli-remote-connection')).not.toBeInTheDocument()

    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: 'opencode' },
    })
    expect(await screen.findByTestId('cli-remote-connection')).toBeInTheDocument()
    expect(screen.getByTestId('input-cli-remote-host')).toBeInTheDocument()
    expect(await screen.findByTestId('select-cli-remote-box')).toBeInTheDocument()
  })

  it('seeds the command from a detected CLI and shows its resolved path', async () => {
    vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({
      clis: ['opencode'],
      discovered: ['opencode'],
      installed: ['opencode'],
      configured: [],
      paths: { opencode: '/home/u/.opencode/bin/opencode' },
      native_consensus: {},
      catalog: {},
      rail: [],
    })

    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))

    const select = await screen.findByTestId('select-cli-command')
    expect(
      within(select).getByRole('option', { name: /opencode/ }),
    ).toHaveTextContent('/home/u/.opencode/bin/opencode')

    fireEvent.change(select, { target: { value: 'opencode' } })
    expect(screen.getByTestId('input-cli-command')).toHaveValue('opencode')
    expect(await screen.findByTestId('cli-detected-path')).toHaveTextContent(
      '/home/u/.opencode/bin/opencode',
    )
  })

  it('persists remote endpoint when adding a capable CLI', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      id: 'remote_opencode',
      name: 'GPU OpenCode',
      description: 'CLI: opencode',
      category: 'cli',
      tags: ['cli'],
      requirements: '',
      code: '# CLI agent: GPU OpenCode\n# Command: opencode\n',
      required_mcp_servers: [],
      env_vars: [],
    })

    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    fireEvent.change(screen.getByTestId('input-cli-name'), {
      target: { value: 'GPU OpenCode' },
    })
    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: 'opencode' },
    })
    fireEvent.change(await screen.findByTestId('input-cli-remote-host'), {
      target: { value: 'dev-gpu.lan' },
    })
    fireEvent.change(screen.getByTestId('input-cli-remote-port'), {
      target: { value: '4096' },
    })
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          command: 'opencode',
          remote: expect.objectContaining({ host: 'dev-gpu.lan', port: 4096 }),
        }),
      )
    })
  })

  it('creates a Blueprint agent on happy-path submit', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      id: 'custom_bp_agent',
      name: 'Release Captain',
      description: 'Coordinates releases',
      category: 'blueprint',
      tags: ['blueprint'],
      requirements: '',
      code: '# Blueprint: Release Captain\n',
      required_mcp_servers: [],
      env_vars: [],
    })

    const { onCreated, onClose } = renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-blueprint'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(screen.getByTestId('input-blueprint-name')).toBeInTheDocument()
    // Collapsed by default, on this host as on the edit host. Asserted before
    // it is opened so a body that shipped open would fail here rather than
    // quietly making every later assertion pass.
    expect(screen.getByTestId('agent-identity-advanced')).not.toHaveAttribute('open')
    openAdvanced()
    expect(screen.getByTestId('agent-identity-instructions')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('input-blueprint-name'), {
      target: { value: 'Release Captain' },
    })

    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Release Captain',
          category: 'blueprint',
          kind: 'blueprint',
          rail: true,
          source: 'add-agent',
          company_id: 'acme-id',
        }),
      )
      expect(onCreated).toHaveBeenCalledWith({
        id: 'custom_bp_agent',
        name: 'Release Captain',
        kind: 'blueprint',
      })
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('blocks create when no Company exists', async () => {
    vi.spyOn(api, 'fetchCompanies').mockResolvedValue({ object: 'list', data: [] })
    const createSpy = vi.spyOn(api, 'createCustomBlueprint')
    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(await screen.findByTestId('company-required-hint')).toBeInTheDocument()
    expect(screen.getByTestId('submit-create-agent')).toBeDisabled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('shows inline error on invalid folder path format', () => {
    renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))

    // Type invalid folder path with wildcard character
    fireEvent.change(screen.getByTestId('input-cli-folder'), {
      target: { value: '/invalid/*/path' },
    })

    expect(screen.getByTestId('folder-error')).toBeInTheDocument()
    expect(screen.getByTestId('submit-create-agent')).toBeDisabled()
  })

  it('shows inline repo format error and coming-soon workspace chrome on CLI', () => {
    renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))

    expect(screen.getByTestId('workspace-folder-empty')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('input-github-repo'), {
      target: { value: 'not a repo' },
    })
    expect(screen.getByTestId('repo-error')).toBeInTheDocument()
    expect(screen.getByTestId('submit-create-agent')).toBeDisabled()
    expect(screen.getByTestId('toggle-workspaces')).toBeDisabled()
  })

  it('shows coming-soon workspace stub on API and Remote kinds', () => {
    renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(screen.getByTestId('agent-workspace-binding')).toHaveAttribute(
      'data-workspace-kind',
      'api',
    )
    expect(screen.getByTestId('workspace-kind-stub')).toBeInTheDocument()
    expect(screen.queryByTestId('input-cli-folder')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('kind-option-remote'))
    expect(screen.getByTestId('agent-workspace-binding')).toHaveAttribute(
      'data-workspace-kind',
      'remote',
    )
    expect(screen.getByTestId('workspace-kind-stub')).toBeInTheDocument()
  })

  it('creates an API agent on happy-path submit', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      id: 'api_researcher',
      name: 'Researcher',
      description: 'Deep market research',
      category: 'ai_assistants',
      tags: ['api'],
      requirements: '',
      code: 'You are a researcher',
      required_mcp_servers: [],
      env_vars: [],
    })

    const { onCreated, onClose } = renderWizard()

    // Select API -> manage surface -> Add new
    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    expect(screen.getByTestId('input-api-name')).toBeInTheDocument()

    // Fill in inputs
    fireEvent.change(screen.getByTestId('input-api-name'), {
      target: { value: 'Researcher' },
    })
    fireEvent.change(screen.getByTestId('agent-identity-instructions'), {
      target: { value: 'You are a researcher' },
    })

    // Submit
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Researcher',
          category: 'ai_assistants',
          kind: 'api',
          rail: true,
          source: 'add-agent',
        }),
      )
      expect(onCreated).toHaveBeenCalledWith({
        id: 'api_researcher',
        name: 'Researcher',
        kind: 'api',
      })
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('lists existing agents with Open and Edit actions', async () => {
    vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
      object: 'list',
      data: [
        {
          id: 'custom_cli_1',
          name: 'My Custom CLI',
          description: 'CLI tool',
          category: 'cli',
          tags: ['cli'],
          requirements: '',
          code: '# CLI agent: My Custom CLI\n# Command: my-cli\n# Folder: /tmp/my-cli\n',
          required_mcp_servers: [],
          env_vars: [],
        },
      ],
    })

    const { onSelectAgent, onClose } = renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-cli'))

    await waitFor(() => {
      expect(screen.getByTestId('manage-agent-list')).toBeInTheDocument()
      expect(screen.getByText('My Custom CLI')).toBeInTheDocument()
      expect(screen.getByTestId('open-agent-custom_cli_1')).toBeInTheDocument()
      expect(screen.getByTestId('edit-agent-custom_cli_1')).toBeInTheDocument()
    })

    // Click Open -> selects agent and closes
    fireEvent.click(screen.getByTestId('open-agent-custom_cli_1'))
    expect(onSelectAgent).toHaveBeenCalledWith('custom_cli_1')
    expect(onClose).toHaveBeenCalled()
  })

  it('edits an existing agent and saves changes', async () => {
    vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
      object: 'list',
      data: [
        {
          id: 'custom_cli_1',
          name: 'My Custom CLI',
          description: 'CLI tool',
          category: 'cli',
          tags: ['cli'],
          requirements: '',
          code: '# CLI agent: My Custom CLI\n# Command: my-cli\n# Folder: /tmp/my-cli\n',
          required_mcp_servers: [],
          env_vars: [],
        },
      ],
    })

    const updateSpy = vi.spyOn(api, 'updateCustomBlueprint').mockResolvedValue({
      id: 'custom_cli_1',
      name: 'Updated CLI Tool',
      description: 'Updated description',
      category: 'cli',
      tags: ['cli'],
      requirements: '',
      code: '# CLI agent: Updated CLI Tool\n# Command: updated-cli\n# Folder: /home/repo\n',
      required_mcp_servers: [],
      env_vars: [],
    })

    renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-cli'))

    await waitFor(() => {
      expect(screen.getByTestId('edit-agent-custom_cli_1')).toBeInTheDocument()
    })

    // Click Edit
    fireEvent.click(screen.getByTestId('edit-agent-custom_cli_1'))
    expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()
    expect(screen.getByTestId('input-cli-name')).toHaveValue('My Custom CLI')

    // Modify fields
    fireEvent.change(screen.getByTestId('input-cli-name'), {
      target: { value: 'Updated CLI Tool' },
    })
    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: 'updated-cli' },
    })
    fireEvent.change(screen.getByTestId('input-cli-folder'), {
      target: { value: '/home/repo' },
    })

    // Save changes
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        'custom_cli_1',
        expect.objectContaining({
          name: 'Updated CLI Tool',
          code: expect.stringContaining('# Folder: /home/repo'),
        }),
      )
      // Returns to manage surface
      expect(screen.getByTestId('manage-agent-surface')).toBeInTheDocument()
    })
  })

  it('connects a Remote agent on happy-path submit', async () => {
    const createRemoteSpy = vi.spyOn(api, 'createRemote').mockResolvedValue({
      id: 'omb-remote-1',
      kind: 'omb',
      base_url: 'http://localhost:8000',
      agents: [],
      configured: true,
      created: 123456,
      object: 'remote',
    } as any)

    const { onCreated, onClose } = renderWizard()

    // Select Remote -> configure form
    fireEvent.click(screen.getByTestId('kind-option-remote'))
    expect(screen.getByTestId('input-remote-url')).toBeInTheDocument()

    // Fill in URL
    fireEvent.change(screen.getByTestId('input-remote-url'), {
      target: { value: 'http://localhost:8000' },
    })

    // Submit
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(createRemoteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'omb',
          base_url: 'http://localhost:8000',
        }),
      )
      expect(onCreated).toHaveBeenCalledWith({
        id: 'omb-remote-1',
        name: OPENMOUSBOT_LABEL,
        kind: 'remote',
      })
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('requires picking a configured remote when remotes already exist', async () => {
    vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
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
    })
    const createRemoteSpy = vi.spyOn(api, 'createRemote')
    const { onCreated, onClose } = renderWizard()

    fireEvent.click(screen.getByTestId('kind-option-remote'))
    const select = await screen.findByRole('combobox', { name: 'Remote' })
    expect(within(select).getByRole('option', { name: 'default' })).toBeInTheDocument()
    // REQ-184: Add-new fields are visible on the same tab alongside configured remotes
    expect(screen.getByTestId('input-remote-url')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('submit-create-agent'))
    expect(await screen.findByText(/Select a configured remote/i)).toBeInTheDocument()
    expect(createRemoteSpy).not.toHaveBeenCalled()

    fireEvent.change(select, { target: { value: 'omb' } })
    fireEvent.click(screen.getByTestId('submit-create-agent'))
    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith({
        id: 'omb',
        name: 'OpenMousBot',
        kind: 'remote',
      })
      expect(onClose).toHaveBeenCalled()
    })
    expect(createRemoteSpy).not.toHaveBeenCalled()
  })

  describe('REQ-184: Add-agent wizard tabs + manage + create on same view', () => {
    it('switches between tabs and shows both existing list and create section on each tab', async () => {
      vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'custom_cli_tool',
            name: 'CLI Helper',
            description: 'Helper binary',
            category: 'cli',
            tags: ['cli'],
            requirements: '',
            code: '# CLI agent: CLI Helper\n# Command: cli-helper\n',
            required_mcp_servers: [],
            env_vars: [],
          },
          {
            id: 'custom_api_assistant',
            name: 'API Assistant',
            description: 'Assistant bot',
            category: 'ai_assistants',
            tags: ['api'],
            requirements: '',
            code: 'Instructions',
            required_mcp_servers: [],
            env_vars: [],
          },
        ],
      })
      vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
        object: 'list',
        kinds: [{ id: 'omb', label: 'OpenMousBot' }],
        configured: [
          {
            id: 'omb_remote',
            kind: 'omb',
            label: 'OpenMousBot Live',
            title: 'OpenMousBot Live',
            host_label: '',
            base_url: 'http://127.0.0.1:8802',
            source: 'config',
          },
        ],
      })

      renderWizard()

      // 1. Initial tab is CLI: has tabs, manage section with existing CLI item, and create form
      expect(screen.getByTestId('kind-option-cli')).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByTestId('manage-agent-surface')).toBeInTheDocument()
      await waitFor(() => {
        expect(screen.getByText('CLI Helper')).toBeInTheDocument()
      })
      expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()
      expect(screen.getByTestId('input-cli-name')).toBeInTheDocument()

      // 2. Switch to API tab: shows API existing item and API create form
      fireEvent.click(screen.getByTestId('kind-option-api'))
      expect(screen.getByTestId('kind-option-api')).toHaveAttribute('aria-selected', 'true')
      await waitFor(() => {
        expect(screen.getByText('API Assistant')).toBeInTheDocument()
      })
      expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()
      expect(screen.getByTestId('input-api-name')).toBeInTheDocument()

      // 3. Switch to Remote tab: shows configured remote item, OpenMousBot copy, and remote inputs
      fireEvent.click(screen.getByTestId('kind-option-remote'))
      expect(screen.getByTestId('kind-option-remote')).toHaveAttribute('aria-selected', 'true')
      await waitFor(() => {
        expect(screen.getByTestId('agent-row-omb_remote')).toBeInTheDocument()
      })
      expect(screen.getByTestId('input-remote-url')).toBeInTheDocument()
      expect(screen.getByTestId('select-remote-kind')).toBeInTheDocument()
      expect(screen.queryByText(/^OMB$/)).not.toBeInTheDocument()
    })

    it('allows canceling edit mode to return to create mode without closing modal', async () => {
      vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'custom_cli_1',
            name: 'Tool One',
            description: 'Tool',
            category: 'cli',
            tags: ['cli'],
            requirements: '',
            code: '# CLI agent: Tool One\n# Command: tool-one\n',
            required_mcp_servers: [],
            env_vars: [],
          },
        ],
      })

      const { onClose } = renderWizard()

      await waitFor(() => {
        expect(screen.getByTestId('edit-agent-custom_cli_1')).toBeInTheDocument()
      })

      // Click Edit
      fireEvent.click(screen.getByTestId('edit-agent-custom_cli_1'))
      expect(screen.getByTestId('cancel-edit-btn')).toBeInTheDocument()
      expect(screen.getByTestId('input-cli-name')).toHaveValue('Tool One')

      // Click Cancel edit
      fireEvent.click(screen.getByTestId('cancel-edit-btn'))
      expect(screen.queryByTestId('cancel-edit-btn')).not.toBeInTheDocument()
      expect(screen.getByTestId('input-cli-name')).toHaveValue('')
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  it('REQ-171B: shows an honest error when CLI create is rejected without a command', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockRejectedValue(
      new api.ApiError(
        400,
        'CLI command is required. Enter a binary or command the AGENTS rail can list, or choose API instead.',
      ),
    )

    const { onCreated } = renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-cli'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    fireEvent.change(screen.getByTestId('input-cli-name'), {
      target: { value: 'Blank CLI' },
    })
    fireEvent.change(screen.getByTestId('input-cli-command'), {
      target: { value: '   ' },
    })
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(screen.getByText(/CLI command or binary is required/i)).toBeInTheDocument()
    })
    expect(createSpy).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('REQ-171B: surfaces backend kind-rejected copy', async () => {
    vi.spyOn(api, 'createCustomBlueprint').mockRejectedValue(
      new api.ApiError(
        400,
        'Add-agent custom seats only support CLI or API. Use Remotes for remote harnesses.',
      ),
    )

    const { onCreated } = renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    fireEvent.change(screen.getByTestId('input-api-name'), {
      target: { value: 'Bad Kind' },
    })
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => {
      expect(
        screen.getByText(/Add-agent custom seats only support CLI or API/i),
      ).toBeInTheDocument()
    })
    expect(onCreated).not.toHaveBeenCalled()
  })

  describe('issue #68: group by provider with counts, filter on click', () => {
    it('CLI tab lists detected providers with counts and click filters (clearable)', async () => {
      vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({
        clis: ['agy', 'claude', 'grok'],
        discovered: ['grok', 'claude'],
        installed: ['grok', 'claude'],
        configured: ['grok'],
        native_consensus: {},
        catalog: {},
        rail: [],
      })
      vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'cli_grok_1',
            name: 'Grok Coder',
            description: 'CLI: grok',
            category: 'cli',
            tags: ['cli'],
            requirements: '',
            code: '# CLI agent: Grok Coder\n# Command: grok\n',
            required_mcp_servers: [],
            env_vars: [],
          },
          {
            id: 'cli_claude_1',
            name: 'Claude Coder',
            description: 'CLI: claude',
            category: 'cli',
            tags: ['cli'],
            requirements: '',
            code: '# CLI agent: Claude Coder\n# Command: claude\n',
            required_mcp_servers: [],
            env_vars: [],
          },
        ],
      })

      renderWizard()
      fireEvent.click(screen.getByTestId('kind-option-cli'))

      await waitFor(() => {
        expect(screen.getByTestId('manage-agent-groups')).toBeInTheDocument()
        expect(screen.getByTestId('agent-group-grok')).toHaveTextContent('grok')
        expect(screen.getByTestId('agent-group-count-grok')).toHaveTextContent('1')
        expect(screen.getByTestId('agent-group-count-claude')).toHaveTextContent('1')
        expect(screen.getByText('Grok Coder')).toBeInTheDocument()
        expect(screen.getByText('Claude Coder')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByTestId('agent-group-grok'))
      expect(screen.getByTestId('agent-group-grok')).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByText('Grok Coder')).toBeInTheDocument()
      expect(screen.queryByText('Claude Coder')).not.toBeInTheDocument()
      expect(screen.getByTestId('clear-group-filter')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('clear-group-filter'))
      expect(screen.getByText('Grok Coder')).toBeInTheDocument()
      expect(screen.getByText('Claude Coder')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('agent-group-claude'))
      expect(screen.queryByText('Grok Coder')).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId('agent-group-claude'))
      expect(screen.getByText('Grok Coder')).toBeInTheDocument()
      expect(screen.getByText('Claude Coder')).toBeInTheDocument()
    })

    it('API tab groups custom vs catalog with counts and click filters', async () => {
      vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'api_custom_1',
            name: 'Custom Researcher',
            description: 'Custom API',
            category: 'ai_assistants',
            tags: ['api'],
            requirements: '',
            code: 'You research',
            required_mcp_servers: [],
            env_vars: [],
          },
        ],
      })
      vi.spyOn(api, 'fetchBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'api_catalog_1',
            name: 'Catalog Analyst',
            description: 'Catalog API',
            abbreviation: null,
            required_mcp_servers: [],
            tags: ['api'],
            category: 'ai_assistants',
            installed: true,
            compiled: true,
          } as any,
        ],
      })

      renderWizard()
      fireEvent.click(screen.getByTestId('kind-option-api'))

      await waitFor(() => {
        expect(screen.getByTestId('agent-group-custom')).toBeInTheDocument()
        expect(screen.getByTestId('agent-group-count-custom')).toHaveTextContent('1')
        expect(screen.getByTestId('agent-group-count-catalog')).toHaveTextContent('1')
        expect(screen.getByText('Custom Researcher')).toBeInTheDocument()
        expect(screen.getByText('Catalog Analyst')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByTestId('agent-group-catalog'))
      expect(screen.queryByText('Custom Researcher')).not.toBeInTheDocument()
      expect(screen.getByText('Catalog Analyst')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('clear-group-filter'))
      expect(screen.getByText('Custom Researcher')).toBeInTheDocument()
    })

    it('Blueprint tab groups custom vs catalog and keeps create/edit', async () => {
      vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'bp_custom_1',
            name: 'Release Captain',
            description: 'Custom blueprint',
            category: 'blueprint',
            tags: ['blueprint'],
            requirements: '',
            code: '# Blueprint',
            required_mcp_servers: [],
            env_vars: [],
          },
        ],
      })
      vi.spyOn(api, 'fetchBlueprints').mockResolvedValue({
        object: 'list',
        data: [
          {
            id: 'bp_catalog_1',
            name: 'Catalog Pipeline',
            description: 'Catalog blueprint',
            abbreviation: null,
            required_mcp_servers: [],
            tags: ['blueprint'],
            category: 'blueprint',
            installed: true,
            compiled: true,
          } as any,
        ],
      })

      renderWizard()
      fireEvent.click(screen.getByTestId('kind-option-blueprint'))

      await waitFor(() => {
        expect(screen.getByTestId('agent-group-count-custom')).toHaveTextContent('1')
        expect(screen.getByTestId('agent-group-count-catalog')).toHaveTextContent('1')
        expect(screen.getByText('Release Captain')).toBeInTheDocument()
        expect(screen.getByText('Catalog Pipeline')).toBeInTheDocument()
      })
      expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()
      expect(screen.getByTestId('input-blueprint-name')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('edit-agent-bp_custom_1'))
      expect(screen.getByTestId('input-blueprint-name')).toHaveValue('Release Captain')
    })

    it('Remote tab groups by implementation with counts and click filters', async () => {
      vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
        object: 'list',
        kinds: [
          { id: 'hermes', label: 'Hermes' },
          { id: 'omb', label: 'OpenMousBot' },
          { id: 'rakazo', label: 'Rakazo' },
          { id: 'herdr', label: 'Herdr' },
          { id: 'open-swarm', label: 'open-swarm' },
        ],
        configured: [
          {
            id: 'hermes_1',
            kind: 'hermes',
            label: 'Hermes Live',
            title: 'Hermes Live',
            host_label: '',
            base_url: 'http://127.0.0.1:8642',
            source: 'config',
          },
          {
            id: 'omb_1',
            kind: 'omb',
            label: 'OpenMousBot Live',
            title: 'OpenMousBot Live',
            host_label: '',
            base_url: 'http://127.0.0.1:8802',
            source: 'config',
          },
        ],
      })

      renderWizard()
      fireEvent.click(screen.getByTestId('kind-option-remote'))

      await waitFor(() => {
        expect(screen.getByTestId('agent-group-hermes')).toBeInTheDocument()
        expect(screen.getByTestId('agent-group-count-hermes')).toHaveTextContent('1')
        expect(screen.getByTestId('agent-group-count-omb')).toHaveTextContent('1')
        expect(screen.getByTestId('agent-group-count-rakazo')).toHaveTextContent('0')
        expect(screen.getByTestId('agent-group-count-herdr')).toHaveTextContent('0')
        expect(screen.getByTestId('agent-group-open-swarm')).toHaveTextContent('nested')
        expect(screen.getByTestId('agent-row-hermes_1')).toBeInTheDocument()
        expect(screen.getByTestId('agent-row-omb_1')).toBeInTheDocument()
      })
      expect(screen.queryByText(/^OMB$/)).not.toBeInTheDocument()
      expect(screen.getByTestId('add-agent-form')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('agent-group-omb'))
      expect(screen.queryByTestId('agent-row-hermes_1')).not.toBeInTheDocument()
      expect(screen.getByTestId('agent-row-omb_1')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('clear-group-filter'))
      expect(screen.getByTestId('agent-row-hermes_1')).toBeInTheDocument()
    })
  })
})

describe('#798 — the wizard modal is a fixed viewport box across tabs', () => {
  it('pins the outer geometry: wizard-size modal, fixed height, inner scroll only', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const modalSrc = readFileSync(join(process.cwd(), 'src/components/DaisyUI/Modal.tsx'), 'utf8')
    const wizardSrc = readFileSync(join(process.cwd(), 'src/components/AddAgentWizard.tsx'), 'utf8')
    // Fixed viewport percentage sizing — tab switching must not re-flow the
    // outer dialog (content-driven max-h is what caused the jumps).
    expect(modalSrc).toMatch(/wizard: 'w-\[85vw\] max-w-4xl h-\[85vh\] overflow-hidden flex flex-col'/)
    expect(wizardSrc).toMatch(/size="wizard"/)
    // Only the inner content area scrolls.
    expect(wizardSrc).toMatch(/overflow-y-auto pr-1 min-h-0 flex-1/)
    expect(wizardSrc).not.toMatch(/max-h-\[82vh\]/)
  })
})

/**
 * #2096 — the add host renders the SAME body as the edit host.
 *
 * The change is that there is one implementation of the fields, their order, the
 * disclosure and the validation. These cases assert the add half of that from
 * the DOM, and `AgentIdentityForm.test.tsx` asserts the body itself; the
 * renderer gate compares the two hosts' field sequences in a real engine.
 */
describe('#2096 the add flow hosts the same body as the edit pane', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    vi.spyOn(api, 'fetchBlueprints').mockResolvedValue({ object: 'list', data: [] })
    vi.spyOn(api, 'fetchCustomBlueprints').mockResolvedValue({ object: 'list', data: [] })
    vi.spyOn(api, 'fetchCliAgents').mockResolvedValue({
      clis: [],
      native_consensus: {},
      catalog: {},
      rail: [],
      remote_boxes: [],
    })
    vi.spyOn(api, 'fetchRemotes').mockResolvedValue({
      object: 'list',
      kinds: [{ id: 'omb', label: 'OpenMousBot' }],
      configured: [],
      data: [],
    })
    vi.spyOn(api, 'fetchCompanies').mockResolvedValue({
      object: 'list',
      data: [
        // The declared `Company` shape, not a two-field stand-in: a partial
        // fixture here would let the company-attach gate pass for the wrong
        // reason.
        {
          object: 'company',
          id: 'acme-id',
          name: 'Acme',
          slug: 'acme',
          model_policy: 'inherit',
          default_model: '',
        } as unknown as Company,
      ],
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  /** The sequence the shared body emitted, read from the DOM. */
  function fieldOrder(): (string | null)[] {
    return Array.from(document.querySelectorAll('[data-testid="add-agent-identity"] [data-agent-field]')).map(
      (node) => node.getAttribute('data-agent-field'),
    )
  }

  it('leads with the specialty on EVERY kind tab, not only the ones with a prompt', () => {
    renderWizard()
    for (const kind of ['cli', 'api', 'blueprint', 'remote']) {
      fireEvent.click(screen.getByTestId(`kind-option-${kind}`))
      expect(fieldOrder()[0]).toBe('specialty')
      // And the specialty is not hiding inside a disclosure, whatever else the
      // tab happens to have.
      expect(screen.getByTestId('agent-identity-specialty')).toBeInTheDocument()
      if (screen.queryByTestId('agent-identity-advanced')) {
        expect(
          screen
            .getByTestId('agent-identity-advanced')
            .querySelector('[data-agent-field="specialty"]'),
        ).toBeNull()
      }
    }
  })

  it('carries ONE draft across tabs, so switching does not lose what was typed', () => {
    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.change(screen.getByTestId('agent-identity-specialty'), {
      target: { value: 'Coordinates releases across services' },
    })
    fireEvent.change(screen.getByTestId('input-api-name'), { target: { value: 'Release Captain' } })

    // A per-kind copy of these fields used to make this lossy, and it was the
    // reason the wizard had six states for two fields.
    fireEvent.click(screen.getByTestId('kind-option-blueprint'))
    expect((screen.getByTestId('agent-identity-specialty') as HTMLInputElement).value).toBe(
      'Coordinates releases across services',
    )
    expect((screen.getByTestId('input-blueprint-name') as HTMLInputElement).value).toBe(
      'Release Captain',
    )
  })

  it('shows the SAME Advanced disclosure as the edit pane, collapsed, on the tabs that have one', () => {
    // A fresh render per kind, because "collapsed by default" is a claim about
    // MOUNT. Switching tabs inside one dialog keeps an open disclosure open,
    // which is what an operator who opened it on purpose expects.
    for (const kind of ['api', 'blueprint']) {
      const { unmount } = renderWizard()
      fireEvent.click(screen.getByTestId(`kind-option-${kind}`))
      const disclosure = screen.getByTestId('agent-identity-advanced') as HTMLDetailsElement
      expect(disclosure.open).toBe(false)
      expect(disclosure.tagName.toLowerCase()).toBe('details')
      // There is no inference picker on this host — namespace isolation — so
      // the system instruction is what the disclosure holds, and it is reachable.
      expect(disclosure.querySelector('[data-advanced-field="instruction"]')).not.toBeNull()
      expect(disclosure.querySelector('[data-advanced-field="inference"]')).toBeNull()
      openAdvanced()
      unmount()
    }
  })

  it('holds a create to the shared validation: no name, no seat', async () => {
    const createSpy = vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      object: 'blueprint',
      id: 'bp-1',
      name: '',
      tags: [],
      requirements: '',
      code: '',
      required_mcp_servers: [],
      env_vars: [],
    } as never)
    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-api'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    // The rule comes from `validateAgentIdentity`, which the edit pane also
    // runs, so an agent cannot be created into a state an edit would refuse.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/name is required/i))
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('writes the specialty to the seat it just minted', async () => {
    const settingsPatches: Record<string, unknown>[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/settings/') && (init?.method || 'GET') === 'PATCH') {
          settingsPatches.push(init?.body ? JSON.parse(String(init.body)) : {})
        }
        return { ok: true, json: async () => ({ object: 'list', data: [] }) }
      }),
    )
    vi.spyOn(api, 'createCustomBlueprint').mockResolvedValue({
      object: 'blueprint',
      id: 'release-captain',
      name: 'Release Captain',
      tags: [],
      requirements: '',
      code: '',
      required_mcp_servers: [],
      env_vars: [],
    } as never)
    renderWizard()
    fireEvent.click(screen.getByTestId('kind-option-blueprint'))
    fireEvent.click(screen.getByTestId('empty-add-btn'))
    fireEvent.change(screen.getByTestId('agent-identity-specialty'), {
      target: { value: 'Coordinates releases across services' },
    })
    fireEvent.change(screen.getByTestId('input-blueprint-name'), {
      target: { value: 'Release Captain' },
    })
    fireEvent.click(screen.getByTestId('submit-create-agent'))

    await waitFor(() => expect(settingsPatches).toHaveLength(1))
    expect(settingsPatches[0]).toEqual({ specialty: 'Coordinates releases across services' })
  })

  it('offers no inference picker on any tab (the namespace invariant, unchanged)', () => {
    // Not a new claim — `ProviderNamespaceIsolation.test.tsx` asserts this
    // against the wizard. It is repeated here because the shared body is the
    // component that COULD have leaked one, and this is the host that says it
    // does not want it.
    renderWizard()
    for (const kind of ['cli', 'api', 'blueprint', 'remote']) {
      fireEvent.click(screen.getByTestId(`kind-option-${kind}`))
      expect(screen.queryByTestId('agent-identity-inference')).toBeNull()
    }
  })

  /**
   * Revealing the create section has to bring the first field into the popup's
   * own scroll region, and this is the half of that a DOM can answer.
   *
   * `Modal`'s `wizard` size pins the dialog box to the viewport and hides its
   * overflow, so the wizard's wrapper is a scroll region; before this, it was
   * not one that could scroll, and the form was clipped past the bottom of the
   * dialog with the first field at y=721 in an 800px window. Whether the region
   * scrolls is measured in Chromium by `measure-agent-identity-2096` — jsdom
   * has no layout engine and no `scrollHeight`, so nothing here can claim it.
   * What IS decided in jsdom is the part that decides for itself: WHICH element
   * is asked to scroll, with WHICH options, and whether the caret still lands.
   */
  describe('revealing the create section', () => {
    it('asks the field itself to scroll into view, instantly, and takes the caret', async () => {
      renderWizard()
      const field = screen.getByTestId('agent-identity-specialty')
      const focus = vi.spyOn(field, 'focus')
      const scrollIntoView = vi.spyOn(field, 'scrollIntoView')

      fireEvent.click(screen.getByTestId('empty-add-btn'))

      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'instant' })
      // The caret is the point of the step: an operator who asked to add an
      // agent types into the first field, and a reveal that lost the focus
      // would be a regression against the behaviour it replaced.
      expect(focus).toHaveBeenCalled()
      expect(document.activeElement).toBe(field)
    })

    it('never asks for a smooth scroll, which is what reduced motion needs', async () => {
      // `behavior: 'instant'` is stated rather than left to `'auto'` precisely
      // because `auto` defers to a `scroll-behavior: smooth` on any ancestor,
      // and a reveal that can animate is a reveal that ignores the preference.
      // Asserted on the value rather than on a media query: jsdom does not
      // implement `prefers-reduced-motion`, and the value is what the shipped
      // code passes on every platform.
      renderWizard()
      const field = screen.getByTestId('agent-identity-specialty')
      const scrollIntoView = vi.spyOn(field, 'scrollIntoView')

      fireEvent.click(screen.getByTestId('empty-add-btn'))

      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
      for (const call of scrollIntoView.mock.calls) {
        const options = (call[0] ?? {}) as ScrollIntoViewOptions
        expect(options.behavior).not.toBe('smooth')
        expect(options.behavior).toBe('instant')
      }
    })

    it('does not let the UA choose how far to scroll before asking', async () => {
      // Two scroll sources on one reveal is how the field ends up half in view:
      // the UA's focus-scroll and an explicit one land on different positions
      // and the later reflow splits the difference. `preventScroll` makes the
      // explicit call the only one.
      renderWizard()
      const field = screen.getByTestId('agent-identity-specialty')
      const focus = vi.spyOn(field, 'focus')
      const scrollIntoView = vi.spyOn(field, 'scrollIntoView')

      fireEvent.click(screen.getByTestId('empty-add-btn'))

      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
      expect(focus).toHaveBeenCalledWith({ preventScroll: true })
      // Order matters: the caret is placed first so the scroll is the last
      // thing that moves the region.
      expect(focus.mock.invocationCallOrder[0]).toBeLessThan(
        scrollIntoView.mock.invocationCallOrder[0],
      )
    })

    it('leaves the Advanced disclosure closed, native and on the Tab path', async () => {
      // The reveal moves the scroll region, not the form: the disclosure is
      // still the next focusable thing after the first field, still a
      // `<summary>` inside a `<details>`, and still collapsed. A fix that
      // reordered the form or replaced the disclosure with a div would pass
      // every geometry gate and fail this one.
      renderWizard()
      // The API tab, because the CLI tab has no system prompt and so renders no
      // disclosure at all — the same reason `openAdvanced` above exists.
      fireEvent.click(screen.getByTestId('kind-option-api'))
      fireEvent.click(screen.getByTestId('empty-add-btn'))

      const disclosure = screen.getByTestId('agent-identity-advanced')
      expect(disclosure.tagName.toLowerCase()).toBe('details')
      expect(disclosure).not.toHaveAttribute('open')
      const summary = within(disclosure).getByText('Advanced').closest('summary')
      expect(summary).not.toBeNull()

      const first = screen.getByTestId('agent-identity-specialty')
      expect(first.compareDocumentPosition(summary as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      // Every field of the shared body is still rendered — a scrolled-away field
      // and an unmounted one look the same in a screenshot and not here.
      for (const id of [
        'agent-identity-specialty',
        'agent-identity-instructions',
        'agent-identity-advanced',
      ]) {
        expect(screen.getByTestId(id)).toBeInTheDocument()
      }
    })
  })
})

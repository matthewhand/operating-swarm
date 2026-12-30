import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentEditor from '../AgentEditor';
import { ToastProvider } from '../DaisyUI/Toast';
import { loadAgentEdit, saveAgentEdit } from '../../lib/agentEdits';
import { loadSeatStreamReplies } from '../../lib/streamReplies';
import { clearDynamicSubagents, registerDynamicSubagent } from '../../lib/dynamicSubagents';

const catalog = [
  {
    id: 'support',
    object: 'blueprint' as const,
    name: 'OS Bot',
    description: 'Primary seat',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    role: 'support',
    personas: [
      { id: 'architect', name: 'Architect' },
      { id: 'reviewer', name: 'Reviewer' },
    ],
  },
  {
    id: 'codey',
    object: 'blueprint' as const,
    name: 'Codey',
    description: 'Worker seat',
    abbreviation: null,
    required_mcp_servers: [] as string[],
    tags: [] as string[],
    installed: true,
    compiled: true,
    personas: [
      { id: 'architect', name: 'Architect' },
      { id: 'reviewer', name: 'Reviewer' },
    ],
  },
];

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/agents/') && url.endsWith('/profile/') && (!init?.method || init.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: 'codey',
            display_name: 'Codey',
            title: 'Implementer',
            description: 'Build and verify bounded changes.',
            avatar_url: '',
            avatar_color: '#6366f1',
            avatar_shape: 'circle',
            avatar_body: 'capsule',
            voice_id: '',
            voice_gender: '',
          }),
        } as Response;
      }
      if (url.includes('/v1/agents/') && url.endsWith('/profile/') && init?.method === 'PATCH') {
        const body = init.body ? JSON.parse(String(init.body)) : {};
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: 'codey',
            display_name: body.display_name ?? 'Codey',
            title: body.title ?? 'Implementer',
            description: body.description ?? 'Build and verify bounded changes.',
            avatar_url: '',
            avatar_color: body.avatar_color ?? '#6366f1',
            avatar_shape: body.avatar_shape ?? 'circle',
            avatar_body: body.avatar_body ?? 'capsule',
            voice_id: '',
            voice_gender: '',
          }),
        } as Response;
      }
      if (url.includes('/v1/agents/') && url.endsWith('/routines/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ routines: [] }),
        } as Response;
      }
      if (url.includes('/v1/agents/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            new_chat_per_task: false,
            use_suggestions: false,
            folder: '',
          }),
        } as Response;
      }
      if (url.includes('/v1/mcp/tools')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ servers: [] }),
        } as Response;
      }
      if (url.includes('/v1/skills')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ skills: [], packs: [] }),
        } as Response;
      }
      if (url.includes('/v1/blueprints') && url.includes('/personas')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            personas: [
              { name: 'architect', description: 'Architect' },
              { name: 'reviewer', description: 'Reviewer' },
            ],
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: catalog }),
      } as Response;
    }),
  );
}

function renderEditor(
  agentId = 'codey',
  extras: { initialSection?: string; initialRunId?: string; onClose?: () => void } = {},
) {
  const onClose = extras.onClose ?? vi.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AgentEditor
          isOpen={true}
          onClose={onClose}
          agentId={agentId}
          initialSection={extras.initialSection}
          initialRunId={extras.initialRunId}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...utils, onClose };
}

describe('Issue #2564 — Edit Agent Basics tab first & complete field-to-tab inventory', () => {
  beforeEach(() => {
    stubFetch();
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearDynamicSubagents();
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    window.localStorage.clear();
    clearDynamicSubagents();
    vi.restoreAllMocks();
  });

  it('always opens on the Basics tab containing only avatar (with colour/shape picker on click), name, and prompt/instructions', async () => {
    // Even if sessionStorage had an older active tab saved, opening Edit Agent defaults to Basics.
    window.sessionStorage.setItem('swarm_agent_editor_tab', 'advanced');

    renderEditor('codey');

    const dialog = screen.getByRole('dialog');
    const basicsTab = within(dialog).getByRole('tab', { name: /^Basics$/i });
    expect(basicsTab).toHaveAttribute('aria-selected', 'true');

    const basicsPanel = within(dialog).getByRole('tabpanel', { name: /^Basics$/i });
    expect(basicsPanel).not.toHaveAttribute('hidden');

    // 1. Avatar with click-to-open colour & shape picker
    expect(within(basicsPanel).getByTestId('agent-avatar-body-picker')).toBeInTheDocument();
    const avatarTrigger = within(basicsPanel).getByTestId('agent-editor-avatar-trigger');
    fireEvent.click(avatarTrigger);
    expect(screen.getByTestId('agent-avatar-body-dialog')).toBeInTheDocument();
    fireEvent.click(
      within(screen.getByTestId('agent-avatar-body-dialog')).getByRole('button', {
        name: /Close colour and shape/i,
      }),
    );

    // 2. Name inline field
    await waitFor(() => {
      expect(within(basicsPanel).getByTestId('agent-field-name')).toBeInTheDocument();
    });

    // 3. Prompt / instructions inline field
    expect(within(basicsPanel).getByTestId('agent-field-description')).toBeInTheDocument();

    // Advanced / non-basic controls must NOT live in the Basics panel
    expect(within(basicsPanel).queryByTestId('agent-field-title')).toBeNull();
    expect(within(basicsPanel).queryByLabelText(/Chrome shape/i)).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-profile-preview')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-editor-avatar')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-editor-persona-avatars')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-template-pack-panel')).toBeNull();
    expect(within(basicsPanel).queryByTestId('computer-routines-pane')).toBeNull();
    expect(within(basicsPanel).queryByTestId('blueprint-chooser-container')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-editor-voice')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-workspace-binding')).toBeNull();
    expect(within(basicsPanel).queryByTestId('agent-editor-command-allowlist')).toBeNull();
  });

  it('places every existing Edit Agent setting in its expected advanced tab without losing any control', async () => {
    saveAgentEdit('codey', { role: 'coordinator' });
    registerDynamicSubagent({
      id: 'sub-run-1',
      name: 'Verify schema',
      parentAgentId: 'codey',
      status: 'completed',
      summary: 'Schema verified',
      prompt: 'Check database schema.',
      result: 'All tables match.',
      timestamp: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
    });

    renderEditor('codey');

    const dialog = screen.getByRole('dialog');
    const tabs = within(dialog).getAllByRole('tab');
    const tabLabels = tabs.map((t) => t.textContent?.trim());

    expect(tabLabels).toEqual([
      'Basics',
      'Subagents',
      'Routines',
      'Connectors',
      'Model / Provider',
      'Role & wiring',
      'Media',
      'Memory',
      'Advanced',
    ]);

    // Subagents tab
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Subagents$/i }));
    const subagentsPanel = within(dialog).getByTestId('agent-editor-panel-subagents');
    expect(subagentsPanel).not.toHaveAttribute('hidden');
    expect(within(subagentsPanel).getByTestId('subagent-history')).toBeInTheDocument();

    // Routines tab
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Routines$/i }));
    const routinesPanel = within(dialog).getByRole('tabpanel', { name: /^Routines$/i });
    expect(routinesPanel).not.toHaveAttribute('hidden');
    expect(within(routinesPanel).getByTestId('computer-routines-pane')).toBeInTheDocument();

    // Connectors tab (MCP tools + Skills & Packs)
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Connectors$/i }));
    const connectorsPanel = within(dialog).getByRole('tabpanel', { name: /^Connectors$/i });
    expect(connectorsPanel).not.toHaveAttribute('hidden');
    expect(within(connectorsPanel).getByTestId('agent-skills-section')).toBeInTheDocument();
    expect(within(connectorsPanel).getByTestId('agent-editor-mcp-tools')).toBeInTheDocument();

    // Model / Provider tab (Blueprint recipe chooser, Inference order, CLI/API/Remote override, Edit blueprint, Templates)
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Model \/ Provider$/i }));
    const modelPanel = within(dialog).getByRole('tabpanel', { name: /^Model \/ Provider$/i });
    expect(modelPanel).not.toHaveAttribute('hidden');
    expect(within(modelPanel).getByTestId('blueprint-chooser-container')).toBeInTheDocument();
    expect(within(modelPanel).getByTestId('inference-order-list')).toBeInTheDocument();
    expect(within(modelPanel).getByTestId('agent-model-catalog')).toBeInTheDocument();
    expect(within(modelPanel).getByRole('button', { name: /Edit blueprint/i })).toBeInTheDocument();
    expect(within(modelPanel).getByRole('button', { name: /Templates/i })).toBeInTheDocument();

    // Role & wiring tab (Role select, role consumer wireup, Mailbox ACL)
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Role & wiring$/i }));
    const rolePanel = within(dialog).getByRole('tabpanel', { name: /^Role & wiring$/i });
    expect(rolePanel).not.toHaveAttribute('hidden');
    expect(within(rolePanel).getByLabelText(/^Role$/i)).toBeInTheDocument();
    expect(within(rolePanel).getByTestId('role-consumer-wireup')).toBeInTheDocument();
    expect(within(rolePanel).getByTestId('mailbox-acl-editor')).toBeInTheDocument();

    // Media tab (Generated media gallery, Still avatar generator, Persona avatars)
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Media$/i }));
    const mediaPanel = within(dialog).getByRole('tabpanel', { name: /^Media$/i });
    expect(mediaPanel).not.toHaveAttribute('hidden');
    expect(within(mediaPanel).getByTestId('agent-media-panel')).toBeInTheDocument();
    expect(within(mediaPanel).getByTestId('agent-editor-avatar')).toBeInTheDocument();
    await waitFor(() => {
      expect(within(mediaPanel).getByTestId('agent-editor-persona-avatars')).toBeInTheDocument();
    });

    // Memory tab
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Memory$/i }));
    const memoryPanel = within(dialog).getByRole('tabpanel', { name: /^Memory$/i });
    expect(memoryPanel).not.toHaveAttribute('hidden');
    expect(within(memoryPanel).getByTestId('agent-memory-panel')).toBeInTheDocument();

    // Advanced tab (Title, Chrome shape, Rail/header preview, Template pack, Voice, Workspace, Context usage, New chat per task, Suggestions, Command allowlist, Stream replies)
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Advanced$/i }));
    const advancedPanel = within(dialog).getByRole('tabpanel', { name: /^Advanced$/i });
    expect(advancedPanel).not.toHaveAttribute('hidden');
    expect(within(advancedPanel).getByTestId('agent-field-title')).toBeInTheDocument();
    expect(within(advancedPanel).getByLabelText(/Chrome shape/i)).toBeInTheDocument();
    expect(within(advancedPanel).getAllByTestId('agent-profile-preview').length).toBeGreaterThanOrEqual(1);
    expect(within(advancedPanel).getByTestId('agent-template-pack-panel')).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('agent-editor-voice')).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('agent-workspace-binding')).toBeInTheDocument();
    expect(within(advancedPanel).getByLabelText(/New chat per task/i)).toBeInTheDocument();
    expect(within(advancedPanel).getByLabelText(/Use suggestions/i)).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('suggestions-count-select')).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('agent-editor-command-allowlist')).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('seat-stream-replies')).toBeInTheDocument();
    expect(within(advancedPanel).getByTestId('context-usage-detail')).toBeInTheDocument();
  });

  it('supports deep links to Subagents + run detail and preserves edits and dirty inline drafts across tab switches', async () => {
    registerDynamicSubagent({
      id: 'sub-run-deep',
      name: 'Deep linked run',
      parentAgentId: 'codey',
      status: 'completed',
      summary: 'Traced root cause',
      prompt: 'Investigate race condition.',
      result: 'Fixed race condition',
      timestamp: Date.now() - 120_000,
      finishedAt: Date.now() - 60_000,
    });

    const { onClose } = renderEditor('codey', {
      initialSection: 'subagents',
      initialRunId: 'sub-run-deep',
    });

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('tab', { name: /^Subagents$/i })).toHaveAttribute('aria-selected', 'true');
    expect(within(dialog).getByTestId('subagent-run-view')).toBeInTheDocument();
    expect(within(dialog).getByText('Fixed race condition')).toBeInTheDocument();

    // Switch to Basics, start a dirty inline edit on Name without committing yet
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Basics$/i }));
    const basicsPanel = within(dialog).getByRole('tabpanel', { name: /^Basics$/i });
    await waitFor(() => {
      expect(within(basicsPanel).getByTestId('agent-field-name-trigger')).toBeInTheDocument();
    });
    fireEvent.click(within(basicsPanel).getByTestId('agent-field-name-trigger'));
    const nameInput = within(basicsPanel).getByLabelText('Name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Codey Prime' } });

    // Switch to Advanced, change Stream replies
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Advanced$/i }));
    const advancedPanel = within(dialog).getByRole('tabpanel', { name: /^Advanced$/i });
    const streamSelect = within(advancedPanel).getByTestId('seat-stream-replies') as HTMLSelectElement;
    fireEvent.change(streamSelect, { target: { value: 'off' } });

    // Switch back to Basics and verify the dirty Name input draft survived the tab switch
    fireEvent.click(within(dialog).getByRole('tab', { name: /^Basics$/i }));
    expect(within(dialog).getByRole('tab', { name: /^Basics$/i })).toHaveAttribute('aria-selected', 'true');
    expect((within(basicsPanel).getByLabelText('Name') as HTMLInputElement).value).toBe('Codey Prime');

    // Commit the inline edit with Save, then close the editor and verify both edits persisted
    fireEvent.click(within(basicsPanel).getByTestId('agent-field-name-save'));
    await waitFor(() => {
      expect(within(basicsPanel).getByTestId('agent-field-name-trigger')).toHaveTextContent('Codey Prime');
    });

    fireEvent.click(within(dialog).getByRole('button', { name: /^Close$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(loadSeatStreamReplies('codey')).toBe(false);
    expect(loadAgentEdit('codey')?.name).toBe('Codey Prime');
  });
});

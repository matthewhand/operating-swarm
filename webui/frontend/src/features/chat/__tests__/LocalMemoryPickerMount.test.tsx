import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { localMemoryProjectForSections } from '../../../lib/railSections'
import { listLocalMemories } from '../../../lib/api/memory'
import { ChatBottomDock } from '../ChatBottomDock'

vi.mock('../../../lib/api/memory', () => ({
  listLocalMemories: vi.fn().mockResolvedValue({ object: 'list', data: [] }),
}))

function dock(overrides: Record<string, unknown> = {}) {
  return {
    ArrowUp: () => null,
    ChatMessageInput: () => <textarea data-testid="enhanced-input" readOnly />,
    ComposerAttachChips: () => null,
    ComposerPluginsBadge: () => null,
    ComposerPluginsPanel: () => null,
    ComposerSlashPopup: () => null,
    ContextUsageBadge: () => null,
    Mic: () => null,
    Paperclip: () => null,
    Plug: () => null,
    Plus: () => null,
    QueuedSendPane: () => null,
    Reply: () => null,
    SuggestionChips: () => null,
    addToast: vi.fn(),
    authRejected: false,
    status: 'open',
    composerMenu: {
      addFiles: { enabled: false, reason: '' },
      compact: { enabled: false, reason: '' },
      plugins: { enabled: false, reason: '' },
    },
    composerPlaceholder: 'Message',
    composerRef: { current: null },
    composerWrapRef: { current: null },
    fileInputRef: { current: null },
    filesFromList: () => [],
    enqueueComposerFiles: vi.fn(),
    handleComposerDragEnter: vi.fn(),
    handleComposerDragOver: vi.fn(),
    handleComposerDragLeave: vi.fn(),
    handleComposerDrop: vi.fn(),
    handleComposerKeyDown: vi.fn(),
    handleComposerPaste: vi.fn(),
    handleInputChange: vi.fn(),
    handleMic: vi.fn(),
    handleSelectSlashItem: vi.fn(),
    handleSend: vi.fn((event: { preventDefault?: () => void }) => event.preventDefault?.()),
    hasSendableDraft: false,
    input: '',
    isApiAgent: true,
    isSlashOpen: false,
    messages: [],
    pendingAttachments: [],
    pluginsPanelOpen: false,
    plusOpen: true,
    plusRef: { current: null },
    queued: { rows: [] },
    queuedPaneMaxHeightPx: () => 320,
    setQueuedHoldIds: vi.fn(),
    renderRoutingPicker: () => null,
    recentSlashIds: [],
    removeAttachment: vi.fn(),
    replyTarget: null,
    setInput: vi.fn(),
    setPluginsPanelOpen: vi.fn(),
    setPlusOpen: vi.fn(),
    setReplyTarget: vi.fn(),
    setSlashSelectedIndex: vi.fn(),
    setTokenDiagOpen: vi.fn(),
    showContextUsage: false,
    showDemoChips: false,
    showSuggestionChips: false,
    slashQuery: '',
    slashSelectedIndex: 0,
    sttListening: false,
    suggestionChips: [],
    ...overrides,
  }
}

describe('local memory picker mount', () => {
  it('offers Memories on the built-in API seat and inserts the selection', async () => {
    const setInput = vi.fn()
    render(
      <ChatBottomDock
        {...(dock({
          selectedBlueprint: 'api_agent',
          input: 'draft',
          setInput,
        }) as React.ComponentProps<typeof ChatBottomDock>)}
      />,
    )
    fireEvent.click(screen.getByLabelText('Memories: insert an agent memory'))
    fireEvent.click(screen.getByTestId('composer-memory-button'))
    expect(await screen.findByTestId('memory-picker-empty')).toBeTruthy()
  })


  it('uses only a canonical server preference folder for the built-in API seat', async () => {
    const serverSections = {
      sections: [{ id: 'work', name: 'Work', folder: '/workspace/demo' }],
      membership: { api_agent: 'work' },
    }
    const projectKey = localMemoryProjectForSections(serverSections)
    expect(projectKey).toBe('/workspace/demo')
    expect(localMemoryProjectForSections(undefined)).toBe('')
    expect(localMemoryProjectForSections({ ...serverSections, membership: {} })).toBe('')
    expect(localMemoryProjectForSections({ ...serverSections, sections: [{ id: 'work', name: 'Work', folder: '/workspace/../other' }] })).toBe('')
    expect(localMemoryProjectForSections({ ...serverSections, sections: [{ id: 'work', name: 'Work', folder: 'relative/path' }] })).toBe('')
    expect(localMemoryProjectForSections({ ...serverSections, sections: [{ id: 'work', name: 'Work', folder: '/workspace//other' }] })).toBe('')

    render(
      <ChatBottomDock
        {...(dock({ selectedBlueprint: 'api_agent', localMemoryProject: projectKey }) as React.ComponentProps<typeof ChatBottomDock>)}
      />,
    )
    fireEvent.click(screen.getByLabelText('Memories: insert an agent memory'))
    fireEvent.click(screen.getByTestId('composer-memory-button'))
    await waitFor(() => {
      expect(vi.mocked(listLocalMemories)).toHaveBeenCalledWith(
        expect.objectContaining({ tier: 'project', projectKey, credential: 'session' }),
      )
    })
  })

  it('ChatPage passes the resolved server-pref project hint through the shared dock props', () => {
    const source = readFileSync(path.join(__dirname, '..', '..', '..', 'pages', 'ChatPage.tsx'), 'utf8')
    expect(source).toContain('setLocalMemoryProject(localMemoryProjectForSections(server?.rail_sections))')
    expect(source).toContain('    localMemoryProject,')
  })

  it('does not offer Memories on another seat', () => {
    render(
      <ChatBottomDock
        {...(dock({
          selectedBlueprint: 'cli_agent',
          isApiAgent: false,
        }) as React.ComponentProps<typeof ChatBottomDock>)}
      />,
    )
    expect(screen.queryByTestId('composer-memory-button')).toBeNull()
  })
})

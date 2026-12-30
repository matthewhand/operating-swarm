/**
 * #2235 — Layout, responsive sizing, hit targets, and a11y verification
 * for Voice transcription history affordances and modal.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { VoiceTranscriptionHistoryModal } from '../VoiceTranscriptionHistoryModal'
import { ChatBottomDock } from '../ChatBottomDock'
import { ChatHeader } from '../ChatHeader'
import type { ChatMessage } from '../chatMessages'

describe('#2235 Voice transcription history layout & responsive geometry', () => {
  const sampleMessages: ChatMessage[] = [
    {
      key: 'msg-long-1',
      role: 'user',
      text: 'A very long utterance that tests word-wrapping and multi-line container sizing on narrow mobile viewports without overflowing horizontal bounds.',
      streaming: false,
    },
    {
      key: 'msg-long-2',
      role: 'assistant',
      speakerAgentId: 'agent-chief',
      text: 'Acknowledged. Verifying mobile viewport boundary containment and internal scroll physics under extreme vertical load.',
      streaming: false,
    },
  ]

  it('modal box confines to viewport height with internal vertical scroll', () => {
    render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-layout"
        messages={sampleMessages}
        agentName="Chief of Staff"
      />,
    )

    const modal = screen.getByTestId('voice-transcription-history-modal')
    expect(modal).toHaveAttribute('aria-modal', 'true')
    expect(modal).toHaveAttribute('aria-label', 'Voice transcription history')

    const box = modal.querySelector('.modal-box')
    expect(box).not.toBeNull()
    // Responsive sizing tokens
    expect(box).toHaveClass('max-w-xl')
    expect(box).toHaveClass('w-11/12')
    expect(box).toHaveClass('max-h-[85vh]')
    expect(box).toHaveClass('flex-col')
    expect(box).toHaveClass('overflow-hidden')

    // Internal scroll list
    const list = screen.getByTestId('voice-history-list')
    expect(list).toHaveClass('overflow-y-auto')
    expect(list).toHaveClass('max-h-[60vh]')
    expect(list).toHaveAttribute('role', 'log')
  })

  it('voice spectrograph button has accessible hit targets and sizing classes', () => {
    render(
      <ChatBottomDock
        {...({
          ArrowUp: () => <span>Send</span>,
          ChatMessageInput: () => <textarea data-testid="chat-input" />,
          ComposerAttachChips: () => null,
          ComposerPluginsBadge: () => null,
          ComposerSlashPopup: () => null,
          ContextUsageBadge: () => null,
          Layers: () => null,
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
          composerBusy: false,
          composerMenu: {},
          composerPlaceholder: 'Message …',
          composerRef: { current: null },
          composerWrapRef: { current: null },
          chipsDisabled: false,
          chooseSuggestion: vi.fn(),
          contextUsage: null,
          conversationId: 'c1',
          demoChips: [],
          filteredSlashItems: [],
          handleCompact: vi.fn(),
          handleComposerKeyDown: vi.fn(),
          handleComposerPaste: vi.fn(),
          handleInputChange: vi.fn(),
          handleMic: vi.fn(),
          handleSelectSlashItem: vi.fn(),
          handleSend: vi.fn(),
          hasSendableDraft: false,
          input: '',
          interruptRunningTurn: vi.fn(),
          isApiAgent: false,
          isSlashOpen: false,
          messages: [],
          pendingAttachments: [],
          pluginsPanelOpen: false,
          plusOpen: false,
          plusRef: { current: null },
          queued: { rows: [] },
          queuedPaneMaxHeightPx: vi.fn(() => 320),
          setQueuedHoldIds: vi.fn(),
          renderRoutingPicker: () => null,
          recentSlashIds: [],
          removeAttachment: vi.fn(),
          replyTarget: null,
          sendNowHint: false,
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
          sttListening: true,
          suggestionChips: [],
          openVoiceHistory: vi.fn(),
        } as any)}
      />,
    )

    const spectrograph = screen.getByTestId('voice-spectrograph')
    expect(spectrograph).toHaveClass('os-voice-spectrograph')
    expect(spectrograph).toHaveClass('btn')
    expect(spectrograph).toHaveClass('rounded-full')
    expect(spectrograph).toHaveAttribute('aria-label', 'Voice transcription history')
  })

  it('floating avatar badge history button meets accessible control requirements', () => {
    render(
      <ChatHeader
        {...({
          AgentAvatar: () => <span data-testid="avatar" />,
          ApiSessionSwitcher: () => null,
          AuxActivityIndicator: () => null,
          CliSessionSwitcher: () => null,
          ComputerControlStub: () => null,
          GroupAvatar: () => <span data-testid="group-avatar" />,
          OPEN_SETTINGS_EVENT: 'swarm:open-settings',
          RemoteSessionSwitcher: () => null,
          Settings: () => <span data-testid="settings-glyph" />,
          Pencil: () => <span data-testid="pencil-glyph" />,
          Folder: () => <span data-testid="folder-glyph" />,
          PanelLeft: () => <span data-testid="panel-left-glyph" />,
          roleCssClass: () => 'os-agent-role-test',
          ThemeToggle: () => <span data-testid="theme-glyph" />,
          activeChatAgentId: 'agent-1',
          selectedBlueprint: 'agent-1',
          selectedAgentName: 'TestBot',
          sttListening: true,
          openVoiceHistory: vi.fn(),
          blueprintNameById: { 'agent-1': 'TestBot' },
          customBlueprints: [],
          recentAgentIds: [],
          selectBlueprint: vi.fn(),
          roleBadgeLabel: () => 'Architect',
          agentKind: 'api',
          blueprintsConfigOpen: false,
          setBlueprintsConfigOpen: vi.fn(),
          openSettingsSheet: vi.fn(),
          conversationId: 'c1',
          openPillEditor: vi.fn(),
        } as any)}
      />,
    )

    const badgeHistoryBtn = screen.getByTestId('floating-avatar-badge-history')
    expect(badgeHistoryBtn).toHaveAttribute('aria-label', 'Voice transcription history')
    expect(badgeHistoryBtn).toHaveClass('btn')
    expect(badgeHistoryBtn).toHaveClass('rounded-full')
  })
})

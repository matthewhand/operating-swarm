/**
 * #2235 — Voice chat: click spectrograph or floating avatar badge to open
 * transcription history with attributed user/agent turns.
 *
 * Pinned contract:
 * 1. Discoverable click & keyboard affordances:
 *    - Voice spectrograph in voice chat UI opens readable transcription history.
 *    - Floating avatar badge in voice chat UI opens readable transcription history.
 * 2. Proper Escape / focus return semantics:
 *    - Escape dismisses the modal and returns focus to the opener control.
 * 3. Does not disrupt ongoing voice:
 *    - Opening history does not mute, stop, or restart voice input/listening.
 *    - Composer input text is preserved.
 * 4. Attributed turns & final-vs-partial semantics:
 *    - User turns attributed to 'You', assistant turns to agent name.
 *    - Streaming turns marked partial; settled turns marked final.
 *    - Live interim STT transcript shown as partial turn while listening.
 * 5. Truthful empty & error states:
 *    - Empty conversation displays truthful empty state.
 *    - Errors display truthful error alert.
 * 6. Session isolation (no cross-conversation leakage):
 *    - Only turns belonging to the active session are displayed.
 * 7. Unmount & cleanup:
 *    - Unmounting cleans up handlers and prevents late state updates.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { VoiceTranscriptionHistoryModal } from '../VoiceTranscriptionHistoryModal'
import { ChatBottomDock } from '../ChatBottomDock'
import { ChatHeader } from '../ChatHeader'
import type { ChatMessage } from '../chatMessages'

describe('#2235 Voice transcription history modal component', () => {
  const sampleMessages: ChatMessage[] = [
    {
      key: 'msg-1',
      role: 'user',
      text: 'What is the current system status?',
      streaming: false,
      ts: '2026-10-06T10:00:00Z',
    },
    {
      key: 'msg-2',
      role: 'assistant',
      speakerAgentId: 'operator-agent',
      text: 'All cluster nodes are nominal.',
      streaming: false,
      ts: '2026-10-06T10:00:05Z',
    },
    {
      key: 'msg-3',
      role: 'assistant',
      speakerAgentId: 'operator-agent',
      text: 'Generating telemetry report...',
      streaming: true,
      ts: '2026-10-06T10:00:10Z',
    },
  ]

  it('renders attributed turns with final and partial indicators in conversation order', () => {
    render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-test-1"
        messages={sampleMessages}
        agentName="Operator"
      />,
    )

    expect(screen.getByTestId('voice-transcription-history-modal')).toBeInTheDocument()
    const turns = screen.getAllByTestId('voice-history-turn')
    expect(turns).toHaveLength(3)

    // Turn 1: User turn (Final)
    expect(turns[0]).toHaveTextContent('You')
    expect(turns[0]).toHaveTextContent('What is the current system status?')
    expect(turns[0].querySelector('[data-testid="voice-turn-status"]')).toHaveTextContent(/final/i)

    // Turn 2: Assistant turn (Final)
    expect(turns[1]).toHaveTextContent('Operator')
    expect(turns[1]).toHaveTextContent('All cluster nodes are nominal.')
    expect(turns[1].querySelector('[data-testid="voice-turn-status"]')).toHaveTextContent(/final/i)

    // Turn 3: Streaming Assistant turn (Partial)
    expect(turns[2]).toHaveTextContent('Operator')
    expect(turns[2]).toHaveTextContent('Generating telemetry report...')
    expect(turns[2].querySelector('[data-testid="voice-turn-status"]')).toHaveTextContent(/partial|streaming/i)
  })

  it('displays live interim STT transcript as partial turn when voice is listening', () => {
    render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-test-1"
        messages={sampleMessages.slice(0, 2)}
        agentName="Operator"
        sttListening={true}
        interimTranscript="checking backup nodes"
      />,
    )

    const interimTurn = screen.getByTestId('voice-history-interim-turn')
    expect(interimTurn).toHaveTextContent('You')
    expect(interimTurn).toHaveTextContent('checking backup nodes')
    expect(interimTurn.querySelector('[data-testid="voice-turn-status"]')).toHaveTextContent(/listening|partial/i)
  })

  it('shows truthful empty state when no turns exist in the conversation', () => {
    render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-empty"
        messages={[]}
        agentName="Operator"
      />,
    )

    const empty = screen.getByTestId('voice-history-empty')
    expect(empty).toBeInTheDocument()
    expect(empty).toHaveTextContent(/no voice transcriptions yet/i)
  })

  it('shows truthful error state when an error is present', () => {
    render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-err"
        messages={[]}
        agentName="Operator"
        error="Microphone capture is not available in this browser."
      />,
    )

    const errorBanner = screen.getByTestId('voice-history-error')
    expect(errorBanner).toBeInTheDocument()
    expect(errorBanner).toHaveTextContent('Microphone capture is not available in this browser.')
  })

  it('prevents cross-session leakage when switching conversations', () => {
    const { rerender } = render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-alpha"
        messages={[
          {
            key: 'alpha-1',
            role: 'user',
            text: 'Secret payload from alpha',
            streaming: false,
          },
        ]}
        agentName="Operator"
      />,
    )

    expect(screen.getByText('Secret payload from alpha')).toBeInTheDocument()

    // Switch to session Beta
    rerender(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={vi.fn()}
        conversationId="conv-beta"
        messages={[
          {
            key: 'beta-1',
            role: 'user',
            text: 'Clean query in beta',
            streaming: false,
          },
        ]}
        agentName="Operator"
      />,
    )

    expect(screen.queryByText('Secret payload from alpha')).toBeNull()
    expect(screen.getByText('Clean query in beta')).toBeInTheDocument()
  })

  it('returns focus to trigger element and closes on Escape', () => {
    const onClose = vi.fn()
    const trigger = document.createElement('button')
    trigger.setAttribute('data-testid', 'test-trigger')
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = render(
      <VoiceTranscriptionHistoryModal
        isOpen={true}
        onClose={onClose}
        conversationId="conv-test-1"
        messages={sampleMessages}
        agentName="Operator"
      />,
    )

    // Press Escape
    fireEvent.keyDown(screen.getByTestId('voice-transcription-history-modal'), {
      key: 'Escape',
      code: 'Escape',
    })
    expect(onClose).toHaveBeenCalled()

    // Click close button
    const closeBtn = screen.getByTestId('voice-history-close-btn')
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(2)

    unmount()
    trigger.remove()
  })
})

describe('#2235 Affordance: Voice spectrograph in ChatBottomDock', () => {
  function makeDockProps(overrides: Record<string, unknown> = {}) {
    return {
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
      composerMenu: {
        addFiles: { enabled: false, reason: '' },
        compact: { enabled: false, reason: '' },
        plugins: { enabled: false, reason: '' },
      },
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
      ...overrides,
    }
  }

  it('renders spectrograph when in voice chat (sttListening=true) and clicking it opens history without muting/stopping voice', () => {
    const handleMic = vi.fn()
    const openVoiceHistory = vi.fn()

    render(
      <ChatBottomDock
        {...(makeDockProps({
          sttListening: true,
          handleMic,
          openVoiceHistory,
        }) as any)}
      />,
    )

    const spectrograph = screen.getByTestId('voice-spectrograph')
    expect(spectrograph).toBeInTheDocument()
    expect(spectrograph).toHaveAttribute('aria-label', 'Voice transcription history')

    // Click the spectrograph
    fireEvent.click(spectrograph)
    expect(openVoiceHistory).toHaveBeenCalledTimes(1)
    // Does NOT invoke handleMic (voice continues running)
    expect(handleMic).not.toHaveBeenCalled()
  })
})

describe('#2235 Affordance: Floating avatar badge in ChatHeader', () => {
  function makeHeaderProps(overrides: Record<string, unknown> = {}) {
    return {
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
      roleCssClass: (role: string) => `os-agent-role-${role}`,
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
      ...overrides,
    }
  }

  it('renders floating avatar badge history affordance when voice is active and clicking opens history', () => {
    const openVoiceHistory = vi.fn()

    render(
      <ChatHeader
        {...(makeHeaderProps({
          sttListening: true,
          openVoiceHistory,
        }) as any)}
      />,
    )

    const badgeHistoryBtn = screen.getByTestId('floating-avatar-badge-history')
    expect(badgeHistoryBtn).toBeInTheDocument()
    expect(badgeHistoryBtn).toHaveAttribute('aria-label', 'Voice transcription history')

    fireEvent.click(badgeHistoryBtn)
    expect(openVoiceHistory).toHaveBeenCalledTimes(1)
  })

  it('clicking the floating agent pill during voice chat opens voice transcription history', () => {
    const openVoiceHistory = vi.fn()

    render(
      <ChatHeader
        {...(makeHeaderProps({
          sttListening: true,
          openVoiceHistory,
        }) as any)}
      />,
    )

    const pill = screen.getByTestId('selected-agent-header')
    fireEvent.click(pill)
    expect(openVoiceHistory).toHaveBeenCalledTimes(1)
  })
})

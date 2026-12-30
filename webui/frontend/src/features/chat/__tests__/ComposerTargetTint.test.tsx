import { render, screen, act, fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRef, useState, type ComponentType } from 'react'
import { ChatBottomDock } from '../ChatBottomDock'
import { PerAgentComposerInput } from '../PerAgentComposerInput'
import { rememberProfile, resetAgentProfileCache } from '../../../lib/agentProfile'
import {
  saveComposerTargetTint,
} from '../../../lib/composerTargetTintPrefs'
import { contrastRatio, COMPOSER_TINT_MIN_RATIO } from '../../../lib/composerTargetTint'
import { ALL_MEMBERS_TARGET } from '../../../lib/teamRosters'

vi.mock('../../../lib/userPrefs', () => ({
  fetchUserPrefs: vi.fn(async () => null),
  saveUserPrefs: vi.fn(async () => null),
}))

function createDockBaseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const composerRef = { current: null }
  const composerWrapRef = { current: null }
  return {
    ArrowUp: () => null,
    ChatMessageInput: undefined,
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
    Square: () => null,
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
    composerPlaceholder: 'Type a message…',
    composerRef,
    composerWrapRef,
    chipsDisabled: false,
    chooseSuggestion: vi.fn(),
    contextUsage: null,
    conversationId: 'team-conversation-1',
    demoChips: [],
    filteredSlashItems: [],
    handleCompact: vi.fn(),
    handleComposerKeyDown: vi.fn(),
    handleComposerPaste: vi.fn(),
    handleInputChange: vi.fn(),
    handleMic: vi.fn(),
    handleSelectSlashItem: vi.fn(),
    handleSend: vi.fn(),
    hasSendableDraft: true,
    input: 'Unsent team draft text',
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
    sttListening: false,
    suggestionChips: [],
    ...overrides,
  }
}

interface TeamDockHarnessProps {
  initialTarget?: string
  initialDraft?: string
  onTargetSwitchRef?: (fn: (target: string) => void) => void
}

function TeamChatDockHarness({
  initialTarget = 'member-amber',
  initialDraft = 'Unsent team draft text',
  onTargetSwitchRef,
}: TeamDockHarnessProps) {
  const [memberTarget, setMemberTarget] = useState(initialTarget)
  const [draft, setDraft] = useState(initialDraft)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const composerWrapRef = useRef<HTMLDivElement | null>(null)

  if (onTargetSwitchRef) {
    onTargetSwitchRef(setMemberTarget)
  }

  // Mimic ChatPage send target routing:
  // When memberTarget is ALL_MEMBERS_TARGET, target is explicit empty string ('');
  // otherwise it is the addressed member's ID.
  const composerTargetAgentId =
    memberTarget && memberTarget !== ALL_MEMBERS_TARGET ? memberTarget : ''

  // Representative face for the team header remains member-amber even for All members
  const headerFaceAgentId = 'member-amber'
  const activeChatAgentId = 'team:demo-team'

  const props = createDockBaseProps({
    activeChatAgentId,
    headerFaceAgentId,
    composerTargetAgentId,
    input: draft,
    setInput: setDraft,
    composerRef,
    composerWrapRef,
    conversationId: 'team-conversation-1',
  })

  return (
    <div className="os-app-viewport" data-theme="dark">
      <div className="os-composer" style={{ backgroundColor: 'rgb(38, 38, 38)' }}>
        <ChatBottomDock {...(props as any)} />
      </div>
    </div>
  )
}

describe('ComposerTargetTint — Dock & Page Team Routing and Invariant Proofs', () => {
  beforeEach(() => {
    localStorage.clear()
    resetAgentProfileCache()
    // Configure member-amber (#f59e0b), member-emerald (#10b981), and remote-agent (#3b82f6)
    rememberProfile('member-amber', { avatar_color: '#f59e0b' })
    rememberProfile('member-emerald', { avatar_color: '#10b981' })
    rememberProfile('remote-agent-blue', { avatar_color: '#3b82f6' })
    rememberProfile('agent-colorless', { avatar_color: '' })
  })

  afterEach(() => {
    localStorage.clear()
    resetAgentProfileCache()
  })

  it('dock target switching preserves its mounted textarea and draft', async () => {
    let switchTarget!: (target: string) => void

    await act(async () => {
      render(
        <TeamChatDockHarness
          initialTarget="member-amber"
          initialDraft="Preserved draft content across targets"
          onTargetSwitchRef={(fn) => { switchTarget = fn }}
        />,
      )
    })

    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    const initialElement = textarea

    // 1. Initial: member-amber is addressed
    const amberColor = textarea.style.color
    expect(amberColor).toBeTruthy()
    expect(textarea.style.caretColor).toBe(amberColor)
    expect(textarea.value).toBe('Preserved draft content across targets')

    // 2. Switch to memberB (member-emerald)
    await act(async () => {
      switchTarget('member-emerald')
    })

    const emeraldColor = textarea.style.color
    expect(emeraldColor).toBeTruthy()
    expect(emeraldColor).not.toBe(amberColor)
    expect(textarea.style.caretColor).toBe(emeraldColor)
    // Invariant: textarea element is preserved, not remounted
    expect(screen.getByPlaceholderText('Type a message…')).toBe(initialElement)
    expect(textarea.value).toBe('Preserved draft content across targets')

    // 3. Switch to All members (ALL_MEMBERS_TARGET)
    await act(async () => {
      switchTarget(ALL_MEMBERS_TARGET)
    })

    // Untinted normal theme text
    expect(textarea.style.color).toBe('')
    expect(textarea.style.caretColor).toBe('')
    // Invariant: textarea element is still preserved, draft is still preserved
    expect(screen.getByPlaceholderText('Type a message…')).toBe(initialElement)
    expect(textarea.value).toBe('Preserved draft content across targets')
  })

  it('tints composer for remote target with resolved session/member', async () => {
    const props = createDockBaseProps({
      activeChatAgentId: 'remote:devbox',
      headerFaceAgentId: 'remote-agent-blue',
      composerTargetAgentId: 'remote-agent-blue',
      input: 'Remote command draft',
    })

    await act(async () => {
      render(
        <div className="os-app-viewport" data-theme="dark">
          <div className="os-composer" style={{ backgroundColor: 'rgb(38, 38, 38)' }}>
            <ChatBottomDock {...(props as any)} />
          </div>
        </div>,
      )
    })

    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    expect(textarea.style.color).toBeTruthy()
    expect(textarea.style.caretColor).toBe(textarea.style.color)
  })

  it('input branch 1: plain textarea forwards native event handlers while maintaining tint', async () => {
    const onKeyDown = vi.fn()
    const onPaste = vi.fn()
    const onFocus = vi.fn()
    const onBlur = vi.fn()
    const onCompositionStart = vi.fn()
    const onCompositionEnd = vi.fn()
    const onValueChange = vi.fn()

    const composerRef = { current: null }

    await act(async () => {
      render(
        <div className="os-app-viewport" data-theme="dark">
          <div className="os-composer" style={{ backgroundColor: 'rgb(38, 38, 38)' }}>
            <PerAgentComposerInput
              agentId="agent-amber"
              addressedAgentId="member-amber"
              value="Typing..."
              onValueChange={onValueChange}
              isApiAgent={false}
              composerRef={composerRef}
            composerPlaceholder="Type a message…"
            textareaProps={{
              'aria-label': 'Chat message',
              onKeyDown,
              onPaste,
              onFocus,
              onBlur,
              onCompositionStart,
              onCompositionEnd,
              onChange: (e) => onValueChange(e.target.value),
            }}
          />
        </div>
      </div>,
    )
    })

    const textarea = screen.getByRole('textbox', { name: 'Chat message' }) as HTMLTextAreaElement
    expect(textarea.style.color).toBeTruthy()

    // Test handler forwarding
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)

    fireEvent.focus(textarea)
    expect(onFocus).toHaveBeenCalledTimes(1)

    fireEvent.blur(textarea)
    expect(onBlur).toHaveBeenCalledTimes(1)

    fireEvent.paste(textarea, { clipboardData: { getData: () => 'pasted text' } })
    expect(onPaste).toHaveBeenCalledTimes(1)

    fireEvent.compositionStart(textarea)
    expect(onCompositionStart).toHaveBeenCalledTimes(1)

    fireEvent.compositionEnd(textarea)
    expect(onCompositionEnd).toHaveBeenCalledTimes(1)

    fireEvent.change(textarea, { target: { value: 'New text' } })
    expect(onValueChange).toHaveBeenCalledWith('New text')
  })

  it('input branch 2: API seat with enhanced ChatMessageInput receives derived tint styles', async () => {
    let capturedProps: any = null
    const MockChatMessageInput: ComponentType<any> = (props) => {
      capturedProps = props
      return (
        <textarea
          ref={props.textareaRef}
          data-testid="mock-enhanced-input"
          style={props.textareaProps?.style}
          value={props.value}
          onChange={(e) => props.onApplyText(e.target.value)}
        />
      )
    }

    const composerRef = { current: null }

    await act(async () => {
      render(
        <div className="os-app-viewport" data-theme="dark">
          <div className="os-composer" style={{ backgroundColor: 'rgb(38, 38, 38)' }}>
            <PerAgentComposerInput
              agentId="api_agent"
              addressedAgentId="member-emerald"
              value="API draft"
              onValueChange={vi.fn()}
              isApiAgent={true}
              ChatMessageInput={MockChatMessageInput}
              composerRef={composerRef}
              composerPlaceholder="Type a message…"
              textareaProps={{ 'aria-label': 'Enhanced input' }}
            />
          </div>
        </div>,
      )
    })

    const textarea = screen.getByTestId('mock-enhanced-input') as HTMLTextAreaElement
    expect(textarea).toBeInTheDocument()
    expect(capturedProps).not.toBeNull()
    expect(capturedProps.textareaProps.style.color).toBeTruthy()
    expect(capturedProps.textareaProps.style.caretColor).toBe(capturedProps.textareaProps.style.color)
  })

  it('clears contrast floor >= 4.5:1 against composer background', async () => {
    await act(async () => {
      render(
        <TeamChatDockHarness
          initialTarget="member-amber"
        />,
      )
    })
    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    const derivedColor = textarea.style.color

    const ratio = contrastRatio(derivedColor, 'rgb(38, 38, 38)')
    expect(ratio).not.toBeNull()
    expect(ratio!).toBeGreaterThanOrEqual(COMPOSER_TINT_MIN_RATIO)
  })

  it('disables tint when aesthetics preference is turned off', async () => {
    await act(async () => {
      render(
        <TeamChatDockHarness
          initialTarget="member-amber"
        />,
      )
    })
    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    expect(textarea.style.color).toBeTruthy()

    // Turn off composer target tint
    await act(async () => {
      saveComposerTargetTint(false)
    })

    expect(textarea.style.color).toBe('')
    expect(textarea.style.caretColor).toBe('')

    // Turn it back on
    await act(async () => {
      saveComposerTargetTint(true)
    })
    expect(textarea.style.color).toBeTruthy()
  })

  it('keeps All members neutral when the representative has a colour', async () => {
    await act(async () => {
      render(<TeamChatDockHarness initialTarget={ALL_MEMBERS_TARGET} />)
    })
    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    expect(textarea.style.color).toBe('')
    expect(textarea.style.caretColor).toBe('')
    expect(textarea.value).toBe('Unsent team draft text')
  })

  it('preserves an explicit empty addressed target over a coloured draft owner', async () => {
    await act(async () => {
      render(
        <div className="os-composer" style={{ backgroundColor: 'rgb(38, 38, 38)' }}>
          <PerAgentComposerInput
            agentId="member-amber"
            addressedAgentId=""
            value="Neutral group draft"
            onValueChange={vi.fn()}
            isApiAgent={false}
            composerRef={{ current: null }}
            composerPlaceholder="Explicit empty target"
            textareaProps={{}}
          />
        </div>,
      )
    })
    const textarea = screen.getByPlaceholderText('Explicit empty target') as HTMLTextAreaElement
    expect(textarea.style.color).toBe('')
    expect(textarea.style.caretColor).toBe('')
    expect(textarea.value).toBe('Neutral group draft')
  })

  it('uses theme text for an addressed seat with no configured colour', async () => {
    await act(async () => {
      render(<TeamChatDockHarness initialTarget="agent-colorless" />)
    })
    const textarea = screen.getByPlaceholderText('Type a message…') as HTMLTextAreaElement
    expect(textarea.style.color).toBe('')
    expect(textarea.style.caretColor).toBe('')
    expect(textarea.value).toBe('Unsent team draft text')
  })
})

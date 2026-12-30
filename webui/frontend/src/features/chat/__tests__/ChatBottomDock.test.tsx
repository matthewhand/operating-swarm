import { TokenDiagnosticsModal } from '../../../components/TokenDiagnosticsModal'
/**
 * #856 slice H — the chat bottom dock is an independently testable module
 * (`features/chat/ChatBottomDock.tsx`), moved verbatim out of ChatPage.tsx.
 *
 * Pinned contract (pure move — behavior unchanged):
 *
 * 1. ChatBottomDock renders the composer form (textarea + send/stop), the
 *    connection-status banner when the socket isn't open, and the
 *    context-usage badge slot.
 * 2. Suggestion chips (demo + normal) render above the composer from the
 *    chips passed down.
 * 3. ChatPage consumes the module and no longer declares the bottom-dock
 *    JSX inline.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ChatBottomDock } from '../ChatBottomDock'
import { DurableChatJobs } from '../DurableChatJobs'
import { atRuleBlocks, declaration, readCssSource } from '../../../lib/__tests__/helpers/cssRules'

vi.mock('../../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/api')>('../../../lib/api')
  return {
    ...actual,
    enhancePrompt: vi.fn(),
  }
})

import { enhancePrompt } from '../../../lib/api'
import { saveSendButtonTiers } from '../../../lib/composerAffordances'
const mockEnhancePrompt = vi.mocked(enhancePrompt)

function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ArrowUp: (p: { className?: string }) => <span data-testid="up">{p.className}</span>,
    ChatMessageInput: () => <textarea data-testid="enhanced-input" readOnly />,
    ComposerAttachChips: () => null,
    ComposerPluginsBadge: () => null,
    ComposerSlashPopup: () => null,
    ContextUsageBadge: ({ usage }: { usage: unknown }) => (
      <span data-testid="ctx-badge">{JSON.stringify(usage)}</span>
    ),
    Layers: () => null,
    Mic: () => null,
    Paperclip: () => null,
    Plug: () => null,
    Plus: () => null,
    QueuedSendPane: () => null,
    Reply: () => null,
    Square: () => null,
    SuggestionChips: ({ chips, variant }: { chips: string[]; variant?: string }) => (
      <div data-testid="chips" data-variant={variant ?? ''}>
        {chips.join(',')}
      </div>
    ),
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
    contextUsage: { tokens: 1 },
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
    sttListening: false,
    suggestionChips: ['alpha', 'beta'],
    ...overrides,
  }
}

describe('#856 slice H — ChatBottomDock', () => {
  // The send contract below is about the PAINTED button, so it asks for a tier
  // that paints one. Desktop ships hidden (Enter sends there instead) and a
  // hidden tier paints the clipped stand-in rather than the round button, so
  // without this seed these tests would silently be asserting against a
  // different control than the one they name.
  beforeEach(() => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: true })
  })

  it('renders the composer form and submit affordance', () => {
    render(<ChatBottomDock {...baseProps({ hasSendableDraft: true }) as React.ComponentProps<typeof ChatBottomDock>} />)
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeTruthy()
    expect(screen.getByLabelText('Send')).toBeTruthy()
  })

  it('shows the offline banner only when the socket is not open', () => {
    const { unmount } = render(
      <ChatBottomDock {...baseProps({ status: 'connecting' }) as React.ComponentProps<typeof ChatBottomDock>} />,
    )
    expect(screen.getByTestId('chat-conn-status')).toBeTruthy()
    unmount()
    render(<ChatBottomDock {...baseProps({}) as React.ComponentProps<typeof ChatBottomDock>} />)
    expect(screen.queryByTestId('chat-conn-status')).toBeNull()
  })

  it('honours an explicit denial even on API seats', () => {
    const props = baseProps({ isApiAgent:true, composerMenu:{ plugins:{enabled:false} },
      ComposerPluginsBadge: () => <button>Disallowed plugin</button> })
    render(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} />)
    expect(screen.queryByText('Disallowed plugin')).toBeNull()
  })

  it('extends only API composers and places token meter plus plugins inside the input box', () => {
    const props = baseProps({
      isApiAgent: true,
      showContextUsage: true,
      composerMenu: { plugins: { enabled: true } },
      ComposerPluginsBadge: ({ alwaysShow }: { alwaysShow?: boolean }) => (
        <button type="button" data-testid="test-plugins-trigger">{alwaysShow ? 'Plugins' : 'Status'}</button>
      ),
    })
    render(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} />)
    const composer = document.querySelector('.os-composer')!
    expect(composer).toHaveClass('os-composer--api')
    expect(composer.querySelector('.os-composer-input-row--api')).toBeTruthy()
    expect(composer.querySelector('.os-composer__draft [data-testid="enhanced-input"]')).toBeTruthy()
    expect(composer.querySelector('[data-testid="test-plugins-trigger"]')).toHaveTextContent('Plugins')
    expect(composer.querySelector('[data-testid="context-usage-badge-slot"]')).toBeTruthy()
    expect(composer.querySelector('[data-testid="ctx-badge"]')).toBeTruthy()
    expect(screen.getAllByTestId('context-usage-badge-slot')).toHaveLength(1)
    // The send and microphone controls share the writing row.
    expect(composer.contains(screen.getByLabelText('Send'))).toBe(true)
  })

  it('keeps background work on the API toolbar with Send beside the microphone', () => {
    render(
      <ChatBottomDock
        {...baseProps({
          isApiAgent: true,
          showContextUsage: true,
          backgroundJobProps: {
            conversationId: 'c1',
            enabled: false,
            reason: '',
            draft: '',
            blocked: false,
            prepare: () => null,
            onAccepted: () => {},
            onTerminal: () => {},
          },
        }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    const row = document.querySelector('[data-testid="composer-input-row"]')!
    const jobs = row.querySelector(':scope > .os-composer__jobs')
    const mic = row.querySelector(':scope > [data-testid="composer-mic"]')
    expect(jobs).toBeTruthy()
    expect(jobs!.querySelector('[data-testid="background-work-toggle"]')).toBeTruthy()
    const children = [...row.children]
    expect(children.indexOf(mic as Element)).toBe(children.indexOf(jobs as Element) + 1)

    // ChatPage always passes backgroundJobProps, so this button is on every
    // API composer. A full-width column span has no free cell in the explicit
    // grid and auto-places a new row under the toolbar. The area name is what
    // keeps the background control on the toolbar below the microphone.
    const css = readCssSource()
    expect(declaration(css, '.os-composer--api .os-composer__jobs', 'grid-area')).toBe('jobs')
    expect(declaration(css, '.os-composer--api .os-composer__jobs', 'grid-column')).toBeUndefined()
    expect(declaration(css, '.os-composer--api .os-composer__memory', 'grid-area')).toBe('memory')
    expect(screen.getByRole('button', { name: 'Memories: insert an agent memory' })).toBeVisible()
    // Actual geometry at 1440/805/390/320 is covered by api-toolbar-placement.spec.ts.
  })

  it('caps the API provider popup minimum at phone width even with enlarged root text', () => {
    // min-w-72 grows to 432px at a 24px root font. An unconstrained floor
    // defeats the popup's viewport max-width and hides its first half.
    const css = readCssSource()
    const phone = atRuleBlocks(css, '@media').find(
      (block) => block.prelude.includes('max-width: 639px') && block.body.includes('.os-composer--api .os-composer-picker'),
    )
    expect(phone).toBeTruthy()
    expect(declaration(phone!.body, '.os-composer--api .os-composer-picker', 'min-width'))
      .toBe('min(18rem, calc(100vw - 2rem))')
  })
  it('closes API memory on a same-seat provider switch without consuming the draft', () => {
    const setInput = vi.fn()
    const props = baseProps({
      isApiAgent: true, activeChatAgentId: 'api_agent', input: 'Keep this draft', setInput,
    })
    const { rerender } = render(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} />)
    fireEvent.click(screen.getByRole('button', { name: 'Memories: insert an agent memory' }))
    expect(screen.getByRole('button', { name: 'Close memories dialog' })).toBeVisible()
    rerender(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} isApiAgent={false} />)
    expect(screen.queryByRole('button', { name: 'Close memories dialog' })).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('Keep this draft')).toBeVisible()
    expect(setInput).not.toHaveBeenCalled()
    rerender(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} />)
    expect(screen.queryByRole('button', { name: 'Close memories dialog' })).not.toBeInTheDocument()
  })

  it('keeps plugins and context out of the compact CLI seat', () => {
    const props = baseProps({
      isApiAgent: false,
      showContextUsage: true,
      ComposerPluginsBadge: ({ alwaysShow }: { alwaysShow?: boolean }) => (
        <span data-testid="test-plugins-status">{alwaysShow ? 'inline' : 'outside'}</span>
      ),
    })
    render(<ChatBottomDock {...props as React.ComponentProps<typeof ChatBottomDock>} />)
    const composer = document.querySelector('.os-composer')!
    expect(composer).not.toHaveClass('os-composer--api')
    expect(composer.querySelector('.os-composer__plugins')).toBeNull()
    expect(composer.querySelector('[data-testid="context-usage-badge-slot"]')).toBeNull()
    expect(screen.queryByTestId('test-plugins-status')).toBeNull()
    expect(screen.queryByTestId('context-usage-badge-slot')).toBeNull()
  })

  it('renders suggestion chips passed down and forwards choose', () => {
    render(<ChatBottomDock {...baseProps({ showSuggestionChips: true }) as React.ComponentProps<typeof ChatBottomDock>} />)
    expect(screen.getByTestId('chips')).toHaveTextContent('alpha,beta')
  })

  it('does not pass the empty-state variant to dock or demo chips', () => {
    const { unmount } = render(
      <ChatBottomDock
        {...baseProps({ showSuggestionChips: true }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    expect(screen.getByTestId('chips')).toHaveAttribute('data-variant', '')
    unmount()
    render(
      <ChatBottomDock
        {...baseProps({
          showDemoChips: true,
          demoChips: ['Tour the rail'],
        }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    expect(screen.getByTestId('chips')).toHaveTextContent('Tour the rail')
    expect(screen.getByTestId('chips')).toHaveAttribute('data-variant', '')
  })

  // #1096: the composer carries exactly ONE action — the submit. Stop moved
  // to the generating agent's transcript row (pinned in ChatMessageList and
  // ChatPage.queued tests); the dock never renders a stop, busy or not.
  it('#1096 the dock renders no stop button — submit only, busy or not', () => {
    render(
      <ChatBottomDock
        {...baseProps({ hasSendableDraft: true }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    expect(screen.queryByTestId('composer-stop')).toBeNull()
    expect(screen.getByLabelText('Send')).toBeTruthy()
  })

  // #1070: the primary action is permanently mounted. Idle → disabled send
  // (greyed, not absent); queued+empty → active Send-now (same contract the
  // composer's Enter path implements via interruptRunningTurn); busy → stop.
  it('#1070 the send button is always mounted — disabled when idle', () => {
    render(<ChatBottomDock {...baseProps({}) as React.ComponentProps<typeof ChatBottomDock>} />)
    const send = screen.getByLabelText('Send') as HTMLButtonElement
    expect(send).toBeTruthy()
    expect(send.disabled).toBe(true)
    expect(send.getAttribute('aria-disabled')).toBe('true')
  })

  it('#1070 empty composer with a queued send renders the active Send-now action', () => {
    const onSendNow = vi.fn()
    render(
      <ChatBottomDock
        {...baseProps({ sendNowHint: true, onSendNow }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    const sendNow = screen.getByTestId('composer-send-now') as HTMLButtonElement
    expect(sendNow).toBeTruthy()
    expect(sendNow.disabled).toBe(false)
    fireEvent.click(sendNow)
    expect(onSendNow).toHaveBeenCalledTimes(1)
  })

  it('#1070/#1096 the disabled/active send slots stay consistent while busy', () => {
    render(
      <ChatBottomDock
        {...baseProps({ composerBusy: true, hasSendableDraft: true }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    expect(screen.queryByTestId('composer-stop')).toBeNull()
    expect((screen.getByLabelText('Send') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a tier that hides the button leaves a clipped, named submit in its place', () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    render(
      <ChatBottomDock
        {...baseProps({ hasSendableDraft: true }) as React.ComponentProps<typeof ChatBottomDock>}
      />,
    )
    // Nothing painted…
    expect(screen.queryByTestId('composer-send')).toBeNull()
    // …but the form keeps one control named Send, clipped rather than removed,
    // so hiding the affordance does not delete the action from the tree.
    const clipped = screen.getByTestId('composer-send-sr-only') as HTMLButtonElement
    expect(clipped.className).toBe('sr-only')
    expect(clipped.getAttribute('type')).toBe('submit')
    expect(clipped.disabled).toBe(false)
    expect(screen.getAllByLabelText('Send')).toHaveLength(1)
  })

  it('the clipped submit is disabled while idle, exactly as the painted one is', () => {
    saveSendButtonTiers({ mobile: true, tablet: true, desktop: false })
    render(<ChatBottomDock {...baseProps({}) as React.ComponentProps<typeof ChatBottomDock>} />)
    expect((screen.getByTestId('composer-send-sr-only') as HTMLButtonElement).disabled).toBe(true)
  })

  it('ChatPage consumes the module (no inline bottom-dock JSX)', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    // #856 slice M: the dock renders inside the ChatTranscriptShell — the pin
    // reads the shell for the mount and ChatPage for the absence of inline JSX.
    // Slice P (#927 port): the shell spreads the single flat allChatScope, so
    // the mount pin tracks that contract instead of the old sub-record.
    // eslint-disable-next-line testing-library/no-node-access -- raw source introspection, not DOM probing
    const shell = fs.readFileSync(path.join(__dirname, '..', 'ChatTranscriptShell.tsx'), 'utf8')
    expect(shell).toContain('<ChatBottomDock {...props} />')
    // eslint-disable-next-line testing-library/no-node-access -- raw source introspection, not DOM probing
    const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'pages', 'ChatPage.tsx'), 'utf8')
    expect(src).not.toContain('os-composer-wrap')
  })

  describe('Prompt rewrite action in + menu (#1069)', () => {
    // #1220 made rewrite operator-opt-in; #1242: these tests predate that gate
    // and must opt in explicitly, exactly like production ChatPage does via
    // composerMenuCapabilities({ rewriteEnabled: true }).
    const rewriteOnMenu = {
      addFiles: { enabled: false, reason: '' },
      compact: { enabled: false, reason: '' },
      plugins: { enabled: false, reason: '' },
      rewrite: { enabled: true },
    }

    beforeEach(() => {
      mockEnhancePrompt.mockReset()
    })

    it('renders rewrite prompt action in + menu with disabled state when draft is empty', () => {
      render(
        <ChatBottomDock
          {...baseProps({ plusOpen: true, input: '', composerMenu: rewriteOnMenu }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
      const btn = screen.getByTestId('composer-enhance-button')
      expect(btn).toBeTruthy()
      expect(btn.textContent).toContain('Rewrite prompt with AI')
      expect(btn.getAttribute('aria-disabled')).toBe('true')
    })

    it('shows info toast and closes menu when clicked with empty draft', () => {
      const addToast = vi.fn()
      const setPlusOpen = vi.fn()
      render(
        <ChatBottomDock
          {...baseProps({ plusOpen: true, input: '', addToast, setPlusOpen, composerMenu: rewriteOnMenu }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
      const btn = screen.getByTestId('composer-enhance-button')
      fireEvent.click(btn)
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          title: 'Rewrite prompt',
        }),
      )
      expect(setPlusOpen).toHaveBeenCalledWith(false)
    })

    it('calls enhancePrompt and updates input when clicked with draft', async () => {
      const setInput = vi.fn()
      const setPlusOpen = vi.fn()
      mockEnhancePrompt.mockResolvedValueOnce({
        prompt: 'test prompt',
        enhanced: 'Enhanced test prompt by AI',
      })
      render(
        <ChatBottomDock
          {...baseProps({
            plusOpen: true,
            input: 'test prompt',
            setInput,
            setPlusOpen,
            composerMenu: rewriteOnMenu,
          }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
      const btn = screen.getByTestId('composer-enhance-button')
      expect(btn.getAttribute('aria-disabled')).toBe('false')
      fireEvent.click(btn)

      expect(mockEnhancePrompt).toHaveBeenCalledWith('test prompt')
      expect(setPlusOpen).toHaveBeenCalledWith(false)
      await waitFor(() => {
        expect(setInput).toHaveBeenCalledWith('Enhanced test prompt by AI')
      })
    })

    it('handles failure with an error toast', async () => {
      const addToast = vi.fn()
      mockEnhancePrompt.mockRejectedValueOnce(new Error('Backend error'))
      render(
        <ChatBottomDock
          {...baseProps({
            plusOpen: true,
            input: 'failing prompt',
            addToast,
            composerMenu: rewriteOnMenu,
          }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
      const btn = screen.getByTestId('composer-enhance-button')
      fireEvent.click(btn)

      await waitFor(() => {
        expect(addToast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'error',
            title: 'Enhance prompt',
          }),
        )
      })
    })
  })

  // #2431: Compact used to paint the same `Layers` glyph as durable jobs, so
  // the two composer affordances were indistinguishable by icon. This asserts
  // on the rendered SVG that lucide emits, not on the source text, and pins
  // that the rest of the item — label, testid, tooltip, action — survived.
  describe('#2431 Compact has its own glyph, distinct from durable jobs', () => {
    const compactOnMenu = {
      addFiles: { enabled: false, reason: '' },
      compact: { enabled: true, reason: '' },
      plugins: { enabled: false, reason: '' },
    }

    function renderCompact() {
      return render(
        <ChatBottomDock
          {...baseProps({ plusOpen: true, composerMenu: compactOnMenu }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
    }

    it('renders Minimize2, not Layers, and stays usable', () => {
      const handleCompact = vi.fn()
      render(
        <ChatBottomDock
          {...baseProps({ plusOpen: true, composerMenu: compactOnMenu, handleCompact }) as React.ComponentProps<typeof ChatBottomDock>}
        />,
      )
      expect(screen.queryByTestId('composer-compact-button')).toBeNull()
      render(<TokenDiagnosticsModal isOpen onClose={vi.fn()} tokenCount={300}
        compactsCount={0} toolCallsCount={0} messageCount={0} userMessageCount={0}
        assistantMessageCount={0} onCompact={handleCompact} />)
      expect(handleCompact).not.toHaveBeenCalled()
      const btn = screen.getByTestId('composer-compact-button')
      expect(btn.textContent).toContain('Compact')
      expect(btn.getAttribute('title')).toBe('Summarise this conversation and reclaim context')
      expect(btn).toContainHTML('lucide-minimize-2')
      expect(btn).not.toContainHTML('lucide-layers')
      fireEvent.click(btn)
      expect(handleCompact).toHaveBeenCalledTimes(1)
    })

    it('leaves the Layers glyph on durable jobs', () => {
      renderCompact()
      render(
        <DurableChatJobs
          conversationId="c1"
          enabled={false}
          reason=""
          draft=""
          blocked={false}
          prepare={() => null}
          onAccepted={() => {}}
          onTerminal={() => {}}
        />,
      )
      const toggle = screen.getByTestId('background-work-toggle')
      expect(toggle).toContainHTML('lucide-layers')
    })
  })

  it('the mic hold does not open a context menu', () => {
    render(<ChatBottomDock {...baseProps({}) as React.ComponentProps<typeof ChatBottomDock>} />)
    const mic = screen.getByTestId('composer-mic')
    expect(mic.className).toContain('os-composer__mic')
    expect(fireEvent.contextMenu(mic)).toBe(false)
    const css = fs.readFileSync(path.resolve(__dirname, '../../../index.css'), 'utf8')
    expect(css).toMatch(/\.os-composer__mic\s*\{[^}]*touch-action:\s*none/)
  })
})

it('shows reported cache, an unavailable gap and a separate route change only for the active thread', () => {
  const cache_history = [
    { cached_input_tokens: 400, model: 'route-a', gateway: 'primary' },
    { cached_input_tokens: 800, model: 'route-a', gateway: 'primary' },
    { cached_input_tokens: null, model: 'route-a', gateway: 'primary' },
    { cached_input_tokens: 0, model: 'route-b', gateway: 'primary' },
  ]
  const props = baseProps({ isApiAgent:true, contextUsage: { conversation_id: 'c1', cache_history } })
  const { rerender } = render(<ChatBottomDock {...props} />)
  const trend = screen.getByTestId('chat-cache-trend')
  const summary = screen.getByLabelText('Cached input trend and recent turn values')
  expect(summary.tagName).toBe('SUMMARY')
  expect(summary).toHaveTextContent('Cache 0')
  expect(trend.querySelector('path')?.getAttribute('d')?.match(/M/g)).toHaveLength(2)
  expect(trend.querySelectorAll('circle')).toHaveLength(3)
  expect(trend.querySelectorAll('line')).toHaveLength(1)
  fireEvent.click(summary)
  expect(screen.getByRole('list', { name: 'Recent cached input observations' })).toHaveTextContent('Unreported')
  expect(screen.getByRole('list', { name: 'Recent cached input observations' })).toHaveTextContent('Route changed')
  rerender(<ChatBottomDock {...props} conversationId="c2" />)
  expect(screen.queryByTestId('chat-cache-trend')).toBeNull()
})

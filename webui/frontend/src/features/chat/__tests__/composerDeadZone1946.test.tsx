/**
 * #1946 — the composer painted its controls past its own edge on a phone, and
 * the spill swallowed every send.
 *
 * Measured on a real 320px viewport (Chromium, the live `ChatBottomDock`, the
 * live stylesheet — the harness is `scripts/measure-composer-dead-zone-1946.mjs`,
 * which is where the numbers below come from):
 *
 *     .os-composer      16…260   clientWidth 242
 *       inner flex row  23…342   318 wide  -> 89px past the composer's content
 *                                           edge (min-width: auto)
 *       __mic           305…342   -> entirely outside the 320px viewport
 *       __send          268…304   -> a tap here hit the routing pill instead
 *
 * The inner row is a flex item, and a flex item's `min-width` defaults to
 * `auto` — its content-based minimum. The textarea's intrinsic (`cols`) width
 * is far wider than the composer's content box on a phone, so the row refused
 * to shrink and its children painted outside. At 150% text the row reached
 * 405px inside a 320px viewport: the textarea covered the send button
 * completely, the document scrolled sideways, and nothing but the input was
 * reachable.
 *
 * WHY THIS FILE IS LAYOUT-FREE
 * ----------------------------
 * jsdom has no layout engine. Every `getBoundingClientRect()` is zero-sized, so
 * the overflow itself is invisible here — a geometry assertion in jsdom would
 * be vacuous, and several are already written that way elsewhere in this repo.
 * What IS visible in jsdom is the CAUSE: the flex row's computed `min-width`.
 * `auto` is a readable answer with no layout engine involved, `0px` is not,
 * and that single declaration is what makes the overflow impossible.
 *
 * So every test here asserts at least one claim that only the fix can satisfy,
 * and each also carries a claim about the composer that already worked and
 * must keep working. The geometry half — who wins the hit test, whether a
 * control is off-screen, whether the page scrolls sideways, whether containment
 * would clip the upward-escaping `+` menu — lives in the Chromium harness,
 * because a fake assertion of it would be worth nothing.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ChatBottomDock } from '../ChatBottomDock'

vi.mock('../../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/api')>('../../../lib/api')
  return { ...actual, enhancePrompt: vi.fn() }
})

function props(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ArrowUp: () => <span data-testid="up" />,
    ChatMessageInput: () => <textarea data-testid="enhanced-input" readOnly />,
    ComposerAttachChips: () => null,
    ComposerPluginsBadge: () => null,
    ComposerSlashPopup: () => null,
    ContextUsageBadge: () => null,
    Layers: () => null,
    Mic: () => <span data-testid="mic-icon" />,
    Paperclip: () => null,
    Plug: () => null,
    Plus: () => <span data-testid="plus-icon" />,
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
    composerPlaceholder: 'Message …',
    composerRef: { current: null },
    composerWrapRef: { current: null },
    chipsDisabled: false,
    chooseSuggestion: vi.fn(),
    contextUsage: null,
    conversationId: 'c1',
    demoChips: [],
    describeSpeechPath: () => 'stt',
    enqueueComposerFiles: vi.fn(),
    fileInputRef: { current: null },
    filesFromList: () => [],
    filteredSlashItems: [],
    generationIsInFlight: () => false,
    handleCompact: vi.fn(),
    handleComposerCompositionEnd: vi.fn(),
    handleComposerCompositionStart: vi.fn(),
    handleComposerDragEnter: vi.fn(),
    handleComposerDragLeave: vi.fn(),
    handleComposerDragOver: vi.fn(),
    handleComposerDrop: vi.fn(),
    handleComposerKeyDown: vi.fn(),
    handleComposerPaste: vi.fn(),
    handleInputChange: vi.fn(),
    handleMic: vi.fn(),
    handleMicPointerCancel: vi.fn(),
    handleMicPointerDown: vi.fn(),
    handleMicPointerUp: vi.fn(),
    handleSelectSlashItem: vi.fn(),
    handleSend: vi.fn(),
    hasSendableDraft: true,
    input: 'draft',
    isApiAgent: false,
    isSlashOpen: false,
    messages: [],
    onSendQueuedImmediately: vi.fn(),
    onSendNow: vi.fn(),
    pendingAttachments: [],
    pluginsPanelOpen: false,
    plusOpen: false,
    plusRef: { current: null },
    queued: { rows: [] },
    queuedPaneMaxHeightPx: () => 320,
    recentSlashIds: [],
    removeAttachment: vi.fn(),
    // A stand-in control carrying the composer's own box classes, so the row
    // under test holds a realistic set of fixed-size children. Its real
    // geometry is asserted in the Chromium harness, where layout exists.
    renderRoutingPicker: () => (
      <button type="button" className="os-routing-pill" aria-label="Routing" />
    ),
    replyTarget: null,
    sendNowHint: false,
    setInput: vi.fn(),
    setPluginsPanelOpen: vi.fn(),
    setPlusOpen: vi.fn(),
    setQueuedHoldIds: vi.fn(),
    setReplyTarget: vi.fn(),
    setSlashSelectedIndex: vi.fn(),
    setTokenDiagOpen: vi.fn(),
    showContextUsage: false,
    showDemoChips: false,
    showSuggestionChips: false,
    slashQuery: '',
    slashSelectedIndex: 0,
    sttListening: false,
    sttPathUsed: null,
    suggestionChips: [],
    transcriptHeightPx: 600,
    activeChatAgentId: 'codey',
    bottomDockRef: { current: null },
    ...overrides,
  }
}

function renderDock(overrides: Record<string, unknown> = {}) {
  return render(<ChatBottomDock {...(props(overrides) as React.ComponentProps<typeof ChatBottomDock>)} />)
}

function inputRow(): HTMLElement {
  const row = document.querySelector('[data-testid="composer-input-row"]')
  if (!row) throw new Error('the composer input row is missing; the selector has drifted')
  return row as HTMLElement
}

function composer(): HTMLElement {
  const el = document.querySelector('.os-composer')
  if (!el) throw new Error('the composer box is missing; the selector has drifted')
  return el as HTMLElement
}

describe('#1946 the composer row is bounded by the composer, not by its content', () => {
  it('the input row declares a shrinkable floor, and the composer stays a non-clipping box', () => {
    renderDock()
    // THE assertion. `auto` on a flex item resolves to its content-based
    // minimum size, which is what stopped this row from shrinking. jsdom reports
    // the initial value with no layout engine involved, so this is checkable
    // here and reads `auto` on the unfixed tree.
    const minWidth = getComputedStyle(inputRow()).minWidth
    expect(minWidth).not.toBe('auto')
    // `0` and not a px/rem floor: any positive floor reintroduces the same
    // overflow at a narrower width, and a px floor would not scale with the
    // reader's text size in an otherwise rem-based composer.
    expect(minWidth).toBe('0px')

    // The other half of the decision, and it is a refusal: no `overflow`
    // containment is added to the row or to `.os-composer`, because the `+`
    // menu and the provider popup escape the composer upward. Chromium
    // measured `overflow-x: clip` on `.os-composer` truncating the `+` menu at
    // 150% text and the provider popup at 320px — a dead Send traded for a
    // dead menu. This pins that refusal so the next person to "harden" the
    // composer hits it.
    expect(getComputedStyle(composer()).overflowX).toBe('visible')
    expect(getComputedStyle(composer()).overflowY).toBe('visible')
    expect(getComputedStyle(inputRow()).overflowX).toBe('visible')
  })

  it('the row stays shrinkable in every composer state, not just the plain one', () => {
    // The row changes class with state: a reply target, attachments or queued
    // sends swap `flex-1` for `w-full` and stack the composer into a column. A
    // floor that only the plain composer cleared would leave the reply and
    // queued states broken on exactly the narrow screens that need them.
    for (const state of [
      { label: 'plain', overrides: {} },
      { label: 'reply target', overrides: { replyTarget: { speaker: 'Codey', text: 'hi' } } },
      { label: 'attachments', overrides: { pendingAttachments: [{ id: 'f1', name: 'a.txt' }] } },
      { label: 'queued sends', overrides: { queued: { rows: [{ id: 'q1', text: 'later' }] } } },
      { label: 'voice note offer', overrides: { voiceNoteOffer: { previewUrl: 'blob:x', transcribe: false } } },
    ]) {
      const view = renderDock(state.overrides)
      expect(
        getComputedStyle(inputRow()).minWidth,
        `${state.label}: the row must stay shrinkable`,
      ).toBe('0px')
      view.unmount()
    }
  })

  it('every control is still mounted in the same DOM order', () => {
    const key = 'os.composerSendButtonTiers'
    localStorage.setItem(key, JSON.stringify({ mobile: true, tablet: true, desktop: true }))
    try { renderDock() } finally { localStorage.removeItem(key) }
    expect(getComputedStyle(inputRow()).minWidth).toBe('0px')

    // Keep the original keyboard order: Add, message input, routing, mic.
    // The text and picker now have layout-only wrappers so the API seat can
    // expand without moving or remounting their interactive descendants.
    const rowChildren = [...inputRow().children]
    expect(rowChildren).toHaveLength(5)
    expect(rowChildren[0].querySelector('[data-testid="composer-plus-button"]')).toBeTruthy()
    expect(rowChildren[1]).toHaveClass('os-composer__draft')
    expect(rowChildren[1].querySelector('[aria-label="Chat message"]')).toBeTruthy()
    expect(rowChildren[2]).toHaveClass('os-composer__routing')
    expect(rowChildren[2].querySelector('[aria-label="Routing"]')).toBeTruthy()
    expect(rowChildren[3].getAttribute('data-testid')).toBe('composer-mic')
    for (const control of [
      screen.getByTestId('composer-plus-button'),
      screen.getByLabelText('Chat message'),
      screen.getByLabelText('Routing'),
      screen.getByTestId('composer-mic'),
    ]) {
      expect(inputRow().contains(control), `${control.getAttribute('aria-label')} must stay in the row`).toBe(true)
    }

    const send = screen.getByLabelText('Send')
    expect(inputRow().contains(send)).toBe(true)
    expect(composer().contains(send)).toBe(true)
    expect(send.previousElementSibling).toBe(screen.getByTestId('composer-mic'))
    expect(inputRow().parentElement).toBe(composer())
  })

  it('the controls keep their own handlers, and the row is still shrinkable', () => {
    const handleMic = vi.fn()
    const handleSend = vi.fn()
    const handlePlus = vi.fn()
    const { unmount } = renderDock({ handleMic, handleSend, setPlusOpen: handlePlus })
    expect(getComputedStyle(inputRow()).minWidth).toBe('0px')

    const mic = screen.getByTestId('composer-mic')
    expect(mic.getAttribute('aria-label')).toBe('Voice input')
    expect(mic.getAttribute('aria-pressed')).toBe('false')
    mic.click()
    expect(handleMic).toHaveBeenCalledTimes(1)

    screen.getByTestId('composer-plus-button').click()
    expect(handlePlus).toHaveBeenCalledTimes(1)

    // Enter-to-send lives entirely in this form's submit handler, so the row
    // must stay inside a form.
    const form = inputRow().closest('form')
    expect(form, 'the composer must stay a form').toBeTruthy()
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(handleSend).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('nothing becomes unreachable: no control is hidden, aria-hidden or untabbable', () => {
    // An off-screen button is a keyboard problem too: at 150% text the mic left
    // the viewport entirely before the fix, so Tab reached a control the
    // operator could not see. Nothing the fix touches may introduce `display:
    // none`, `hidden`, `aria-hidden` or `tabindex="-1"`.
    const { unmount } = renderDock({ sttListening: true })
    expect(getComputedStyle(inputRow()).minWidth).toBe('0px')
    for (const control of [
      screen.getByTestId('composer-plus-button'),
      screen.getByLabelText('Chat message'),
      screen.getByLabelText('Routing'),
      screen.getByTestId('composer-mic'),
    ]) {
      const name = control.getAttribute('aria-label') ?? control.tagName
      expect(getComputedStyle(control).display, `${name} must stay displayed`).not.toBe('none')
      expect(control.getAttribute('hidden'), `${name} must not be hidden`).toBeNull()
      expect(control.getAttribute('aria-hidden'), `${name} must stay announced`).not.toBe('true')
      expect(control.getAttribute('tabindex'), `${name} must stay in the tab order`).not.toBe('-1')
    }
    // The listening state is a swap, not a mount: same button, same node.
    expect(screen.getByTestId('composer-mic').getAttribute('aria-label')).toBe('Stop voice input')
    expect(screen.getAllByTestId('composer-mic')).toHaveLength(1)
    unmount()
  })

  it('the composer picker stays a routing-only control inside the row', () => {
    // AGENTS.md: the composer provider dropdown adjusts routing params only —
    // it must never switch the active seat. A change to the row must not turn
    // it into a form submitter or move it out of the row.
    renderDock()
    expect(getComputedStyle(inputRow()).minWidth).toBe('0px')
    const picker = screen.getByLabelText('Routing')
    expect(picker.getAttribute('type'), 'the picker must not submit the composer form').toBe('button')
    expect(inputRow().contains(picker)).toBe(true)
    expect(picker.closest('form')).toBe(inputRow().closest('form'))
  })

  it('the composer declares no fixed pixel geometry, so the fix scales with text', () => {
    // This composer is rem-based (188 `font-size` declarations, 4 of them px),
    // so a px length in a composer declaration is the same bug class as a px
    // measurement: it does not scale with the reader's text size. The floor the
    // fix introduces must be unit-free.
    renderDock()
    for (const el of [composer(), inputRow()]) {
      // React serialises a zero length as `0px`, which is the one px that
      // carries no size: what must not appear is a NON-ZERO px length.
      const style = (el.getAttribute('style') ?? '').replace(/0px/g, '')
      expect(style, 'no non-zero px length in an inline composer style').not.toMatch(/-?\d+(\.\d+)?px/)
    }
    expect(getComputedStyle(inputRow()).minWidth).toBe('0px')
  })
})

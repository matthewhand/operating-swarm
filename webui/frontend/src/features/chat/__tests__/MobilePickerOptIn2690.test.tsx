import { afterEach, describe, expect, it, vi } from "vitest"
import { createRef } from "react"
import { render, screen } from "@testing-library/react"
import { ChatBottomDock } from "../ChatBottomDock"

const Icon = () => <span />

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    ArrowUp: Icon,
    ChatMessageInput: (p: { value: string; onChange: (v: string) => void; textareaProps?: Record<string, unknown> }) => (
      <textarea
        value={p.value}
        onChange={(e) => p.onChange(e.target.value)}
        aria-label={(p.textareaProps?.["aria-label"] as string) || "Chat message"}
      />
    ),
    ComposerAttachChips: () => null,
    ComposerPluginsBadge: () => null,
    ComposerPluginsPanel: () => null,
    ComposerSlashPopup: () => null,
    ContextUsageBadge: () => null,
    Mic: Icon,
    Paperclip: Icon,
    Plug: Icon,
    Plus: Icon,
    QueuedSendPane: () => null,
    Reply: Icon,
    SuggestionChips: () => null,
    activeChatAgentId: "support",
    addToast: vi.fn(),
    authRejected: false,
    awaitingAssistant: false,
    bottomDockRef: createRef<HTMLDivElement>(),
    chipsDisabled: false,
    chooseSuggestion: vi.fn(),
    composerDragOver: false,
    composerMenu: {
      addFiles: { enabled: false, reason: "n/a" },
      compact: { enabled: false },
      plugins: { enabled: false, reason: "n/a" },
      rewrite: { enabled: false },
    },
    composerPlaceholder: "Message",
    composerRef: createRef<HTMLTextAreaElement>(),
    composerShowProvider: false,
    composerTargetAgentId: "support",
    composerWrapRef: createRef<HTMLDivElement>(),
    contextUsage: null,
    conversationId: "conv-1",
    demoChips: [],
    describeSpeechPath: () => "",
    enqueueComposerFiles: vi.fn(),
    fileInputRef: createRef<HTMLInputElement>(),
    filesFromList: () => [],
    filteredSlashItems: [],
    generationIsInFlight: () => false,
    handleCompact: vi.fn(),
    handleComposerDragEnter: vi.fn(),
    handleComposerDragLeave: vi.fn(),
    handleComposerDragOver: vi.fn(),
    handleComposerDrop: vi.fn(),
    handleComposerCompositionStart: vi.fn(),
    handleComposerCompositionEnd: vi.fn(),
    handleComposerKeyDown: vi.fn(),
    handleComposerPaste: vi.fn(),
    handleInputChange: vi.fn(),
    handleMic: vi.fn(),
    handleMicPointerDown: vi.fn(),
    handleMicPointerUp: vi.fn(),
    handleMicPointerCancel: vi.fn(),
    handleSelectSlashItem: vi.fn(),
    handleSend: vi.fn(),
    hasSendableDraft: true,
    input: "KEEP THIS MOBILE DRAFT",
    isApiAgent: true,
    isSlashOpen: false,
    messages: [],
    onSendNow: vi.fn(),
    onSendQueuedImmediately: vi.fn(),
    openVoiceHistory: vi.fn(),
    pendingAttachments: [],
    pluginsPanelOpen: false,
    plusOpen: true,
    plusRef: createRef<HTMLDivElement>(),
    queued: { rows: [] },
    queuedPaneMaxHeightPx: () => 160,
    recentSlashIds: [],
    removeAttachment: vi.fn(),
    retryAttachment: vi.fn(),
    renderRoutingPicker: () => null,
    replyTarget: null,
    selectedBlueprint: "support",
    sendNowHint: "",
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
    slashQuery: "",
    slashSelectedIndex: 0,
    status: "connected",
    sttListening: false,
    sttPathUsed: null,
    suggestionChips: [],
    transcriptHeightPx: 400,
    ...overrides,
  }
}

const originalWidth = window.innerWidth

afterEach(() => {
  localStorage.clear()
  Object.defineProperty(window, "innerWidth", {
    value: originalWidth,
    configurable: true,
    writable: true,
  })
})

describe("provider picker visibility respects Settings", () => {
  it("does not insert a second visible control when the picker is hidden", () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true })
    const setInput = vi.fn()
    const renderRoutingPicker = vi.fn()
    render(<ChatBottomDock {...makeProps({ composerShowProvider: false, setInput, renderRoutingPicker })} />)
    expect(screen.queryByRole("button", { name: "Show model selector" })).toBeNull()
    expect(renderRoutingPicker).not.toHaveBeenCalled()
    expect(setInput).not.toHaveBeenCalled()
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("KEEP THIS MOBILE DRAFT")
  })
  it("keeps supported non-API controls available when the API picker is hidden", () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true })
    render(<ChatBottomDock {...makeProps({
      isApiAgent: false,
      composerShowProvider: false,
      renderRoutingPicker: () => <select aria-label="Model" />,
    })} />)
    expect(screen.getByRole("combobox", { name: "Model" })).toBeVisible()
  })

  it("renders the existing picker when enabled", () => {
    const renderRoutingPicker = vi.fn(() => <select aria-label="Model" />)
    render(<ChatBottomDock {...makeProps({ composerShowProvider: true, renderRoutingPicker })} />)
    expect(screen.getByRole("combobox", { name: "Model" })).toBeVisible()
    expect(screen.queryByTestId("composer-show-provider-button")).toBeNull()
  })
})

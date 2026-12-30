import { WorkingChip } from './workspace/Delegations'
import { ChatCacheTrend } from './ChatCacheTrend'
/**
 * #856 slice H — the chat bottom dock, moved verbatim from ChatPage.tsx.
 *
 * Renders everything under the message list: demo/suggestion chips, the
 * connection-status banner, the context-usage badge, and the composer form
 * (slash popup, provider pill, attachments tray, input, mic, send/stop).
 * ChatPage owns all state and passes it down as one props object.
 */

import { createPortal } from 'react-dom'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { enhancePrompt } from '../../lib/api'
import { reconnectSpaSocket } from '../../lib/spaSocket'
import { reconnectHerdrStatusFeed } from '../../lib/herdrStatusSocket'
import { MemoryPickerDialog } from '../../components/MemoryPickerDialog'
import { PerAgentComposerInput } from './PerAgentComposerInput'
import { DurableChatJobs } from './DurableChatJobs'
import { ComposerMemoryBadge } from '../../components/ComposerMemoryBadge'
import { ComposerMemoryModal } from '../../components/ComposerMemoryModal'
import {
  COMPOSER_SEND_BUTTON_TIERS_EVENT,
  currentSendButtonResolved,
} from '../../lib/composerAffordances'
// #1347: scoped overflow fix — the dock is opaque and full-bleed to the
// transcript edges so scrolled rows never bleed past the composer.
import './chatTranscriptOverflow.css'

const PluginCatalog = lazy(() => import('../../components/PluginsPopup'))

export interface ChatBottomDockProps {
  [key: string]: any
}

export const ChatBottomDock = function ChatBottomDock(props: ChatBottomDockProps) {
    const { ArrowUp, ChatMessageInput, ComposerAttachChips, ComposerPluginsBadge, ComposerSlashPopup, ContextUsageBadge, Mic, Plus, QueuedSendPane, Reply, SuggestionChips, activeChatAgentId, addToast, signInRequired, signInHref, bottomDockRef, chipsDisabled, chooseSuggestion, composerDragOver, composerMenu, composerPlaceholder, composerRef, composerShowProvider, composerTargetAgentId, composerWrapRef, contextUsage, conversationId, demoChips, describeSpeechPath, enqueueComposerFiles, fileInputRef, filesFromList, filteredSlashItems, handleComposerDragEnter, handleComposerDragLeave, handleComposerDragOver, handleComposerDrop, handleComposerCompositionStart, handleComposerCompositionEnd, handleComposerKeyDown, handleComposerPaste, handleInputChange, handleMic, handleMicPointerDown, handleMicPointerUp, handleMicPointerCancel, voiceNoteRecording, voiceNoteOffer, sendVoiceNote, cancelVoiceNote, chooseVoiceNoteTranscription, handleSelectSlashItem, handleSend, hasSendableDraft, input, isApiAgent, isSlashOpen, onSendNow, onSendQueuedImmediately, queueSessionKey, queueRouteReady = true, recipientHolds, sendingQueuedRowId, queueWaitingLabel, openVoiceHistory, pendingAttachments, plusRef, queued, queuedPaneMaxHeightPx, recentSlashIds, removeAttachment, retryAttachment, renderRoutingPicker, replyTarget, selectedBlueprint, sendNowHint, setInput, setPlusOpen, setQueuedHoldIds, setReplyTarget, setSlashSelectedIndex, setTokenDiagOpen, showContextUsage, showDemoChips, showSuggestionChips, slashQuery, slashSelectedIndex, status, sttListening, sttPathUsed, suggestionChips, transcriptHeightPx } = props as any
    const SparklesIcon = props.Sparkles || Sparkles
    /* Per-tier send-button visibility, resolved HERE rather than through
       ChatPage's props object: one localStorage read plus one listener, the
       same shape `ChatMessageInput` uses for its own pref.

       Two things this pref does NOT do, both of which used to be open risks:

       Enter-to-send. `<textarea>` never submits a form on Enter, so the keyboard
       path lives entirely in `handleComposerKeyDown` and removing the painted
       submit cannot break it.

       The form's ability to submit at all. A hidden tier paints a clipped
       `sr-only` submit in the button's place, so the action keeps a name in the
       accessibility tree. Both are pinned in ChatBottomDock.sendVisibility. */
    const [showSend, setShowSend] = useState(() => currentSendButtonResolved())
    const memoryScope = isApiAgent ? JSON.stringify([activeChatAgentId, conversationId]) : null
    const [memoryTarget, setMemoryTarget] = useState('')
    const memoryModalOpen = memoryScope !== null && memoryTarget === memoryScope
    const setMemoryModalOpen = (open: boolean) => setMemoryTarget(open && memoryScope !== null ? memoryScope : '')
    useEffect(() => {
      const sync = () => setShowSend(currentSendButtonResolved())
      window.addEventListener(COMPOSER_SEND_BUTTON_TIERS_EVENT, sync)
      window.addEventListener('storage', sync)
      return () => {
        window.removeEventListener(COMPOSER_SEND_BUTTON_TIERS_EVENT, sync)
        window.removeEventListener('storage', sync)
      }
    }, [])

    const [enhancingLocal, setEnhancingLocal] = useState(false)
    const enhancing = props.enhancing ?? enhancingLocal
    const [localTarget, setLocalTarget] = useState('')
    const memoryOpen = memoryScope !== null && localTarget === memoryScope
    const setMemoryOpen = (open: boolean) => setLocalTarget(open && memoryScope !== null ? memoryScope : '')
    useEffect(() => {
      setMemoryTarget('')
      setLocalTarget('')
    }, [memoryScope])
    const pluginsAllowed = isApiAgent && composerMenu?.plugins?.enabled !== false
    // Pin both faces to this conversation. Other tabs publish a different
    // currentAgent through storage, which must not retarget a toggle.
    const [catalogSeat, setCatalogSeat] = useState<string | null>(null)
    const pluginTrigger = useRef<HTMLDivElement>(null)
    const pluginShortcut = catalogSeat === activeChatAgentId
    const closeShortcut = () => {
      setCatalogSeat(null)
      pluginTrigger.current?.querySelector('button')?.focus({ preventScroll: true })
    }
    useEffect(() => {
      if (catalogSeat !== null && (!pluginsAllowed || catalogSeat !== activeChatAgentId)) setCatalogSeat(null)
    }, [activeChatAgentId, catalogSeat, pluginsAllowed])
    const memorySeat = String(selectedBlueprint || activeChatAgentId || '')
    const showLocalMemory = isApiAgent && memorySeat === 'api_agent'

    const draftScope = JSON.stringify([activeChatAgentId, conversationId, input])
    const currentDraft = useRef(draftScope)
    useEffect(() => {
      currentDraft.current = draftScope
      return () => { currentDraft.current = '' }
    }, [draftScope])
    const defaultHandleEnhance = useCallback(async () => {
      const draft = (input || '').trim()
      if (!draft || enhancing) return
      setEnhancingLocal(true)
      setPlusOpen(false)
      try {
        const res = await enhancePrompt(draft)
        const enhanced = (res.enhanced || '').trim()
        if (enhanced && currentDraft.current === draftScope) {
          setInput(enhanced)
          requestAnimationFrame(() => {
            if (composerRef?.current) {
              composerRef.current.focus()
              const len = enhanced.length
              composerRef.current.setSelectionRange(len, len)
            }
          })
        }
      } catch {
        addToast({
          type: 'error',
          title: 'Enhance prompt',
          message: 'The model could not enhance this draft. Try again shortly.',
        })
      } finally {
        setEnhancingLocal(false)
      }
    }, [addToast, composerRef, draftScope, enhancing, input, setInput, setPlusOpen])

    const handleEnhance = props.handleEnhance || defaultHandleEnhance

  return (
    <>
        <div
          ref={bottomDockRef}
          className={props.focusedReplyComposer
            ? 'os-chat-bottom-dock bg-base-100 border-t border-base-content/5 pb-2'
            : 'os-chat-bottom-dock os-chat-composer-shroud sticky bottom-0 z-20 -mb-3 bg-base-100 border-t border-base-content/5'}
          data-testid="chat-bottom-dock"
        >

          {!props.focusedReplyComposer && showDemoChips ? (
            <SuggestionChips
              chips={demoChips}
              disabled={chipsDisabled}
              onChoose={chooseSuggestion}
            />
          ) : !props.focusedReplyComposer && showSuggestionChips ? (
            <SuggestionChips
              chips={suggestionChips}
              disabled={chipsDisabled}
              onChoose={props.chooseGeneratedSuggestion ?? chooseSuggestion}
            />
          ) : null}
          {signInRequired || status !== 'open' ? (
            <div
              className="os-conn-status"
              data-testid={signInRequired ? 'chat-auth-required' : 'chat-conn-status'}
              aria-live="polite"
            >
              <span className="os-conn-status__dot" aria-hidden="true" />
              <span className="os-conn-status__label">
                {signInRequired ? (
                  <>
                    <a href={signInHref} className="link font-semibold">Sign in</a>
                    {' to chat. Your draft is kept locally. '}
                    <button
                      type="button"
                      className="link font-semibold"
                      data-testid="chat-retry-connection"
                      onClick={() => {
                        reconnectSpaSocket()
                        reconnectHerdrStatusFeed()
                      }}
                    >
                      Retry connection
                    </button>
                  </>
                ) : (
                  <>
                    {props.focusedReplyComposer ? 'Chat is offline. Your reply stays in this draft. ' :
                      props.composerDraft ? 'Chat is offline. Your draft stays in the composer. ' :
                        'Chat is offline — you can keep typing; sends will queue until it reconnects. '}
                    <button
                      type="button"
                      className="link font-semibold"
                      data-testid="chat-retry-connection"
                      onClick={() => {
                        reconnectSpaSocket()
                        reconnectHerdrStatusFeed()
                      }}
                    >
                      Retry connection
                    </button>
                  </>
                )}
              </span>
            </div>
          ) : null}
          {!props.focusedReplyComposer && isApiAgent && conversationId && contextUsage?.conversation_id === conversationId ? (
            <ChatCacheTrend key={conversationId} history={contextUsage.cache_history} />
          ) : null}
          {!props.focusedReplyComposer && <WorkingChip />}
          {!props.focusedReplyComposer && props.composerDraft?.failure ? <p role="alert">{props.composerDraft.failure}</p> : null}
          {!props.focusedReplyComposer && props.deliveryInFlight ? <p role="status">Waiting for the server to confirm your message.</p> : null}
          {!props.focusedReplyComposer && props.deliveryUnknown ? <p role="status">Delivery could not be confirmed. Check the conversation before sending again.</p> : null}
          {!props.focusedReplyComposer && props.composerDraft?.hasConflicts ? <p role="status">Another edit is saved in this conversation.</p> : null}
          {props.focusedReplyComposer ?? <form onSubmit={handleSend} className="os-composer-wrap">
            <div className="relative" ref={composerWrapRef}>
              <ComposerSlashPopup
                open={isSlashOpen}
                query={slashQuery}
                items={filteredSlashItems}
                selectedIndex={slashSelectedIndex}
                onSelectIndex={setSlashSelectedIndex}
                onSelectItem={handleSelectSlashItem}
                recentIds={recentSlashIds}
              />
              {composerMenu?.rewrite?.enabled && (
              <button
                              type="button"

                              data-testid="composer-enhance-button"
                              aria-label="Rewrite prompt with AI"
                              aria-disabled={enhancing || !input?.trim()}
                              className={`btn btn-ghost btn-xs ${
                                enhancing || !input?.trim() ? 'opacity-60 cursor-not-allowed' : ''
                              }`}
                              title={
                                !input?.trim()
                                  ? 'Enter a draft prompt to rewrite with AI'
                                  : 'Rewrite this draft with AI (✨)'
                              }
                              onClick={() => {
                                if (!input?.trim()) {
                                  addToast({
                                    type: 'info',
                                    title: 'Rewrite prompt',
                                    message: 'Enter a draft prompt in the composer to rewrite with AI.',
                                  })
                                  setPlusOpen(false)
                                  return
                                }
                                void handleEnhance()
                              }}
                            >
                              <SparklesIcon className={`h-4 w-4 ${enhancing ? 'animate-pulse' : ''}`} aria-hidden="true" />
                              Rewrite prompt with AI
                            </button>
              )}
              <div className={`os-composer-row ${isApiAgent ? 'os-composer-row--api' : ''}`}>
              <div
                className={`os-composer ${isApiAgent ? 'os-composer--api' : ''} ${
                  replyTarget || pendingAttachments.length > 0 || queued.rows.length > 0
                    ? 'flex-col items-stretch !rounded-2xl !p-2'
                    : ''
                } ${replyTarget ? 'os-composer--reply' : ''} ${
                  queued.rows.length > 0 ? 'os-composer--queued' : ''
                } ${composerDragOver ? 'os-composer--drag-over' : ''}`}
                onDragEnter={handleComposerDragEnter}
                onDragOver={handleComposerDragOver}
                onDragLeave={handleComposerDragLeave}
                onDrop={handleComposerDrop}
              >
                {/* #925: the queued pane mounts INSIDE .os-composer at the very
                    top, extending directly out of the message input box above
                    the reply and attachment preview strips. */}
                <QueuedSendPane
                  key={queueSessionKey}
                  rows={queueRouteReady ? queued.rows : []}
                  maxHeightPx={queuedPaneMaxHeightPx(transcriptHeightPx)}
                  onChangeText={queued.update}
                  onDelete={queued.remove}
                  onRequestSend={onSendQueuedImmediately}
                  waitingLabel={queueWaitingLabel}
                  recipientHolds={recipientHolds}
                  sendingRowId={sendingQueuedRowId}
                  onHoldIdsChange={setQueuedHoldIds}
                />
                {replyTarget && (
                  <div
                    className="flex items-center justify-between gap-2 px-2.5 py-1 text-xs text-base-content/70 border-b border-base-content/10 mb-1 w-full"
                    data-testid="composer-reply-strip"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <Reply className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                      {props.replyThreads?.blocked ? <span role="status">{props.replyThreads.notice}</span> :
                      <span className="truncate" title={replyTarget.text}>
                        {replyTarget.speaker ? (
                          <strong className="font-semibold text-base-content/90 mr-1">
                            {replyTarget.speaker}:
                          </strong>
                        ) : null}
                        <span className="opacity-75">
                          {replyTarget.text.replace(/\s+/g, ' ').slice(0, 100)}
                        </span>
                      </span>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs btn-circle h-5 w-5 min-h-0 text-base-content/60 hover:text-base-content"
                      aria-label="Dismiss reply"
                      data-testid="dismiss-reply-button"
                      onClick={() => setReplyTarget(null)}
                    >
                      ×
                    </button>
                  </div>
                )}
                <ComposerAttachChips
                  attachments={pendingAttachments}
                  onRemove={removeAttachment}
                  onRetry={retryAttachment}
                  missing={props.requiresReattach ? props.clearMissingAttachmentReferences : undefined}
                />
                {voiceNoteOffer ? (
                  <div
                    className="os-voice-note-offer"
                    data-testid="voice-note-offer"
                    role="group"
                    aria-label="Voice note"
                  >
                    {voiceNoteOffer.previewUrl ? (
                      <audio
                        className="os-msg-audio"
                        controls
                        preload="metadata"
                        playsInline
                        src={voiceNoteOffer.previewUrl}
                        data-testid="voice-note-offer-player"
                      />
                    ) : null}
                    <label className="os-voice-note-offer__toggle">
                      <input
                        type="checkbox"
                        data-testid="voice-note-transcribe"
                        checked={Boolean(voiceNoteOffer.transcribe)}
                        onChange={(event) => {
                          if (event.target.checked) chooseVoiceNoteTranscription?.()
                        }}
                      />
                      Transcribe
                    </label>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      data-testid="voice-note-send"
                      onClick={() => sendVoiceNote?.()}
                    >
                      Send voice note
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      data-testid="voice-note-cancel"
                      onClick={() => cancelVoiceNote?.()}
                    >
                      Cancel
                    </button>
                  </div>
                ) : null}
                <div
                  className={`flex items-center gap-1.5 min-h-0 ${isApiAgent ? 'os-composer-input-row--api' : ''} ${replyTarget || pendingAttachments.length > 0 || queued.rows.length > 0 ? 'w-full' : 'flex-1'}`}
                  data-testid="composer-input-row"
                  /* This row is a flex item, and a flex item's `min-width`
                     defaults to `auto` — its content-based minimum. The
                     textarea's intrinsic (`cols`) width is far wider than the
                     composer's content box on a phone, so the row refused to
                     shrink and its children painted past the composer's edge:
                     the mic spilled over the send button, which made a tap
                     aimed at Send land on the mic instead, and at 150% text
                     the mic left the viewport entirely and the document
                     scrolled sideways.

                     `min-width: 0` is the whole fix, and it is declared inline
                     rather than as a utility class for two reasons: nothing can
                     override an inline declaration, and it is the one claim
                     jsdom can verify — jsdom has no layout engine, so the
                     overflow itself is invisible there and only this cause is
                     checkable. The measured geometry lives in
                     `scripts/measure-composer-dead-zone-1946.mjs`.

                     There is deliberately NO `overflow` containment here or on
                     `.os-composer`: the `+` menu and the provider popup both
                     escape the composer upward, and any clip in this ancestry
                     cuts them off — `overflow-x: clip` on `.os-composer`
                     measurably truncated the `+` menu at 150% text and the
                     provider popup on a 320px viewport, which would trade a
                     dead Send for a dead menu. */
                  style={{ minWidth: 0 }}
                >
                  <div className="relative os-composer__plus" ref={plusRef}>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      data-testid="composer-file-input"
                      aria-hidden="true"
                      tabIndex={-1}
                      onChange={(event) => {
                        enqueueComposerFiles(filesFromList(event.target.files))
                        event.target.value = ''
                      }}
                    />
                    <button
                      type="button"
                      className="os-composer__icon"
                      aria-label="Add"
                      aria-disabled={!composerMenu?.addFiles?.enabled}
                      title={composerMenu?.addFiles?.enabled ? 'Add files' : composerMenu?.addFiles?.reason}
                      data-testid="composer-plus-button"
                      onClick={() => {
                        setPlusOpen(false)
                        if (!composerMenu?.addFiles?.enabled) {
                          addToast?.({ type: 'info', title: 'Add files',
                            message: composerMenu?.addFiles?.reason || 'File attachments are unavailable' })
                          return
                        }
                        fileInputRef.current?.click()
                      }}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                    </button>
                    {showLocalMemory ? (
                      <MemoryPickerDialog
                        open={memoryOpen}
                        seatId="api_agent"
                        projectKey={
                          typeof props.localMemoryProject === 'string'
                            ? props.localMemoryProject
                            : ''
                        }
                        credential="session"
                        onClose={() => setMemoryOpen(false)}
                        onInsert={(text) => {
                          const current = typeof input === 'string' ? input.trim() : ''
                          setInput(current ? `${current}\n${text}` : text)
                          setMemoryOpen(false)
                        }}
                      />
                    ) : null}
                  </div>
                  {/* #858/#860/#1069: API seats get the enhanced composer — inline
                      ghost-text autocomplete. (The prompt rewrite action previously
                      embedded inside the input has been moved to the + menu). Other kinds
                      keep the plain textarea (autocomplete is API-model backed; CLI/remote
                      input would need per-provider wiring). */}
                  {/* #1331 + #1400: the input element stays mounted across
                      agent switches — a switch swaps the controlled `value`
                      (the active agent's slot in the localStorage-backed
                      per-agent store, usePerAgentDraft) instead of remounting
                      the element, so focus/IME state and REQ-54's "keeps chat
                      mounted" invariant survive a rail pick, and a draft can
                      never be lost to the async seat hydration that follows
                      one. Every handler is forwarded. */}
                  <div className="os-composer__draft">
                  <PerAgentComposerInput
                    agentId={activeChatAgentId}
                    addressedAgentId={
                      composerTargetAgentId !== undefined
                        ? composerTargetAgentId
                        : (props as any).addressedAgentId !== undefined
                        ? (props as any).addressedAgentId
                        : (props as any).headerFaceAgentId || activeChatAgentId
                    }
                    value={input}
                    onValueChange={setInput}
                    isApiAgent={isApiAgent}
                    ChatMessageInput={ChatMessageInput}
                    composerRef={composerRef}
                    composerPlaceholder={composerPlaceholder}
                    selectedBlueprint={selectedBlueprint}
                    conversationId={conversationId}
                    suppressAutocomplete={props.suppressSuggestionAutocomplete}
                    textareaProps={{
                      disabled: props.composerDraft ? !props.composerDraft.editable : undefined,
                      onChange: handleInputChange,
                      onInput: props.onInput,
                      onKeyDown: handleComposerKeyDown,
                      onKeyUp: props.onKeyUp,
                      onKeyPress: props.onKeyPress,
                      onFocus: props.onFocus,
                      onBlur: props.onBlur,
                      onPaste: handleComposerPaste,
                      // Track IME state FIRST, then forward. The hook's wrapper
                      // only sets a ref (it has no caller to notify), so the
                      // caller's own composition handlers are still chained here
                      // — a caller that supplied them keeps getting them.
                      onCompositionStart: (event: React.CompositionEvent<HTMLTextAreaElement>) => {
                        handleComposerCompositionStart()
                        props.onCompositionStart?.(event)
                      },
                      onCompositionEnd: (event: React.CompositionEvent<HTMLTextAreaElement>) => {
                        handleComposerCompositionEnd()
                        props.onCompositionEnd?.(event)
                      },
                      'aria-label': 'Chat message',
                      'aria-haspopup': 'listbox',
                      'aria-expanded': isSlashOpen,
                      'aria-controls': isSlashOpen ? 'composer-slash-menu' : undefined,
                    }}
                  />
                  </div>
                  {/* No shortcut chip. The ↵-hint badge is retired (the queued
                      pill already carries the enter-interrupt hint) and so is
                      the Esc-to-clear chip: a bare `<kbd>Esc</kbd>` behind a
                      permanent 2.1rem slot spent composer width on every
                      keystroke, revealed only on hover, and read out as stray
                      text by screen readers. The Esc BINDING is untouched and
                      still owns four targets — cancel a voice note, close the
                      `+` menu, dismiss the reply target, clear the draft. */}
                  {isApiAgent ? (
                    <>
                      {pluginsAllowed && <div className="os-composer__plugins" ref={pluginTrigger}>
                        <ComposerPluginsBadge key={activeChatAgentId} localSeat={activeChatAgentId} alwaysShow expanded={Boolean(pluginShortcut)} onToggle={() => {
                          if (pluginShortcut) return closeShortcut()
                          setMemoryModalOpen(false)
                          setMemoryOpen(false)
                          setPlusOpen(false)
                          setCatalogSeat(activeChatAgentId)
                        }} />
                      </div>}
                      {pluginsAllowed && catalogSeat && catalogSeat === activeChatAgentId && createPortal(
                        <Suspense fallback={null}>
                          <PluginCatalog key={catalogSeat} localSeat={catalogSeat} open composerStart onClose={closeShortcut} />
                        </Suspense>, document.body,
                      )}
                      <div className="os-composer__memory">
                        <ComposerMemoryBadge onClick={() => { setCatalogSeat(null); setMemoryOpen(false); setPlusOpen(false); setMemoryModalOpen(true) }} />
                      </div>
                    </>
                  ) : null}
                  <div className="os-composer__routing">
                    {composerShowProvider === false && isApiAgent ? null : renderRoutingPicker()}
                  </div>
                  {isApiAgent && props.backgroundJobProps ? (
                    <div className="os-composer__jobs">
                      <DurableChatJobs {...props.backgroundJobProps} />
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className={`os-composer__icon os-composer__mic ${sttListening || voiceNoteRecording ? 'os-composer__icon--recording' : ''}`}
                    aria-label={
                      voiceNoteRecording
                        ? 'Stop recording'
                        : sttListening
                          ? 'Stop voice input'
                          : 'Voice input'
                    }
                    aria-pressed={Boolean(sttListening || voiceNoteRecording)}
                    data-testid="composer-mic"
                    data-recording={sttListening || voiceNoteRecording ? 'true' : 'false'}
                    data-voice-note={voiceNoteRecording ? 'true' : undefined}
                    data-stt-path={sttPathUsed ?? undefined}
                    title="Hold to record a voice note. Release to choose Send voice note or Transcribe. Click for STT."
                    onClick={handleMic}
                    onPointerDown={handleMicPointerDown}
                    onPointerUp={handleMicPointerUp}
                    onPointerCancel={handleMicPointerCancel}
                    onContextMenu={(event) => event.preventDefault()}
                  >
                    {/* #1148: while listening the mic IS the stop button —
                        same footprint, square stop glyph, recording styling. */}
                    {sttListening || voiceNoteRecording ? (
                      <span className="os-composer__stop-glyph" aria-hidden="true" />
                    ) : (
                      <Mic className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                  {hasSendableDraft && showSend ? (
                    <button
                      type="submit"
                      className="os-composer__send"
                      aria-label="Send"
                      data-testid="composer-send"
                    >
                      <ArrowUp className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
                    </button>
                  ) : sendNowHint && queueRouteReady ? (
                    /* The queued-send drain is FUNCTIONAL, not cosmetic: it fires
                       `onSendNow` for a promoted queued row. Gating it on the
                       tier pref would remove a capability the setting was never
                       about, so it is deliberately outside `showSend`. */
                    <button
                      type="button"
                      className="os-composer__send min-w-[44px] min-h-[44px]"
                      disabled={Boolean(sendingQueuedRowId)}
                      aria-label={sendingQueuedRowId ? queueWaitingLabel : "Send now"}
                      data-testid="composer-send-now"
                      onClick={onSendNow}
                    >
                      <ArrowUp className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
                    </button>
                  ) : showSend ? (
                    <button
                      type="button"
                      className="os-composer__send os-composer__send--idle"
                      aria-label="Send"
                      aria-disabled="true"
                      disabled
                      tabIndex={-1}
                    >
                      <ArrowUp className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
                    </button>
                  ) : null}
                  {sttPathUsed ? (
                    <span className="sr-only" data-testid="stt-path">
                      Voice input used {describeSpeechPath(sttPathUsed, 'stt')}
                    </span>
                  ) : null}
                  {isApiAgent && showContextUsage && (contextUsage || composerMenu?.compact?.enabled) ? (
                    <div className="os-composer__usage" data-testid="context-usage-badge-slot">
                      {contextUsage ? <ContextUsageBadge
                        usage={contextUsage}
                        onOpenDetail={() => setTokenDiagOpen(true)}
                      /> : <button type="button" aria-label="Context window usage"
                        className="badge badge-ghost badge-sm" title="Context snapshot unavailable"
                        onClick={() => setTokenDiagOpen(true)}>Context</button>}
                    </div>
                  ) : null}
                </div>
                </div>{/* /os-composer */}
                {/* #2235: clicking the voice spectrograph opens transcription history */}
                {(sttListening || voiceNoteRecording) ? (
                  <button
                    type="button"
                    className="os-voice-spectrograph btn btn-ghost btn-sm h-9 px-2 gap-1 rounded-full border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 shrink-0 self-center"
                    aria-label="Voice transcription history"
                    data-testid="voice-spectrograph"
                    title="Open voice transcription history"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openVoiceHistory?.()
                    }}
                  >
                    <span className="os-spectrograph-bars flex items-end gap-0.5 h-3.5" aria-hidden="true">
                      <span className="w-0.5 h-2 bg-current rounded-full animate-pulse" />
                      <span className="w-0.5 h-3.5 bg-current rounded-full animate-pulse [animation-delay:150ms]" />
                      <span className="w-0.5 h-2.5 bg-current rounded-full animate-pulse [animation-delay:300ms]" />
                      <span className="w-0.5 h-1.5 bg-current rounded-full animate-pulse [animation-delay:75ms]" />
                    </span>
                    <span className="text-xs font-semibold">History</span>
                  </button>
                ) : null}
                {/* The tier pref hides the AFFORDANCE, never the capability: a
                    form whose only submit control is gone has no named action
                    left in the accessibility tree, which is what a screen-reader
                    user (and anything submitting the form programmatically)
                    has to aim at. So a hidden tier gets a clipped submit —
                    `sr-only`, exactly as the stt-path live region above, so it
                    is announced and activatable but never painted.

                    Painted whenever the tier hides the button, mirroring the
                    visible branch's idle/enabled split rather than mounting on
                    the first keystroke: a control that appears and disappears
                    while somebody types is worse to navigate than one that is
                    always present and reports its own state. `tabIndex={-1}`
                    keeps it out of the tab order, because an invisible focus
                    stop is a trap for a sighted keyboard user, and Enter is
                    already the keyboard send path. Enter still never submits
                    from the `<textarea>` itself, so this adds a second way to
                    send and not a second send. */}
                {!showSend ? (
                  <button
                    type="submit"
                    className="sr-only"
                    aria-label="Send"
                    disabled={!hasSendableDraft}
                    tabIndex={-1}
                    data-testid="composer-send-sr-only"
                  >
                    Send
                  </button>
                ) : null}
              </div>{/* /os-composer-row */}
            </div>
          </form>}
        </div>

      {memoryModalOpen && createPortal(
        <ComposerMemoryModal key={memoryScope}
          onLocal={showLocalMemory ? () => { setMemoryModalOpen(false); setMemoryOpen(true) } : undefined}
          isOpen={memoryModalOpen}
          onClose={() => setMemoryModalOpen(false)}
          onInsertMemory={(text: string) => {
            const current = typeof input === 'string' ? input : ''
            const separator = current.trim() ? '\n' : ''
            if (typeof setInput === 'function') {
              setInput(current + separator + text)
            }
          }}
          agentId={activeChatAgentId}
        />, document.body,
      )}
    </>
  )
}

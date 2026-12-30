/**
 * #856 slice 17 — composer input controls, verbatim from ChatPage.
 *
 * handleMic (the full STT path resolver: system listen vs custom
 * record+transcribe, the voice-bind settings) and handleComposerKeyDown
 * (slash-menu arrow/enter/tab/escape navigation, escape ladder for the
 * plus menu / reply / draft / role tip, enter-to-send, and the
 * enter-on-empty interrupt of a queued send). Composer state stays
 * page-owned. A keydown while an IME composition is open is none of that
 * business, so the handler hands it straight back to the IME.
 *
 * #1322: a long-press on the mic records a voice note. Releasing offers
 * "Send voice note" or a transcription toggle. A click still runs STT and
 * never auto-sends. No realtime voice calls.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import {
  appendTranscript,
  listenSystemStt,
  MICROPHONE_CAPTURE_UNAVAILABLE,
  microphoneCaptureAvailable,
  recordMicrophoneAudio,
  resolveSttPath,
  sttUnavailableMessage,
  transcribeCustomBlob,
  type SpeechPath,
} from '../../lib/speechRuntime'
import { overlayOwnsEscape } from '../../lib/typingFocus'
import { describeSpeechPath } from '../../lib/speechSettings'
import type { SpeechSettings } from '../../lib/api'
import { buildOutboundReplyText } from '../../lib/replyQuote'
import { readyAttachmentIds } from '../../lib/chatAttachments'
import type { PendingAttachment } from '../../lib/chatAttachments'
import { nextDrainableQueuedSend, type QueuedSendRow } from '../../lib/chatQueue'
import {
  applyEmacsAction,
  emacsActionFor,
  useEmacsBindings,
} from '../../lib/emacsBindings'
import { nextSelectableSlashIndex, type SlashItem } from '../../lib/slashMenu'
import { blobToVoiceNoteFile, VOICE_NOTE_FILENAME, VOICE_NOTE_HOLD_MS } from '../../lib/voiceNotes'
import { clearAgentDraft, removeSubmittedDraft } from './usePerAgentDraft'

export interface ComposerReplyTarget {
  key: string
  role: string
  speaker: string
  text: string
}

export interface UseComposerControlsOptions {
  sttListening: boolean
  speechSettings: SpeechSettings
  activeChatAgentId: string
  setInput: (value: string | ((prev: string) => string)) => void
  addToast: (toast: { type: 'info' | 'error' | 'success'; title: string; message: string }) => void
  sttStopRef: { current: (() => void) | null }
  setSttListening: (value: boolean) => void
  setSttPathUsed: (value: SpeechPath | null) => void
  isSlashOpen: boolean
  filteredSlashItems: SlashItem[]
  slashSelectedIndex: number
  setSlashSelectedIndex: (updater: (prev: number) => number) => void
  handleSelectSlashItem: (item: SlashItem) => void
  setSlashDismissed: (value: boolean) => void
  plusOpen: boolean
  setPlusOpen: (value: boolean) => void
  replyTarget: ComposerReplyTarget | null
  setReplyTarget: (value: null) => void
  input: string
  showRoleTip: boolean
  dismissRoleTip: () => void
  pendingAttachments: PendingAttachment[]
  conversationId?: string
  submitComposer?: (text: string) => void
  submitUserText: (text: string) => boolean | void
  queuedRows: QueuedSendRow[]
  queuedHoldIds: string[]
  requestQueuedSend: (id: string) => void
  /** #1322: enqueue a recorded voice-note file as a pending attachment. */
  enqueueComposerFiles?: (files: File[]) => void
}

export interface VoiceNoteOffer {
  previewUrl: string | null
  transcribe: boolean
}

export function useComposerControls(opts: UseComposerControlsOptions) {
  const {
    sttListening,
    speechSettings,
    activeChatAgentId,
    setInput,
    addToast,
    sttStopRef,
    setSttListening,
    setSttPathUsed,
    isSlashOpen,
    filteredSlashItems,
    slashSelectedIndex,
    setSlashSelectedIndex,
    handleSelectSlashItem,
    setSlashDismissed,
    plusOpen,
    setPlusOpen,
    replyTarget,
    setReplyTarget,
    input,
    showRoleTip,
    dismissRoleTip,
    pendingAttachments,
    submitComposer,
    submitUserText,
    queuedRows,
    queuedHoldIds,
    requestQueuedSend,
    enqueueComposerFiles,
    conversationId,
  } = opts

  const [voiceNoteRecording, setVoiceNoteRecording] = useState(false)
  const [voiceNoteOffer, setVoiceNoteOffer] = useState<VoiceNoteOffer | null>(null)
  const holdTimerRef = useRef<number | null>(null)
  const suppressMicClickRef = useRef(false)
  const gestureGenRef = useRef(0)
  const voiceNoteArmingRef = useRef(false)
  const voiceNoteSessionRef = useRef<{ stop: () => Promise<Blob>; abort: () => void } | null>(null)
  const voiceNoteBlobRef = useRef<Blob | null>(null)
  const voiceNotePreviewRef = useRef<string | null>(null)
  // Invalidates an asynchronous transcript when the note is sent, cancelled,
  // replaced or the composer unmounts. Prevents duplicate requests on double tap.
  const voiceNoteTranscriptionEpochRef = useRef(0)
  const voiceNoteTranscribingBlobRef = useRef<Blob | null>(null)
  const sttArmingRef = useRef(false)
  const sttMountedRef = useRef(true)
  // Set by the forwarded `onCompositionStart` and cleared by
  // `onCompositionEnd`. True for the WHOLE composition, so unlike
  // `KeyboardEvent.isComposing` — which describes one keydown — it also covers
  // the keystroke that ends a composition, which older Safari reports with
  // `isComposing === false` because `compositionend` has not run yet.
  const compositionRef = useRef(false)
  const emacsBindingsEnabled = useEmacsBindings()

  const clearHoldTimer = () => {
    if (holdTimerRef.current != null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }

  const releaseVoiceNotePreview = () => {
    const url = voiceNotePreviewRef.current
    voiceNotePreviewRef.current = null
    if (!url) return
    try {
      URL.revokeObjectURL(url)
    } catch {
      /* jsdom / already revoked */
    }
  }

  const clearVoiceNoteOffer = () => {
    voiceNoteTranscriptionEpochRef.current += 1
    voiceNoteTranscribingBlobRef.current = null
    releaseVoiceNotePreview()
    voiceNoteBlobRef.current = null
    setVoiceNoteOffer(null)
  }

  const invalidateVoiceNoteGesture = () => {
    gestureGenRef.current += 1
    clearHoldTimer()
  }

  const openVoiceNoteOffer = (blob: Blob) => {
    if (blob.size <= 0) {
      addToast({
        type: 'info',
        title: 'Voice note',
        message: 'Voice note was empty. Hold the mic to record, or use Voice input for STT.',
      })
      return
    }
    voiceNoteBlobRef.current = blob
    let previewUrl: string | null = null
    try {
      previewUrl = URL.createObjectURL(blob)
    } catch {
      previewUrl = null
    }
    voiceNotePreviewRef.current = previewUrl
    setVoiceNoteOffer({ previewUrl, transcribe: false })
  }

  const handleMicPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    if (
      sttListening ||
      voiceNoteRecording ||
      voiceNoteOffer ||
      voiceNoteSessionRef.current ||
      voiceNoteArmingRef.current
    ) {
      return
    }
    clearHoldTimer()
    const gesture = ++gestureGenRef.current
    try {
      event.currentTarget?.setPointerCapture?.(event.pointerId)
    } catch {
      /* Pointer capture is a best effort so release still lands here. */
    }
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null
      if (gesture !== gestureGenRef.current) return
      suppressMicClickRef.current = true
      voiceNoteArmingRef.current = true
      void (async () => {
        try {
          const session = await recordMicrophoneAudio()
          if (gesture !== gestureGenRef.current) {
            session.abort()
            return
          }
          voiceNoteSessionRef.current = session
          setVoiceNoteRecording(true)
          addToast({
            type: 'info',
            title: 'Voice note',
            message: 'Recording a voice note. Release to choose Send voice note or Transcribe.',
          })
        } catch (err) {
          if (gesture !== gestureGenRef.current) return
          suppressMicClickRef.current = false
          addToast({
            type: 'info',
            title: 'Voice note',
            message: err instanceof Error ? err.message : 'Microphone capture is not available.',
          })
        } finally {
          voiceNoteArmingRef.current = false
        }
      })()
    }, VOICE_NOTE_HOLD_MS)
  }

  const stopVoiceNoteSession = (mode: 'commit' | 'abort') => {
    const session = voiceNoteSessionRef.current
    voiceNoteSessionRef.current = null
    setVoiceNoteRecording(false)
    if (!session) return
    if (mode === 'abort') {
      session.abort()
      return
    }
    void (async () => {
      try {
        const blob = await session.stop()
        openVoiceNoteOffer(blob)
      } catch (err) {
        addToast({
          type: 'info',
          title: 'Voice note',
          message: err instanceof Error ? err.message : 'Voice note recording failed.',
        })
      }
    })()
  }

  const handleMicPointerUp = () => {
    if (voiceNoteSessionRef.current || voiceNoteRecording) {
      clearHoldTimer()
      stopVoiceNoteSession('commit')
      return
    }
    invalidateVoiceNoteGesture()
  }

  const handleMicPointerCancel = () => {
    if (voiceNoteSessionRef.current || voiceNoteRecording) {
      clearHoldTimer()
      stopVoiceNoteSession('abort')
    } else {
      invalidateVoiceNoteGesture()
    }
    // pointercancel does not synthesize a click. The hold already set
    // suppressMicClick, and leaving it set swallows the next tap.
    suppressMicClickRef.current = false
  }

  useEffect(() => {
    sttMountedRef.current = true
    return () => {
      sttMountedRef.current = false
      sttStopRef.current?.()
      sttStopRef.current = null
      gestureGenRef.current += 1
      if (holdTimerRef.current != null) {
        window.clearTimeout(holdTimerRef.current)
        holdTimerRef.current = null
      }
      const session = voiceNoteSessionRef.current
      voiceNoteSessionRef.current = null
      session?.abort()
      voiceNoteTranscriptionEpochRef.current += 1
      voiceNoteTranscribingBlobRef.current = null
      voiceNoteBlobRef.current = null
      releaseVoiceNotePreview()
    }
  }, [])

  const sendVoiceNote = () => {
    const blob = voiceNoteBlobRef.current
    if (!blob) return
    const file = blobToVoiceNoteFile(blob)
    if (!enqueueComposerFiles) {
      addToast({
        type: 'info',
        title: 'Voice note',
        message: 'Could not attach the voice note.',
      })
      return
    }
    enqueueComposerFiles([file])
    clearVoiceNoteOffer()
    addToast({
      type: 'info',
      title: 'Voice note',
      message: 'Voice note attached. Send to place it in the transcript as an audio bubble.',
    })
  }

  const chooseVoiceNoteTranscription = () => {
    const blob = voiceNoteBlobRef.current
    if (!blob) return
    const path = resolveSttPath(speechSettings)
    if (!path) {
      addToast({
        type: 'info',
        title: 'Voice input',
        message: sttUnavailableMessage(speechSettings),
      })
      return
    }
    if (path === 'system') {
      // Web Speech Recognition listens to the microphone; it does not accept
      // a previously recorded Blob. Launching it here used to discard the
      // operator's recording and start an unrelated new live transcription.
      addToast({
        type: 'info',
        title: 'Voice note',
        message: 'System speech recognition cannot transcribe this recording. Use custom STT in Settings, or send the saved voice note.',
      })
      return
    }
    if (voiceNoteTranscribingBlobRef.current === blob) return
    voiceNoteTranscribingBlobRef.current = blob
    const epoch = ++voiceNoteTranscriptionEpochRef.current
    setVoiceNoteOffer((prev) => (prev ? { ...prev, transcribe: true } : prev))
    void (async () => {
      try {
        const spoken = await transcribeCustomBlob(blob, VOICE_NOTE_FILENAME, {
          agentId: activeChatAgentId,
        })
        // A response arriving after cancel/send/unmount belongs to an obsolete
        // voice note, not to the current composer and its draft.
        if (voiceNoteTranscriptionEpochRef.current !== epoch ||
            voiceNoteBlobRef.current !== blob) return
        if (!spoken) {
          // A blank transcript is not proof the recording is disposable.
          // Keep the original audio available for retry or attachment.
          setVoiceNoteOffer((prev) => (prev ? { ...prev, transcribe: false } : prev))
          addToast({
            type: 'info',
            title: 'Voice note',
            message: 'No speech was recognised. Your recording is preserved; retry transcription or send the voice note.',
          })
          return
        }
        clearVoiceNoteOffer()
        setInput((prev) => appendTranscript(prev, spoken))
        setSttPathUsed('custom')
      } catch (err) {
        if (voiceNoteTranscriptionEpochRef.current !== epoch ||
            voiceNoteBlobRef.current !== blob) return
        setVoiceNoteOffer((prev) => (prev ? { ...prev, transcribe: false } : prev))
        addToast({
          type: 'info',
          title: 'Voice input',
          message: err instanceof Error ? err.message : 'Custom STT failed.',
        })
      } finally {
        if (voiceNoteTranscribingBlobRef.current === blob) {
          voiceNoteTranscribingBlobRef.current = null
        }
      }
    })()
  }

  const cancelVoiceNote = () => {
    if (voiceNoteSessionRef.current || voiceNoteRecording) {
      stopVoiceNoteSession('abort')
    }
    clearVoiceNoteOffer()
  }

  const handleMic = () => {
    if (voiceNoteSessionRef.current || voiceNoteRecording) {
      suppressMicClickRef.current = false
      stopVoiceNoteSession('commit')
      return
    }
    if (suppressMicClickRef.current) {
      suppressMicClickRef.current = false
      return
    }
    if (voiceNoteOffer) return
    if (sttArmingRef.current) return
    if (sttListening) {
      sttStopRef.current?.()
      return
    }
    const path = resolveSttPath(speechSettings)
    if (!path) {
      // REQ-112: no getUserMedia (jsdom, and browsers that cannot capture)
      // toasts the capture sentence so the disconnect fixture can keep an
      // unrelated toast. A mic without an STT path (Firefox) keeps the STT
      // message — capture is not what failed.
      addToast({
        type: 'info',
        title: 'Voice input',
        message: microphoneCaptureAvailable()
          ? sttUnavailableMessage(speechSettings)
          : MICROPHONE_CAPTURE_UNAVAILABLE,
      })
      return
    }
    if (path === 'system') {
      try {
        const handle = listenSystemStt({
          onTranscript: (spoken) => {
            setInput((prev) => appendTranscript(prev, spoken))
          },
          onEnd: () => {
            setSttListening(false)
            sttStopRef.current = null
          },
          onError: (message) => {
            addToast({ type: 'info', title: 'Voice input', message })
            setSttListening(false)
            sttStopRef.current = null
          },
        })
        sttStopRef.current = handle.stop
        setSttListening(true)
        setSttPathUsed('system')
        addToast({
          type: 'info',
          title: 'Voice input',
          message: `Using ${describeSpeechPath('system', 'stt')}. Transcript stays in the composer.`,
        })
      } catch (err) {
        addToast({
          type: 'info',
          title: 'Voice input',
          message: err instanceof Error ? err.message : sttUnavailableMessage(speechSettings),
        })
      }
      return
    }
    sttArmingRef.current = true
    void (async () => {
      try {
        const session = await recordMicrophoneAudio()
        if (!sttMountedRef.current) {
          // Component unmounted while getUserMedia was pending — release tracks.
          void Promise.resolve(session.stop()).catch(() => undefined)
          return
        }
        sttStopRef.current = () => {
          void (async () => {
            try {
              const blob = await session.stop()
              const spoken = await transcribeCustomBlob(blob, 'audio.webm', {
                agentId: activeChatAgentId,
              })
              if (spoken && sttMountedRef.current) setInput((prev) => appendTranscript(prev, spoken))
            } catch (err) {
              if (sttMountedRef.current) {
                addToast({
                  type: 'info',
                  title: 'Voice input',
                  message: err instanceof Error ? err.message : 'Custom STT failed.',
                })
              }
            } finally {
              if (sttMountedRef.current) setSttListening(false)
              sttStopRef.current = null
            }
          })()
        }
        setSttListening(true)
        setSttPathUsed('custom')
        addToast({
          type: 'info',
          title: 'Voice input',
          message: `Using ${describeSpeechPath('custom', 'stt')}. Click the mic again to stop.`,
        })
      } catch (err) {
        if (sttMountedRef.current) {
          addToast({
            type: 'info',
            title: 'Voice input',
            message: err instanceof Error ? err.message : sttUnavailableMessage(speechSettings),
          })
          setSttListening(false)
        }
        sttStopRef.current = null
      } finally {
        sttArmingRef.current = false
      }
    })()
  }

  /* IME composition tracking. The dock chains the caller's own composition
     handlers onto these (ref first, then the caller's callback), so both the
     composer's guard and any existing caller keep working. */
  const handleComposerCompositionStart = () => {
    compositionRef.current = true
  }
  const handleComposerCompositionEnd = () => {
    compositionRef.current = false
  }

  /* Is an IME composition in flight as far as this keystroke is concerned?

     Two signals, because neither alone is sufficient:
       - the browser's own answer for THIS keydown —
         `nativeEvent.isComposing`, or the `keyCode: 229` some user agents
         report instead of it (Chrome/Firefox on Windows and Linux IME);
       - `compositionRef`, which `onCompositionStart` sets and
         `onCompositionEnd` clears, so it is true from the first keystroke of
         the composition until the last.

     The gap that makes both necessary: the keystroke that COMMITS a
     composition is itself delivered while the composition is still open — the
     IME turns it into the candidate-window "accept" action and
     `compositionend` fires only afterwards. Older Safari reports that keydown
     with `isComposing === false`, so the flag says "not composing" at the one
     moment composing is most true; the ref, which is still set, catches it.
     The flag is not redundant, because it is also the only signal that can be
     true when the composition events never reached this element at all
     (a native/autofill commit, or a handler wired without the pair). */
  const imeComposing = (event: KeyboardEvent<HTMLTextAreaElement>) =>
    (event.nativeEvent as globalThis.KeyboardEvent).isComposing ||
    event.keyCode === 229 ||
    compositionRef.current

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && (event.defaultPrevented || overlayOwnsEscape())) return
    /* An IME owns the keyboard while a candidate window is open, and the keys
       this handler claims are exactly the ones it claims for its own purposes:
       Enter confirms the candidate and is NOT a send, and Escape belongs to the
       IME's cancel rather than to clearing the draft. Left unguarded, Enter
       submitted the unconfirmed reading — the half-converted romaji sitting in
       the buffer — to the seat and then wiped the draft, so a Japanese,
       Chinese, Korean or Vietnamese operator lost the sentence they were in the
       middle of typing. The same keystroke also drove Enter/Tab in the slash
       menu and the empty-composer turn interrupt.

       So the guard belongs ABOVE all of those branches, not inside the send
       branch, and it is the SAME shape the Emacs branch below already used.
       Nothing outside a composition changes: with no composition in flight
       this reads false and every binding below runs exactly as before. */
    if (imeComposing(event)) return

    /* Optional Emacs line motions, off by default. This branch sits BEFORE the
       Escape branch and before the Enter branch and RETURNS after consuming, so
       an action cannot fall through into send-on-Enter or the queue interrupt.
       Keys the pref does not claim fall through untouched — `emacsActionFor`
       returns null for all of them, and the slash-menu and Escape handling
       below still see them.

       `Alt+W` is claimed here as well, and only while the pref is on. It is the
       substitute for the `Ctrl+W` this cannot ship: with no Electron shell the
       browser owns that chord and closes the tab no matter what the page does,
       so the action moves to the one alt chord nobody claims. The gate is
       `Alt+W` and not "alt" — `Alt+Left`/`Alt+Right` word navigation stays with
       the browser.

       No composition guard is repeated here: `imeComposing` has already
       returned for the whole composition, which is what this branch needed it
       for. A `Ctrl+U` or `Alt+W` mid-composition is refused above, before it
       can reach `applyEmacsAction`.

       `preventDefault()` below is what makes these bindings work *if* the
       browser does not already own the chord. It does not prove that it does
       not: `Ctrl+U` is documented as view-source in Chrome and Firefox and has
       never been checked in a real browser, so its status is unmeasured. See
       ADR-019 — the caveat is in the Settings copy, and no test here claims
       otherwise, because jsdom cannot check it. */
    if (emacsBindingsEnabled) {
      const action = emacsActionFor(event)
      if (action) {
        event.preventDefault()
        const target = event.currentTarget
        // Read the value BEFORE applying: `applyEmacsAction` writes the killed
        // text onto the element, so comparing afterwards would always look
        // equal and the controlled input would never learn about the edit.
        const before = target.value
        const next = applyEmacsAction(target, action)
        // The textarea is a controlled input, so the DOM mutation alone would
        // be reverted on the next render. Push it through React's own change
        // path so state, the DOM and the undo stack agree.
        if (next.value !== before) {
          setInput(next.value)
        } else {
          // Nothing to change — still re-assert the caret, which a re-render
          // triggered by anything else would otherwise reset.
          setInput((prev) => prev)
        }
        return
      }
    }
    if (isSlashOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setSlashSelectedIndex((prev) =>
          nextSelectableSlashIndex(filteredSlashItems, prev, direction),
        )
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        // An old index can point at an unavailable action after the catalog
        // changes. Never hand that entry to the composer action callback.
        const highlighted = filteredSlashItems[slashSelectedIndex]
        const selected = highlighted && !highlighted.unavailableReason
          ? highlighted
          : filteredSlashItems[nextSelectableSlashIndex(filteredSlashItems, -1, 1)]
        if (selected) {
          event.preventDefault()
          handleSelectSlashItem(selected)
          return
        }
        // With no actionable entries, Enter must not submit raw slash text.
        // Tab can still leave the composer normally instead of trapping focus.
        if (event.key === 'Enter') {
          event.preventDefault()
          return
        }
        setSlashDismissed(true)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashDismissed(true)
        return
      }
    }

    if (event.key === 'Escape') {
      if (voiceNoteOffer || voiceNoteRecording) {
        event.preventDefault()
        cancelVoiceNote()
        return
      }
      if (plusOpen) {
        event.preventDefault()
        setPlusOpen(false)
        return
      }
      if (replyTarget) {
        event.preventDefault()
        setReplyTarget(null)
        return
      }
      if (input.length > 0) {
        event.preventDefault()
        if (!submitComposer) clearAgentDraft(activeChatAgentId, conversationId)
        setInput('')
        return
      }
      if (showRoleTip) {
        event.preventDefault()
        dismissRoleTip()
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (input.trim().length > 0 || readyAttachmentIds(pendingAttachments).length > 0) {
        const textToSend = replyTarget
          ? buildOutboundReplyText(replyTarget, input)
          : input
        if (submitComposer) { submitComposer(textToSend); return }
        const submittedText = input
        let accepted = false
        try {
          accepted = submitUserText(textToSend) !== false
        } catch {
          accepted = false
        }
        if (accepted) {
          const removed = removeSubmittedDraft(activeChatAgentId, submittedText, conversationId)
          if (removed) {
            setInput('')
            setReplyTarget(null)
          }
        }
        return
      }
      // The keyboard shortcut prioritizes the same queued row.
      const nextQueued = nextDrainableQueuedSend(queuedRows, queuedHoldIds)
      if (nextQueued) {
        requestQueuedSend(nextQueued.id)
      }
    }
  }

  return {
    handleMic,
    handleComposerKeyDown,
    // Wrappers, not replacements — the caller's handlers still run, in order,
    // after the ref is updated. The ref is what stops the Emacs branch from
    // touching a draft mid-composition.
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
    voiceNoteRecording,
    voiceNoteOffer,
    sendVoiceNote,
    cancelVoiceNote,
    chooseVoiceNoteTranscription,
  }
}

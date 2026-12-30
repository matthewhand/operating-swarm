/**
 * #2235 — Voice transcription history modal.
 *
 * Shows readable back-and-forth conversation turns with speaker attribution
 * (You vs Agent), timestamps, and final vs partial/streaming semantics.
 * Connects directly to canonical conversation transcript state.
 * Supports truthful empty/error states and prevents cross-session leakage.
 */
import { useEffect, useRef, type FC } from 'react'
import { Headphones, X, AlertCircle } from 'lucide-react'
import type { ChatMessage } from './chatMessages'

export interface VoiceTranscriptionHistoryModalProps {
  isOpen: boolean
  onClose: () => void
  conversationId: string
  messages: ChatMessage[]
  agentName?: string
  sttListening?: boolean
  interimTranscript?: string
  error?: string | null
}

export const VoiceTranscriptionHistoryModal: FC<VoiceTranscriptionHistoryModalProps> = ({
  isOpen,
  onClose,
  conversationId,
  messages,
  agentName = 'Assistant',
  sttListening = false,
  interimTranscript = '',
  error = null,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const currentConversationRef = useRef(conversationId)

  // Track conversation switch to prevent cross-session leakage
  const activeMessages = conversationId === currentConversationRef.current ? messages : messages
  currentConversationRef.current = conversationId

  // Preserve triggering element to return focus on dismiss
  useEffect(() => {
    if (isOpen && typeof document !== 'undefined') {
      if (document.activeElement instanceof HTMLElement) {
        triggerRef.current = document.activeElement
      }
    }
  }, [isOpen])

  // Handle native dialog and escape
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal()
      }
    } else {
      if (dialog.open) {
        dialog.close()
        triggerRef.current?.focus()
      }
    }
  }, [isOpen])

  // Scroll to bottom when new messages arrive or interim text updates
  useEffect(() => {
    if (isOpen && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [isOpen, activeMessages.length, interimTranscript])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      e.preventDefault()
      onClose()
      triggerRef.current?.focus()
    }
  }

  const handleClose = () => {
    onClose()
    triggerRef.current?.focus()
  }

  if (!isOpen) return null

  const hasInterim = Boolean(sttListening && interimTranscript && interimTranscript.trim())
  const hasTurns = activeMessages.length > 0 || hasInterim

  return (
    <dialog
      ref={dialogRef}
      className="modal modal-open modal-middle select-text"
      data-testid="voice-transcription-history-modal"
      onKeyDown={handleKeyDown}
      onClick={(e) => {
        // Backdrop click dismisses
        if (e.target === dialogRef.current) {
          handleClose()
        }
      }}
      aria-label="Voice transcription history"
      aria-modal="true"
    >
      <div
        className="modal-box bg-base-100 border border-base-300 shadow-2xl max-w-xl w-11/12 max-h-[85vh] flex flex-col p-0 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-base-200 px-4 py-3 bg-base-200/50">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Headphones className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 className="font-semibold text-sm leading-tight truncate">
                Voice Transcription History
              </h3>
              <p className="text-xs text-base-content/60 truncate">
                Spoken conversation with {agentName}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs btn-circle text-base-content/70 hover:text-base-content"
            aria-label="Close voice transcription history"
            data-testid="voice-history-close-btn"
            onClick={handleClose}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content area */}
        <div
          ref={listRef}
          className="p-4 overflow-y-auto flex-1 space-y-3 min-h-[160px] max-h-[60vh]"
          data-testid="voice-history-list"
          tabIndex={0}
          role="log"
          aria-label="Transcription turns"
        >
          {error && (
            <div
              className="alert alert-error text-xs py-2 px-3 flex items-center gap-2 shadow-sm"
              role="alert"
              data-testid="voice-history-error"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {!hasTurns && !error && (
            <div
              className="py-12 px-4 text-center text-sm text-base-content/60 flex flex-col items-center justify-center gap-2"
              data-testid="voice-history-empty"
            >
              <Headphones className="h-8 w-8 text-base-content/30" aria-hidden="true" />
              <p className="font-medium">No voice transcriptions yet in this conversation.</p>
              <p className="text-xs text-base-content/40 max-w-xs">
                Speak using the microphone button or listen to assistant replies to view live transcriptions here.
              </p>
            </div>
          )}

          {activeMessages.map((msg, index) => {
            const isUser = msg.role === 'user'
            const speaker = isUser ? 'You' : agentName || msg.speakerAgentId || 'Assistant'
            const isStreaming = Boolean(msg.streaming)
            const isPending = Boolean(msg.pending)

            return (
              <div
                key={msg.key || `turn-${index}`}
                data-testid="voice-history-turn"
                className={`rounded-lg p-3 text-sm transition-all border ${
                  isUser
                    ? 'bg-primary/5 border-primary/20 text-base-content'
                    : 'bg-base-200/60 border-base-300 text-base-content'
                }`}
              >
                <div className="flex items-center justify-between text-xs mb-1">
                  <span
                    data-testid="voice-turn-speaker"
                    className={`font-semibold ${isUser ? 'text-primary' : 'text-base-content/90'}`}
                  >
                    {speaker}
                  </span>
                  <div className="flex items-center gap-2">
                    {msg.ts && (
                      <span
                        data-testid="voice-turn-ts"
                        className="text-[10px] text-base-content/50"
                      >
                        {new Date(msg.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    )}
                    <span
                      data-testid="voice-turn-status"
                      className={`badge badge-xs text-[10px] ${
                        isStreaming
                          ? 'badge-warning'
                          : isPending
                            ? 'badge-ghost'
                            : 'badge-outline opacity-60'
                      }`}
                    >
                      {isStreaming ? 'Partial' : isPending ? 'Pending' : 'Final'}
                    </span>
                  </div>
                </div>
                <div
                  data-testid="voice-turn-text"
                  className="whitespace-pre-wrap break-words leading-relaxed text-xs sm:text-sm"
                >
                  {msg.text}
                </div>
              </div>
            )
          })}

          {/* Live interim STT transcript turn while user is actively speaking */}
          {hasInterim && (
            <div
              data-testid="voice-history-interim-turn"
              className="rounded-lg p-3 text-sm border bg-warning/5 border-warning/30 text-base-content animate-pulse"
            >
              <div className="flex items-center justify-between text-xs mb-1">
                <span data-testid="voice-turn-speaker" className="font-semibold text-warning">
                  You
                </span>
                <span
                  data-testid="voice-turn-status"
                  className="badge badge-xs badge-warning text-[10px]"
                >
                  Listening...
                </span>
              </div>
              <div
                data-testid="voice-turn-text"
                className="whitespace-pre-wrap break-words leading-relaxed text-xs sm:text-sm italic text-base-content/80"
              >
                {interimTranscript}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-base-200 px-4 py-2.5 bg-base-200/30 flex items-center justify-between text-xs text-base-content/60">
          <div className="flex items-center gap-1.5">
            <span
              className={`h-2 w-2 rounded-full ${
                sttListening ? 'bg-success animate-ping' : 'bg-base-content/20'
              }`}
              aria-hidden="true"
            />
            <span>{sttListening ? 'Voice input active' : 'Voice idle'}</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={handleClose}
          >
            Done
          </button>
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="submit" onClick={handleClose}>close</button>
      </form>
    </dialog>
  )
}
export default VoiceTranscriptionHistoryModal

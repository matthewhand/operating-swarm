import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import { ALL_MEMBERS_TARGET } from '../lib/teamRosters'
import { Textarea } from './DaisyUI'
import {
  QUEUED_PANE_MAX_HEIGHT_CLASS,
  QUEUED_PANE_MAX_HEIGHT_STYLE,
  type QueuedSendRow,
  queuedPreviewIsTruncated,
  queuedPreviewText,
} from '../lib/chatQueue'

export function QueuedSendPane({
  rows,
  maxHeightPx = 0,
  onChangeText,
  onDelete,
  onHoldIdsChange,
  waitingLabel = "Waiting for turn",
  sendingRowId,
  recipientHolds = [],
  onRequestSend,
}: {
  rows: QueuedSendRow[]
  maxHeightPx?: number
  onChangeText: (id: string, text: string) => void
  onDelete: (id: string) => void
  onHoldIdsChange: (ids: string[]) => void
  waitingLabel?: string
  sendingRowId?: string
  recipientHolds?: readonly string[]
  onRequestSend?: (id: string) => void
}) {
  const paneId = useId()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const restoreEditFocus = useRef<string | null>(null)

  const closeEditor = (id: string) => {
    restoreEditFocus.current = id
    setEditingId(null)
    setDraft('')
  }

  useEffect(() => {
    if (editingId && !rows.some((row) => row.id === editingId)) {
      setEditingId(null)
      setDraft('')
    }
  }, [editingId, rows])

  useLayoutEffect(() => {
    if (editingId) editorRef.current?.focus()
  }, [editingId])

  const holdIds = useMemo(() => {
    if (!editingId) return [] as string[]
    return [editingId]
  }, [editingId])

  useLayoutEffect(() => {
    onHoldIdsChange(holdIds)
    return () => {
      if (holdIds.length) onHoldIdsChange([])
    }
  }, [holdIds, onHoldIdsChange])

  if (rows.length === 0) return null

  const maxHeight = maxHeightPx > 0 ? `${maxHeightPx}px` : QUEUED_PANE_MAX_HEIGHT_STYLE

  const commitEdit = (id: string) => {
    if (!draft.trim()) return
    onChangeText(id, draft)
    closeEditor(id)
  }

  return (
    <section
      className={`os-queued-pane ${QUEUED_PANE_MAX_HEIGHT_CLASS} overflow-y-auto`}
      data-testid="queued-send-pane"
      aria-label="Queued messages"
      style={{ maxHeight }}
    >
      {/* #1093 (6): the Clear-all affordance is gone — individual row close
          buttons cover the same job without reserving a header strip. */}
      <ul className="os-queued-pane__list" role="list">
        {rows.map((row) => {
          const editing = editingId === row.id
          const prioritized = sendingRowId === row.id
          const held = recipientHolds.includes(row.id)
          const recipientId = row.teamTarget || row.remoteModel || held ? `${paneId}-recipient-${row.id}` : undefined
          const preview = queuedPreviewText(row.text)
          const sendLabel = held
            ? row.remoteModel ? 'Check the original session and model' : 'Select the original recipient to send'
            : prioritized ? waitingLabel : 'Send now'
          return (
            <li
              key={row.id}
              className="os-queued-row"
              data-testid="queued-row"
              data-status="queued"
              data-queued-id={row.id}
            >
              <span className="badge badge-ghost badge-sm os-queued-row__badge">
                {row.manualOnly ? 'Retry manually' : 'Queued'}
              </span>
              {(row.teamTarget || row.remoteModel || held) && (
                <span id={recipientId} className="os-queued-row__recipient min-w-0 text-xs [overflow-wrap:anywhere]">
                  {row.teamTarget
                    ? `${held ? 'Held for' : 'To'} ${row.teamTarget === ALL_MEMBERS_TARGET ? 'all members' : row.teamTarget}`
                    : row.remoteModel
                      ? (held ? 'Held · check the session and model. ' : 'Model · ') + (row.remoteModel.id || 'Session default')
                      : 'Held · unknown recipient. Copy into a new message to resend.'}
                </span>
              )}
              {editing ? (
                <div className="os-queued-row__editor">
                  <Textarea
                    ref={editorRef}
                    aria-label="Edit queued message"
                    size="sm"
                    className="w-full min-h-16"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault()
                        event.stopPropagation()
                        closeEditor(row.id)
                      }
                    }}
                  />
                  <div className="os-queued-row__actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => closeEditor(row.id)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      disabled={!draft.trim()}
                      onClick={() => commitEdit(row.id)}
                    >
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className={`os-queued-row__text${
                    queuedPreviewIsTruncated(row.text) ? ' is-truncated' : ''
                  }`}
                  title={row.text}
                  aria-label={'Edit queued message: ' + preview}
                  disabled={editingId !== null}
                  ref={(button) => {
                    if (button && restoreEditFocus.current === row.id) {
                      restoreEditFocus.current = null
                      button.focus()
                    }
                  }}
                  onClick={() => {
                    setEditingId(row.id)
                    setDraft(row.text)
                  }}
                >
                  <span>{preview}</span>
                  <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                </button>
              )}
              {!editing && <div className="os-queued-row__controls">
                {onRequestSend && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs os-queued-row__send"
                    data-testid="queued-row-send"
                    aria-label={(prioritized ? waitingLabel : 'Send now') + ': ' + preview}
                    aria-describedby={recipientId}
                    disabled={held || Boolean(sendingRowId)}
                    title={sendLabel}
                    onClick={() => onRequestSend(row.id)}
                  >
                    {prioritized ? waitingLabel : 'Send Now'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-xs btn-square os-queued-row__remove"
                  aria-label={'Delete queued message: ' + preview}
                  onClick={() => onDelete(row.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

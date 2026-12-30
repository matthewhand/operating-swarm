/**
 * #856 slice D — the composer attachment queue, moved verbatim from
 * ChatPage.tsx: drag/drop/paste/pick → upload pipeline with per-file
 * progress, the 8-slot cap, the add-files capability gate, and the
 * abort/revoke cleanup contract.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DragEvent, ClipboardEvent } from 'react'
import type { DraftFile } from './recoverableDraftStore'
import {
  createPendingAttachment,
  dataTransferHasFiles,
  filesFromList,
  imageFilesFromClipboard,
  readyAttachmentIds,
  revokePreviewUrl,
  uploadChatAttachment,
  type PendingAttachment,
} from '../../lib/chatAttachments'

/** The composer's attachment cap (was inline in ChatPage). */
export const MAX_PENDING_ATTACHMENTS = 8

export interface UseComposerAttachmentsDeps {
  /** composerMenu.addFiles.enabled — capability gate for attaching. */
  addFilesEnabled: boolean
  /** composerMenu.addFiles.reason — why attaching is unavailable. */
  addFilesReason: string
  /** Info toast sink for gated attempts. */
  addToast: (toast: { type: 'info'; title: string; message: string }) => void
  /** Active agent ID to invalidate queue when switching agents (#2315). */
  agentId?: string
  /** Full owner and conversation binding for recoverable drafts. */
  draftScope?: string
  /** Persist references before the current draft acquires new attachment chips or uploads. */
  beforeAddFiles?: (files: DraftFile[]) => Promise<boolean>
}

export function useComposerAttachments(deps: UseComposerAttachmentsDeps) {
  const { addFilesEnabled, addFilesReason, addToast, agentId, draftScope, beforeAddFiles } = deps
  const scope = draftScope ?? agentId
  const [storedAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const activeScope = useRef(scope)
  const pendingAttachments = activeScope.current === scope ? storedAttachments : []
  const [composerDragOver, setComposerDragOver] = useState(false)
  const dragCounterRef = useRef(0)
  const reservations = useRef({ count: 0 })

  const handleComposerDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer?.types)) return
    event.preventDefault()
    dragCounterRef.current += 1
    if (dragCounterRef.current === 1) {
      setComposerDragOver(true)
    }
  }, [])

  const handleComposerDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer?.types)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, [])

  const handleComposerDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!dataTransferHasFiles(event.dataTransfer?.types)) return
    event.preventDefault()
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1)
    if (dragCounterRef.current === 0) {
      setComposerDragOver(false)
    }
  }, [])

  const enqueueComposerFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return
      const batch = reservations.current
      const room = Math.max(0, MAX_PENDING_ATTACHMENTS - pendingAttachments.length - batch.count)
      const selected = files.slice(0, room)
      if (selected.length === 0) return
      const incoming = selected.map(createPendingAttachment)
      const add = () => {
        setPendingAttachments((prev) => [...prev, ...incoming])
        incoming.forEach((item) => {
          void uploadChatAttachment(item.file, item.abortController?.signal)
            .then((record) => {
              setPendingAttachments((prev) =>
                prev.map((row) =>
                  row.localId === item.localId
                    ? { ...row, uploadId: record.id, status: 'ready', error: undefined }
                    : row,
                ),
              )
            })
            .catch((err: unknown) => {
              if (
                (err instanceof DOMException && err.name === 'AbortError') ||
                (err as { name?: string })?.name === 'AbortError'
              ) {
                return
              }
              const message = err instanceof Error ? err.message : 'Upload failed'
              setPendingAttachments((prev) =>
                prev.map((row) =>
                  row.localId === item.localId ? { ...row, status: 'error', error: message } : row,
                ),
              )
            })
        })
      }
      if (!beforeAddFiles) {
        add()
        return
      }
      batch.count += selected.length
      const discard = () => incoming.forEach(item => item.previewUrl && revokePreviewUrl(item.previewUrl))
      void beforeAddFiles(incoming.map(({ localId, file, uploadId }) => ({ localId, file, uploadId }))).then(allowed => {
        if (allowed && reservations.current === batch) {
          add()
        } else {
          discard()
          if (reservations.current === batch) {
            addToast({ type: 'info', title: 'Draft kept', message: 'Wait for draft storage and select the files again.' })
          }
        }
      }).catch(() => {
        discard()
        addToast({ type: 'info', title: 'Draft kept', message: 'Could not save the attachment references.' })
      }).finally(() => { batch.count -= selected.length })
    },
    [pendingAttachments.length, beforeAddFiles, addToast],
  )

  const handleComposerDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!dataTransferHasFiles(event.dataTransfer?.types)) return
      event.preventDefault()
      dragCounterRef.current = 0
      setComposerDragOver(false)
      if (!addFilesEnabled) {
        addToast({
          type: 'info',
          title: 'Add files',
          message: `${addFilesReason}. Switch to an API agent to attach.`,
        })
        return
      }
      const files = filesFromList(event.dataTransfer?.files)
      if (files.length > 0) {
        enqueueComposerFiles(files)
      }
    },
    [addToast, addFilesEnabled, addFilesReason, enqueueComposerFiles],
  )

  const handleComposerPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = imageFilesFromClipboard(event.clipboardData)
      if (files.length === 0) return
      event.preventDefault()
      if (!addFilesEnabled) {
        addToast({
          type: 'info',
          title: 'Add files',
          message: `${addFilesReason}. Switch to an API agent to attach.`,
        })
        return
      }
      enqueueComposerFiles(files)
    },
    [addToast, addFilesEnabled, addFilesReason, enqueueComposerFiles],
  )

  const removeAttachment = useCallback((localId: string) => {
    setPendingAttachments((prev) => {
      const gone = prev.find((row) => row.localId === localId)
      gone?.abortController?.abort()
      if (gone?.previewUrl) {
        revokePreviewUrl(gone.previewUrl)
        gone.previewUrl = null
      }
      return prev.filter((row) => row.localId !== localId)
    })
  }, [])

  const retryAttachment = useCallback((localId: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((row) => row.localId === localId)
      if (!target) return prev

      target.abortController?.abort()
      const newController = typeof AbortController !== 'undefined' ? new AbortController() : undefined

      void uploadChatAttachment(target.file, newController?.signal)
        .then((record) => {
          setPendingAttachments((inner) =>
            inner.map((row) =>
              row.localId === localId
                ? { ...row, uploadId: record.id, status: 'ready', error: undefined }
                : row,
            ),
          )
        })
        .catch((err: unknown) => {
          if (
            (err instanceof DOMException && err.name === 'AbortError') ||
            (err as { name?: string })?.name === 'AbortError'
          ) {
            return
          }
          const message = err instanceof Error ? err.message : 'Upload failed'
          setPendingAttachments((inner) =>
            inner.map((row) =>
              row.localId === localId
                ? { ...row, status: 'error', error: message }
                : row,
            ),
          )
        })

      return prev.map((row) =>
        row.localId === localId
          ? { ...row, status: 'uploading', error: undefined, abortController: newController }
          : row,
      )
    })
  }, [])

  const restoreFiles = useCallback((files: DraftFile[]) => {
    setPendingAttachments(previous => previous.length ? previous : files.map(({ file, localId, uploadId }) => ({
      ...createPendingAttachment(file), localId, uploadId,
      status: uploadId ? 'ready' : 'error',
      ...(uploadId ? {} : { error: 'Upload was interrupted. Retry to attach this file.' }),
    })))
  }, [])

  const clearPendingAttachments = useCallback(() => {
    setPendingAttachments((prev) => {
      prev.forEach((item) => {
        item.abortController?.abort()
        if (item.previewUrl) {
          revokePreviewUrl(item.previewUrl)
          item.previewUrl = null
        }
      })
      return []
    })
  }, [])

  useLayoutEffect(() => {
    if (activeScope.current !== scope) {
      activeScope.current = scope
      reservations.current = { count: 0 }
      clearPendingAttachments()
    }
  }, [scope, clearPendingAttachments])

  const pendingAttachmentsRef = useRef(pendingAttachments)
  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments
  }, [pendingAttachments])

  useEffect(() => {
    return () => {
      reservations.current = { count: 0 }
      pendingAttachmentsRef.current.forEach((item) => {
        item.abortController?.abort()
        if (item.previewUrl) {
          revokePreviewUrl(item.previewUrl)
          item.previewUrl = null
        }
      })
    }
  }, [])

  return {
    pendingAttachments,
    setPendingAttachments,
    restoreFiles,
    composerDragOver,
    readyAttachIds: readyAttachmentIds(pendingAttachments),
    enqueueComposerFiles,
    handleComposerDragEnter,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
    handleComposerPaste,
    removeAttachment,
    retryAttachment,
    clearPendingAttachments,
  }
}

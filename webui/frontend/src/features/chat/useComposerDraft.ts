import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ApiAuthError, AUTH_ERROR_EVENT, fetchAsOwner, readApiJson } from '../../lib/api/client'
import { newReceiptUuid } from '../../lib/nativeSendId'
import { onSpaFrame } from '../../lib/spaSocket'
import { AGENT_DRAFTS_PRINCIPAL_KEY } from './usePerAgentDraft'
import {
  acknowledgeSubmission, draftTransaction, replaceRevision, reserveSubmission,
  type DraftFile, type DraftRevision, type DraftState, type DraftSubmission,
} from './recoverableDraftStore'

const PATH = '/v1/chat/composer-receipts/'
const CHANNEL = 'oswarm-recoverable-drafts'
const OWNER_REJECTED = 'swarm:composer-owner-rejected'

interface Identity {
  owner: string
  principal: string
  socket_seats?: string[]
  socket_attachment_receipts?: boolean
}

interface Lookup extends Identity {
  committed: null | { submission: string; conversation: string; seat: string; message_id?: number; job_id?: string }
}

async function receipt(query = '', owner?: string) {
  const path = PATH + query
  const response = await fetchAsOwner(path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    headers: owner ? { 'X-Chat-Draft-Owner': owner } : undefined,
  })
  if (response.status === 401 || response.status === 403) {
    if (owner) window.dispatchEvent(new Event(OWNER_REJECTED))
    throw new ApiAuthError(response.status, 'The active draft account could not be verified.')
  }
  return readApiJson<Lookup>(path, response)
}

export function useComposerDraftIdentity(principal: string, enabled = true) {
  const [identity, setIdentity] = useState<Identity>()
  const [verifiedPrincipal, setVerifiedPrincipal] = useState(principal)
  const canStoreDrafts = enabled && typeof indexedDB !== 'undefined'
  const [checking, setChecking] = useState(canStoreDrafts)
  const [compatibility, setCompatibility] = useState(!canStoreDrafts)
  useEffect(() => {
    if (!canStoreDrafts) return
    let active = true
    let check = 0
    const refresh = (foreground: boolean) => {
      const serial = ++check
      if (foreground) setChecking(true)
      void receipt().then(value => {
        if (!active || serial !== check) return
        const supported = typeof value?.owner === 'string' && typeof value?.principal === 'string'
        setIdentity(supported ? value : undefined)
        setVerifiedPrincipal(principal)
        setCompatibility(!supported)
      }).catch(cause => {
        if (!active || serial !== check) return
        if (cause?.status === 401 || cause?.status === 403) {
          setIdentity(undefined)
          setCompatibility(false)
        } else if (cause?.status === 404 || cause?.status === 405) {
          setIdentity(undefined)
          setCompatibility(true)
        }
      }).finally(() => {
        if (active && serial === check) setChecking(false)
      })
    }
    const recheck = () => refresh(true)
    const invalidate = () => {
      setIdentity(undefined)
      recheck()
    }
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === AGENT_DRAFTS_PRINCIPAL_KEY) invalidate()
    }
    const authError = (event: Event) => {
      if ((event as CustomEvent<{ status: number }>).detail?.status === 401) invalidate()
    }
    recheck()
    window.addEventListener('focus', recheck)
    window.addEventListener('online', recheck)
    window.addEventListener('storage', storage)
    window.addEventListener(AUTH_ERROR_EVENT, authError)
    window.addEventListener(OWNER_REJECTED, invalidate)
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh(false)
    }, 10000)
    return () => {
      active = false
      window.removeEventListener('focus', recheck)
      window.removeEventListener('online', recheck)
      window.removeEventListener('storage', storage)
      window.removeEventListener(AUTH_ERROR_EVENT, authError)
      window.removeEventListener(OWNER_REJECTED, invalidate)
      window.clearInterval(timer)
    }
  }, [canStoreDrafts, principal])
  const principalChanged = canStoreDrafts && principal !== verifiedPrincipal
  return canStoreDrafts
    ? { identity: principalChanged ? undefined : identity, checking: checking || principalChanged, compatibility }
    : { identity: undefined, checking: false, compatibility: true }
}

type InputUpdate = string | ((previous: string) => string)
type Editor = { scope: string; revision?: DraftRevision; failure?: string }

export function useComposerDraft({
  identity, checking, binding, conversation, seat, legacy, legacyPrincipal, releaseRefusedReply, onConversationCommitted,
}: {
  identity?: Identity
  checking: boolean
  releaseRefusedReply?: boolean
  onConversationCommitted?: (conversationId: string) => void
  binding: string
  conversation: string
  seat: string
  legacy?: string
  legacyPrincipal?: string
}) {
  const scope = identity?.owner && conversation ? JSON.stringify([location.origin, identity.owner, binding]) : ''
  const view = useRef<Editor>({ scope })
  const buffered = useRef(new Map<string, Editor>())
  const provisional = useRef(new Map<string, string>())
  const work = useRef(Promise.resolve())
  const replySubmissions = useRef(new Map<string, { scope: string; conversation: string }>())
  const [editor, render] = useState(view.current)
  const [savedScope, setSavedScope] = useState('')
  const [snapshot, setSnapshot] = useState<{ scope: string; data: DraftState }>()
  const [memory, setMemory] = useState({ binding, text: '' })
  const context = useRef({ scope, checking, identity })
  context.current = { scope, checking, identity }

  const publish = useCallback((next: Editor) => {
    buffered.current.set(next.scope, next)
    if (context.current.scope === next.scope) {
      view.current = next
      render(next)
    }
  }, [])

  useLayoutEffect(() => {
    view.current = buffered.current.get(scope) ?? { scope }
    render(view.current)
  }, [scope])

  useEffect(() => {
    if (!scope || checking || !identity) return
    let active = true
    let checkingReceipts = false
    const apply = (data: DraftState) => {
      if (!active || context.current.scope !== scope) return
      setSnapshot({ scope, data })
      const current = view.current.revision
      if (view.current.failure) return
      if (!current || data.acknowledged?.includes(current.id)) {
        publish({ scope, revision: data.revisions.at(-1) })
      }
    }
    const refresh = async (lookup: boolean) => {
      if (lookup && checkingReceipts) return
      if (lookup) checkingReceipts = true
      try {
        await work.current
        if (!active) return
        let data = await draftTransaction(scope)
        if (!active) return
        if (!data.revisions.length && !data.acknowledged?.length && legacy && legacyPrincipal === identity.principal) {
          const imported = { id: newReceiptUuid(), text: legacy, editedAt: '' }
          const migration = JSON.stringify(['legacy', location.origin, identity.owner, seat, conversation])
          data = await draftTransaction(scope, current => replaceRevision(current, undefined, imported), migration)
        }
        const unscoped = provisional.current.get(binding)
        if (unscoped === memory.text && unscoped && memory.binding === binding) {
          provisional.current.delete(binding)
          const revision = { id: newReceiptUuid(), text: unscoped, editedAt: new Date().toISOString() }
          try {
            data = await draftTransaction(scope, current => replaceRevision(current, undefined, revision))
            if (active && !view.current.revision) publish({ scope, revision })
          } catch {
            provisional.current.set(binding, unscoped)
            throw new Error('Could not save provisional draft')
          }
        }
        apply(data)
        if (!lookup) return
        for (const pending of data.submissions) {
          if (pending.transport === 'unverified') continue
          const submittedSeat = pending.seat ?? seat
          const query = new URLSearchParams({ submission: pending.id, conversation, seat: submittedSeat })
          if (pending.transport === 'job') query.set('transport', 'job')
          try {
            const result = await receipt('?' + query, identity.owner)
            const commit = result.committed
            if (result.owner === identity.owner && commit?.submission === pending.id &&
                commit.conversation === conversation && commit.seat === submittedSeat &&
                (pending.transport === 'job' ? !!commit.job_id : (commit.message_id ?? 0) > 0)) {
              apply(await draftTransaction(scope, current => acknowledgeSubmission(current, pending.id)))
              if (active && context.current.scope === scope) {
                setSavedScope(scope)
                if (submittedSeat === seat) onConversationCommitted?.(conversation)
              }
            }
          } catch { /* keep the pending revision */ }
        }
      } catch {
        if (active) publish({ ...view.current, failure: 'Could not open browser draft storage.' })
      } finally {
        if (lookup) checkingReceipts = false
      }
    }
    void refresh(true)
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(true) }, 2500)
    const frames = onSpaFrame((event, owner) => {
      if (owner === conversation && event.kind === 'remote_history_committed') void refresh(true)
    })
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
    if (channel) channel.onmessage = () => void refresh(false)
    return () => {
      active = false
      window.clearInterval(timer)
      frames.release()
      channel?.close()
    }
  }, [scope, checking, identity, conversation, seat, legacy, legacyPrincipal, publish, binding, memory, onConversationCommitted])

  useEffect(() => {
    if (!releaseRefusedReply) return
    const frames = onSpaFrame((event, owner) => {
      if (event.kind !== 'reply_refused' && event.kind !== 'remote_history_committed') return
      const submitted = replySubmissions.current.get(event.submission)
      if (!submitted || submitted.conversation !== owner) return
      replySubmissions.current.delete(event.submission)
      // A generic history refusal can also mean the submission already committed.
      if (event.kind === 'reply_refused') {
        void draftTransaction(submitted.scope, data => ({
          ...data, submissions: data.submissions.filter(row => row.id !== event.submission || row.transport),
        })).catch(() => { /* keep the pending revision */ })
      }
    })
    return () => frames.release()
  }, [releaseRefusedReply])

  const setText = useCallback((update: InputUpdate, attachmentCount?: number, reply?: DraftRevision['reply'] | null, files?: DraftFile[]) => {
    const { scope: current, checking: waiting } = context.current
    if (!current) {
      setMemory(previous => {
        const text = previous.binding === binding ? previous.text : ''
        const next = typeof update === 'function' ? update(text) : update
        provisional.current.set(binding, next)
        return { binding, text: next }
      })
      return
    }
    const before = view.current
    if (waiting || before.scope !== current) return
    const oldText = before.revision?.text ?? ''
    const text = typeof update === 'function' ? update(oldText) : update
    if (attachmentCount === undefined && reply === undefined && files === undefined && typeof update === 'function' && oldText === text) return
    if (typeof globalThis.crypto?.getRandomValues !== 'function') {
      publish({ scope: current, revision: { id: '', text, editedAt: '' }, failure: 'This browser cannot generate draft IDs.' })
      return
    }
    const revision = {
      id: newReceiptUuid(), text, editedAt: new Date().toISOString(),
      attachmentCount: attachmentCount ?? before.revision?.attachmentCount,
      files: files ?? before.revision?.files,
      reply: reply === undefined ? before.revision?.reply : reply ?? undefined,
    }
    publish({ scope: current, revision })
    work.current = work.current.then(async () => {
      try {
        await draftTransaction(current, data => replaceRevision(data, before.revision?.id, revision))
      } catch {
        const latest = buffered.current.get(current)
        if (latest?.revision?.id === revision.id) publish({ ...latest, failure: 'Local save failed. Your text is still in the composer.' })
      }
    })
  }, [binding, publish])

  async function verifyOwner() {
    if (!scope || !identity || checking) return false
    const verified = await receipt('', identity.owner)
    return verified.owner === identity.owner && context.current.scope === scope && !context.current.checking
  }

  async function stageSuggestion(text: string): Promise<DraftRevision> {
    if (!scope || checking || view.current.failure || context.current.scope !== scope) {
      throw new Error('Wait for draft storage before sending the suggestion.')
    }
    const staging = work.current.then(async () => {
      const before = view.current
      if (context.current.scope !== scope || context.current.checking || before.failure) {
        throw new Error('Wait for draft storage before sending the suggestion.')
      }
      let revision: DraftRevision = { id: newReceiptUuid(), text, editedAt: new Date().toISOString(), suggestion: true }
      let data: DraftState
      try {
        data = await draftTransaction(scope, current => {
          const duplicate = current.revisions.find(copy => copy.suggestion && copy.text === text)
          if (duplicate) {
            revision = duplicate
            return current
          }
          return replaceRevision(current, undefined, revision)
        })
      } catch (cause) {
        if (view.current === before && !before.revision?.text && !before.revision?.attachmentCount) {
          publish({ scope, revision, failure: 'Local save failed. The suggestion is still in the composer.' })
        }
        throw cause
      }
      if (context.current.scope === scope && !context.current.checking) {
        setSnapshot({ scope, data })
        if (view.current === before && !before.revision?.text && !before.revision?.attachmentCount) {
          publish({ scope, revision })
        }
      }
      return revision
    })
    work.current = staging.then(() => {}, () => {})
    return staging
  }

  async function flushForReload(attachments: DraftFile[] = []): Promise<boolean> {
    if (!scope) return false
    // A focus check, receipt, or edit can change the visible revision while the
    // reload button is flushing. Retry the same owner and conversation only.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (context.current.scope !== scope || view.current.failure) return false
      if (!context.current.checking) {
        const pendingWork = work.current
        await pendingWork
        const revision = view.current.revision
        const data = await draftTransaction(scope)
        const stored = data.revisions.find(row => row.id === revision?.id)
        const acknowledged = !!revision && !!data.acknowledged?.includes(revision.id)
        const filesSaved = acknowledged || attachments.every(file => stored?.files?.some(copy =>
          copy.localId === file.localId && copy.file.name === file.file.name && copy.file.size === file.file.size))
        if (filesSaved && work.current === pendingWork && context.current.scope === scope &&
          !context.current.checking && !view.current.failure && view.current.revision === revision &&
          (!revision || stored || acknowledged)) return true
      }
      await new Promise<void>(resolve => window.setTimeout(resolve, 100))
    }
    return false
  }

  async function reserve(body: string, jobSeat?: string, unverified = false, suggestion?: DraftRevision) {
    const before = view.current
    const id = suggestion?.id ?? before.revision?.id
    if (!scope || !identity || !id || before.scope !== scope || before.failure || checking) throw new Error('Draft storage is unavailable.')
    if (!await verifyOwner()) throw new Error('The draft account changed. Reopen this chat before sending.')
    await work.current
    if (context.current.scope !== scope || context.current.checking ||
        (!suggestion && view.current.revision?.id !== id) || view.current.failure) throw new Error('The draft changed. Review it before sending.')
    let fresh = false
    const reservation = newReceiptUuid()
    let submission: DraftSubmission = {
      id: newReceiptUuid(), revision: id, body,
      ...(jobSeat ? { transport: 'job' as const, seat: jobSeat, reservation } : {}),
      ...(unverified ? { transport: 'unverified' as const } : {}),
    }
    const reserved = await draftTransaction(scope, data => {
      if (suggestion && data.submissions.some(row => data.revisions.some(copy =>
        copy.id === row.revision && copy.suggestion && copy.text === suggestion.text))) {
        throw new Error('This suggestion already has a send awaiting confirmation.')
      }
      const pending = data.submissions.find(row => row.revision === id)
      if (jobSeat && pending?.transport === 'job' && pending.seat === jobSeat && pending.body === body) {
        // Only a new explicit Background work click can request a replay.
        submission = { ...pending, reservation }
        return { ...data, submissions: data.submissions.map(row => row.id === pending.id ? submission : row) }
      }
      fresh = true
      return reserveSubmission(data, submission)
    })
    const cancelBeforeDispatch = () => {
      if (!fresh) return Promise.resolve()
      replySubmissions.current.delete(submission.id)
      return cancel(submission.id, submission.reservation)
    }
    if (context.current.scope !== scope || context.current.checking || (!suggestion && view.current.revision?.id !== id)) {
      await cancelBeforeDispatch()
      throw new Error('The draft changed. Review it before sending.')
    }
    setSnapshot({ scope, data: reserved })
    if (releaseRefusedReply && !submission.transport) {
      replySubmissions.current.set(submission.id, { scope, conversation })
    }
    return {
      id: submission.id, owner: identity.owner, cancel: cancelBeforeDispatch,
      committed: async () => {
        await draftTransaction(scope, data => acknowledgeSubmission(data, submission.id))
        if (context.current.scope === scope) {
          setSavedScope(scope)
          if (jobSeat === seat) onConversationCommitted?.(conversation)
        }
      },
    }
  }

  async function cancel(id: string, reservation?: string) {
    const data = await draftTransaction(scope, data => ({
      ...data, submissions: data.submissions.filter(row => row.id !== id || row.reservation !== reservation),
    }))
    if (context.current.scope === scope) setSnapshot({ scope, data })
  }

  const data = snapshot?.scope === scope ? snapshot?.data : undefined
  const active = editor.scope === scope ? editor : undefined
  return {
    text: scope ? (checking ? '' : active?.revision?.text ?? '') : provisional.current.get(binding) ?? '',
    editable: !checking || !scope,
    setText,
    reserve,
    verifyOwner,
    stageSuggestion,
    flushForReload,
    saved: !!scope && savedScope === scope,
    beginSend: () => setSavedScope(''),
    pending: data?.submissions.some(row => row.transport !== 'unverified') ?? false,
    pendingIds: data?.submissions.filter(row => row.transport !== 'unverified').map(row => row.id) ?? [],
    unconfirmed: data?.submissions.some(row => row.transport === 'unverified') ?? false,
    activePending: data?.submissions.some(item => item.revision === active?.revision?.id) ?? false,
    unsent: !!(active?.revision?.text || active?.revision?.attachmentCount) &&
      !data?.submissions.some(item => item.revision === active?.revision?.id),
    attachmentCount: active?.revision?.attachmentCount ?? 0,
    files: active?.revision?.files,
    reply: checking ? undefined : active?.revision?.reply,
    setReply: (reply: DraftRevision['reply'] | null) => setText(previous => previous, undefined, reply),
    setAttachmentFiles: (files: DraftFile[]) => setText(previous => previous, files.length, undefined, files),
    persistNewAttachments: async (incoming: DraftFile[]) => {
      if (!scope) return !checking
      if (checking || view.current.scope !== scope) return false
      const files = [...(view.current.revision?.files ?? []), ...incoming]
      setText(previous => previous, files.length, undefined, files)
      await work.current
      return context.current.scope === scope && !context.current.checking && !view.current.failure
    },
    failure: active?.failure,
    ready: !checking && (!scope || !!data),
    owned: !!scope,
    hasConflicts: !checking && Boolean(data?.revisions.some(row => row.id !== active?.revision?.id && row.text && !data.submissions.some(item => item.revision === row.id))),
  }
}

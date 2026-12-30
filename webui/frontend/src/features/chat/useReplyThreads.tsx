import { useComposerDraft, type useComposerDraftIdentity } from './useComposerDraft'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type FormEvent } from 'react'
import { ArrowLeft, ArrowUp, Reply } from 'lucide-react'
import { ApiError, apiGet } from '../../lib/api/client'
import type { ReplyOrigin, ReplyRequest } from '../../lib/replyLinks'
import type { ChatMessage } from './chatMessages'
import { replyOrigin } from '../../lib/replyLinks'
import { newQueuedSendId } from '../../lib/chatQueue'
import { presentDecisionQuestion } from '../../lib/decisionQuestion'

interface Row {
  id: string
  role: 'user' | 'assistant'
  text: string
  version: string
  parent?: string
  replyable?: boolean
  stale_after_edit?: boolean
}
interface Projection {
  root: string
  messages: Row[]
  quotes: Record<string, string>
  reply_counts?: Record<string, number>
}

type Parent = { origin: ReplyOrigin; text: string }
type Draft = { text: string; revision: number; parent?: Parent; attempt?: string; sentRequest?: ReplyRequest; pending?: boolean; notice?: string }
type Focus = { regenerate?: ReplyOrigin; scope: string; root: string; resolveRoot: boolean; anchor: string; top: number; trigger: HTMLElement | null }
export type FocusedReplySend = (text: string, request: ReplyRequest, submission: string,
  settle: (result: 'committed' | 'refused' | 'unconfirmed') => void, owner?: string, onWire?: () => void) => boolean

const emptyDraft: Draft = { text: '', revision: 0 }
const unavailable = 'The original message is unavailable.'
const regenerateInstruction = 'Answer the revised original message above.'

function readableReplyText(raw: string): string {
  const { text, question } = presentDecisionQuestion(raw)
  return question ? [text, question.ask, question.choices.join(' · ')].filter(Boolean).join('\n\n') : text
}

export function useReplyThreads(opts: {
  agent: string
  conversation: string
  scope: string
  rows: ChatMessage[]
  target: { origin?: ReplyOrigin; text: string } | null
  scroll: RefObject<HTMLElement | null>
  dismiss: () => void
  choose?: (row: Row) => void
  supported?: boolean
  allowInlineQuote?: boolean
  recovery?: ReturnType<typeof useComposerDraftIdentity> & { binding: string }
}) {
  const { agent, conversation, rows, scroll, target } = opts
  const scope = JSON.stringify([agent, conversation, opts.scope])
  const [opened, setOpened] = useState<Focus>()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const attempts = useRef(new Set<string>())
  const knownRoots = useRef(new Set<string>())
  const replyInput = useRef<HTMLTextAreaElement>(null)
  const draftKey = opened?.scope === scope ? JSON.stringify([scope, opened.root]) : ''
  const draft = drafts[draftKey] ?? emptyDraft
  const supported = opts.supported === true
  const allowReply = supported || opts.allowInlineQuote === true
  const active = supported && opened?.scope === scope ? opened : undefined
  const [snapshot, setSnapshot] = useState<{ key: string; data?: Projection; error?: string }>()
  const [counts, setCounts] = useState<{ scope: string; values: Record<string, number> }>()
  const [checking, setChecking] = useState<string>()
  const back = useRef<HTMLButtonElement>(null)
  const threadScroll = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const requested = supported ? (active?.root ?? target?.origin?.id ?? '') : ''
  const resolveRoot = active?.resolveRoot === true
  const hasLinks = rows.some(m => m.role === 'user' && m.replyLink?.parent)
  const hasRoots = opts.supported === true && rows.some(m => m.replyLink && !m.streaming)
  const focusedDraft = useComposerDraft({
    identity: opts.recovery?.identity, checking: opts.recovery?.checking ?? false,
    binding: JSON.stringify([opts.recovery?.binding, active?.root]),
    conversation: active && !active.resolveRoot ? conversation : '', seat: agent,
    releaseRefusedReply: true,
  })
  const watchedParent = draft.parent?.origin.id ?? focusedDraft.reply?.parent
  const watched = rows.filter(row => row.replyLink && (
    row.replyLink.id === requested || row.replyLink.id === watchedParent
  )).map(row => [row.replyLink?.id, row.text])
  const key = JSON.stringify([scope, requested])
  const watchedVersion = JSON.stringify(watched)
  // Refresh on committed messages, without polling during token streaming.
  const tail = rows.filter(m => m.replyLink && !m.streaming).map(m => m.replyLink?.id).join(',')
  useEffect(() => {
    if (opened && !active) setOpened(undefined)
    if (!allowReply && target) opts.dismiss()
  }, [active, opened, allowReply, target, opts.dismiss])
  useEffect(() => {
    if (!supported || !agent || !conversation || (!requested && !hasLinks && !hasRoots)) {
      setSnapshot(undefined)
      setChecking(undefined)
      return
    }
    const query = new URLSearchParams({ conversation_id: conversation, agent_id: agent, message_id: requested })
    let controller: AbortController | undefined
    const refresh = () => {
      controller?.abort()
      if (document.hidden) return
      const current = controller = new AbortController()
      if (requested) setChecking(key)
      void apiGet<Projection>('/chat/replies/?' + query, {
        signal: current.signal, cache: 'no-store', credential: 'session',
      }).then(data => {
        if (current.signal.aborted) return
        if (data.root) knownRoots.current.add(JSON.stringify([scope, data.root]))
        if (resolveRoot && data.root && data.root !== requested &&
            data.messages.some(row => row.id === requested)) {
          const provisional = JSON.stringify([scope, requested])
          const canonical = JSON.stringify([scope, data.root])
          setDrafts(old => {
            const selected = old[provisional]?.parent
            const held = old[canonical] ?? emptyDraft
            if (!selected) return old
            return { ...old, [canonical]: { text: held.text, revision: held.revision + 1, parent: selected } }
          })
          setOpened(focus => focus?.scope === scope && focus.root === requested
            ? { ...focus, root: data.root, resolveRoot: false } : focus)
          return
        }
        if (resolveRoot && data.root === requested) {
          setOpened(focus => focus?.scope === scope && focus.root === requested
            ? { ...focus, resolveRoot: false } : focus)
        }
        setSnapshot({ key, data })
        if (!requested && data.reply_counts) setCounts({ scope, values: data.reply_counts })
      }).catch(error => {
        if (current.signal.aborted) return
        setSnapshot({ key, error: error instanceof ApiError && error.status === 404
          ? unavailable : 'Could not check the original message. Your draft is kept.' })
        if (!requested) setCounts(undefined)
      }).finally(() => {
        if (!current.signal.aborted) setChecking(undefined)
      })
    }
    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller?.abort()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [key, watchedVersion, tail, hasLinks, hasRoots, agent, conversation, requested, scope, resolveRoot, supported])
  const activeAnchor = active?.anchor
  useLayoutEffect(() => {
    const box = threadScroll.current
    if (!activeAnchor || !box) return
    followLatest.current = true
    back.current?.focus({ preventScroll: true })
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (followLatest.current) box.scrollTop = box.scrollHeight
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [activeAnchor])

  const loaded = snapshot?.key === key
  const data = loaded ? snapshot.data : undefined
  const loadError = loaded ? snapshot.error : undefined
  const root = data?.messages.find(m => m.id === data.root)
  const replyErrors = active ? rows.filter(row =>
    row.responseError && row.replyLink?.root === active.root) : []
  const replyErrorCount = replyErrors.length
  useLayoutEffect(() => {
    const box = threadScroll.current
    if (box && followLatest.current) box.scrollTop = box.scrollHeight
  }, [data, activeAnchor, replyErrorCount])
  const restored = focusedDraft.reply ? data?.messages.find(row => row.id === focusedDraft.reply?.parent) : undefined
  const parent = active ? (draft.parent ?? (focusedDraft.reply ? restored && focusedDraft.reply.version === restored.version ? {
    origin: { id: restored.id, original: restored.text },
    text: focusedDraft.reply.selection ?? restored.text,
  } : undefined : undefined)) : target
  const restoredReplyChanged = !!data && !draft.parent && !!focusedDraft.reply &&
    (!restored || restored.replyable === false || restored.version !== focusedDraft.reply.version)
  const source = parent?.origin ? data?.messages.find(m => m.id === parent.origin?.id) : root
  const selection = parent?.origin && parent.text !== parent.origin.original ? parent.text : undefined
  const verified = !restoredReplyChanged && source && source.replyable !== false &&
    (!active || data?.root === active.root) &&
    (!parent?.origin || source.text === parent.origin.original) &&
    (!selection || source.text.includes(selection))
  const targetChanged = restoredReplyChanged || (!!data && !!parent?.origin && !verified)
  const request: ReplyRequest | undefined = verified && source && checking !== key ? {
    conversation, parent: source.id, version: source.version, ...(selection ? { selection } : {}),
  } : undefined

  useEffect(() => {
    if (!draft.parent || !request?.version || !focusedDraft.owned || !focusedDraft.ready) return
    focusedDraft.setReply({ parent: request.parent, version: request.version, selection: request.selection })
    setDrafts(old => ({ ...old, [draftKey]: { ...old[draftKey], parent: undefined } }))
  }, [draftKey, draft.parent, request?.parent, request?.version, request?.selection, focusedDraft.owned, focusedDraft.ready])

  useEffect(() => {
    const origin = active?.regenerate
    if (!active || !origin || checking === key || data?.root !== active.root) return
    if (opts.recovery && (!focusedDraft.ready || !focusedDraft.owned)) return
    const row = data.messages.find(item => item.id === origin.id)
    const protectedDraftExists = focusedDraft.text.trim() || focusedDraft.reply || focusedDraft.activePending
    if (row && row.replyable !== false && row.text === origin.original && row.version) {
      if (opts.recovery && !protectedDraftExists) {
        focusedDraft.setText(regenerateInstruction, undefined, { parent: row.id, version: row.version })
      } else if (!opts.recovery && !draft.text.trim() && !draft.parent && !draft.pending) {
        setDrafts(old => ({ ...old, [draftKey]: { ...draft, revision: draft.revision + 1,
          text: regenerateInstruction, parent: { origin, text: row.text } } }))
      }
    }
    setOpened(focus => focus?.scope === scope && focus.root === active.root
      ? { ...focus, regenerate: undefined } : focus)
  }, [active, checking, data, draft, draftKey, focusedDraft, key, opts.recovery, scope])

  function close() {
    if (!active) return
    opts.dismiss()
    setOpened(undefined)
    requestAnimationFrame(() => {
      const box = scroll.current
      if (!box) return
      const row = box.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(active.anchor)}"]`)
      const triggerLabel = active.trigger?.getAttribute('data-testid') ||
        active.trigger?.getAttribute('data-reply-id')
      const restored = triggerLabel && row
        ? row.querySelector<HTMLElement>(`[data-testid="${CSS.escape(triggerLabel)}"],[data-reply-id="${CSS.escape(triggerLabel)}"]`)
        : null
      const nextFocus = active.trigger?.isConnected ? active.trigger : restored ??
        row?.querySelector<HTMLElement>('button[data-testid="message-reply-action"]') ?? row ?? box
      if (nextFocus.tabIndex < 0) nextFocus.tabIndex = -1
      nextFocus.focus({ preventScroll: true })
      box.scrollTop = active.top
    })
  }

  function selectParent(key: string, next?: Parent) {
    if (opts.recovery && focusedDraft.owned && key === draftKey) {
      const row = next && data?.messages.find(candidate => candidate.id === next.origin.id)
      if (next && (!row || row.text !== next.origin.original)) {
        setDrafts(previous => ({ ...previous, [key]: { ...(previous[key] ?? emptyDraft), parent: next } }))
        return
      }
      focusedDraft.setReply(row && next ? {
        parent: row.id, version: row.version,
        ...(next.text !== row.text ? { selection: next.text } : {}),
      } : null)
      setDrafts(previous => ({ ...previous, [key]: { ...emptyDraft, parent: undefined } }))
      return
    }
    setDrafts(previous => {
      const old = previous[key] ?? emptyDraft
      if (old.parent?.origin.id === next?.origin.id && old.parent?.text === next?.text &&
          old.parent?.origin.original === next?.origin.original) return previous
      return { ...previous, [key]: { text: old.text, revision: old.revision + 1, parent: next } }
    })
  }

  function open(row: ChatMessage, excerpt?: string, regenerate = false) {
    const origin = replyOrigin(row)
    if (!supported || !origin) return false
    const root = row.replyLink?.root ?? origin.id
    const key = JSON.stringify([scope, root])
    if (excerpt !== undefined && !regenerate) selectParent(key, { origin, text: excerpt })
    opts.dismiss()
    if (active?.root !== root) setOpened({
      scope, root, regenerate: regenerate ? origin : undefined, resolveRoot: !row.replyLink?.root && !knownRoots.current.has(key), anchor: row.key, top: scroll.current?.scrollTop ?? 0,
      trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    })
    else if (regenerate) setOpened({ ...active, regenerate: origin })
    return true
  }

  function composer(send: FocusedReplySend, online: boolean, stop?: () => void) {
    if (!active) return null
    const changed = draft.sentRequest && request && (
      draft.sentRequest.version !== request.version || draft.sentRequest.parent !== request.parent ||
      draft.sentRequest.selection !== request.selection
    )
    const protectedMode = !!opts.recovery
    const text = protectedMode ? focusedDraft.text : draft.text
    const pending = protectedMode ? focusedDraft.activePending : draft.pending
    const running = rows.some(row => row.streaming && row.replyLink?.root === active.root)
    const canSend = !!request && !changed && online &&
      !pending && !running && !!text.trim() && (!protectedMode || (focusedDraft.ready && focusedDraft.owned && !focusedDraft.failure))
    const reason = focusedDraft.failure || (protectedMode && pending ? 'Waiting for the saved reply receipt.' : '') ||
      (targetChanged ? 'The original changed. Review the reply target.' : '') ||
      (!request ? (checking === key || !loaded ? 'Checking the original message…' : loadError || unavailable) :
      changed ? 'The original changed. Review it and edit your draft before sending.' :
      !online ? 'Connect to send this reply.' : draft.notice)
    function submit(event: FormEvent) {
      event.preventDefault()
      if (!canSend || !request) return
      followLatest.current = true
      if (protectedMode) {
        void (async () => {
          let attempt
          try {
            attempt = await focusedDraft.reserve(JSON.stringify({ text, request }))
            let onWire = false
            try {
              send(text, request, attempt.id, () => {}, attempt.owner, () => { onWire = true })
            } finally {
              if (!onWire) await attempt.cancel()
            }
          } catch (error) {
            setDrafts(old => ({ ...old, [draftKey]: { ...draft,
              notice: error instanceof Error ? error.message : 'Reply kept. The send could not be confirmed.',
            } }))
          }
        })()
        return
      }
      const submission = draft.attempt ?? newQueuedSendId()
      if (attempts.current.has(submission)) return
      attempts.current.add(submission)
      setDrafts(old => ({
        ...old, [draftKey]: { ...draft, attempt: submission, sentRequest: draft.sentRequest ?? request, pending: true, notice: undefined },
      }))
      const settle: Parameters<FocusedReplySend>[3] = result => {
        if (!attempts.current.delete(submission)) return
        setDrafts(old => {
          const current = old[draftKey]
          if (current?.attempt !== submission || current.revision !== draft.revision) return old
          return { ...old, [draftKey]: result === 'committed'
            ? { text: '', revision: current.revision + 1, parent: current.parent }
            : { ...current, pending: false, notice: result === 'refused'
              ? 'Reply refused. Your draft is still here.' : 'Send unconfirmed. Your draft is still here.' } }
        })
      }
      if (!send(draft.text, draft.sentRequest ?? request, submission, settle)) settle('unconfirmed')
    }
    return (
      <form className="os-composer-wrap min-w-0" aria-label="Focused reply" onSubmit={submit}>
        {(parent || targetChanged) && (
          <div className="flex min-w-0 items-center gap-2 text-xs" data-testid="composer-reply-strip">
            <span className="min-w-0 flex-1 truncate" title={parent?.text}>Replying to · {parent?.text ?? 'Original changed'}</span>
            <button type="button" className="btn btn-ghost btn-sm" aria-label="Dismiss reply"
              onClick={() => selectParent(draftKey)}>×</button>
          </div>
        )}
        {reason && <p className="text-xs" role="status">{reason}</p>}
        {focusedDraft.hasConflicts && <p role="status">Another edit is saved in this reply thread.</p>}
        <div className="os-composer-row">
          <div className="os-composer px-3">
            <textarea aria-label="Thread reply" rows={1} ref={replyInput}
              placeholder="Reply in thread" className="os-composer__input w-full [field-sizing:content]" value={text}
              disabled={(protectedMode && !focusedDraft.ready) || (active.resolveRoot && !loaded)}
              onChange={event => {
                const text = event.target.value
                if (protectedMode) {
                  const reply = request?.version ? { parent: request.parent, version: request.version, selection: request.selection } : undefined
                  if (reply) focusedDraft.setText(text, undefined, reply)
                  else focusedDraft.setText(text)
                  return
                }
                setDrafts(old => ({ ...old, [draftKey]: {
                  text, parent: old[draftKey]?.parent, revision: (old[draftKey]?.revision ?? 0) + 1,
                } }))
              }}
              onKeyDown={event => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  close()
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) submit(event)
              }} />
          </div>
          {running && stop ? (
            <button type="button" className="btn btn-ghost btn-sm shrink-0" onClick={stop}>Stop reply</button>
          ) : (
            <button type="submit" className="os-composer__send"
              aria-label={text === regenerateInstruction ? 'Regenerate reply' : 'Send reply'}
              title={text === regenerateInstruction ? 'Regenerate reply' : 'Send reply'} disabled={!canSend}>
              <ArrowUp size={16} strokeWidth={2.5} aria-hidden />
            </button>
          )}
        </div>
      </form>
    )
  }

  const pane = active ? (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Reply thread"
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) close() }}>
      <header className="shrink-0 border-b border-base-content/5 px-2">
        <button type="button" className="btn btn-ghost btn-sm min-h-11" ref={back} onClick={close}>
          <ArrowLeft size={16} aria-hidden />Back to conversation
        </button>
      </header>
      <div ref={threadScroll} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-3"
        role="log" aria-label="Thread messages" tabIndex={0}
        onScroll={event => {
          const box = event.currentTarget
          followLatest.current = box.scrollHeight - box.clientHeight - box.scrollTop < 40
        }}>
        {!loaded ? <p role="status">Loading thread…</p> : !root ? <p role="status">{loadError || unavailable}</p> :
          <ol className="mx-auto my-2 w-full max-w-[56rem] space-y-2 pb-2">
            {data?.messages.map(row => (
              <li key={row.id} data-reply-message-id={row.id} tabIndex={-1}
                className={'rounded-2xl p-3 ' + (row.id === root.id
                ? 'bg-base-200 border-l-4 border-primary' : 'ms-3 border border-base-300')}>
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-sm">{row.role === 'user' ? 'You' : 'Agent'}
                    {row.id === root.id ? ' · Original message' : ''}</strong>
                  <button type="button" className="btn btn-ghost btn-sm min-h-11"
                    disabled={row.replyable === false} onClick={() => {
                    selectParent(draftKey, { origin: { id: row.id, original: row.text }, text: row.text })
                    opts.choose?.(row)
                    replyInput.current?.focus()
                  }}>
                    <Reply size={15} aria-hidden />Reply
                  </button>
                </div>
                {data.quotes[row.id] && row.parent && (
                  <button type="button" className="mb-1 flex w-full min-w-0 items-center gap-2 text-start text-sm"
                    aria-label={'Go to quoted message · ' + readableReplyText(data.quotes[row.id])}
                    onClick={() => {
                      const parentId = CSS.escape(row.parent ?? '')
                      const quoted = threadScroll.current?.querySelector<HTMLElement>(
                        '[data-reply-message-id="' + parentId + '"]')
                      quoted?.focus({ preventScroll: true })
                      quoted?.scrollIntoView({ block: 'nearest' })
                    }}>
                    <Reply size={15} className="shrink-0" aria-hidden />
                    <span className="truncate">{readableReplyText(data.quotes[row.id])}</span>
                  </button>
                )}
                <p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{row.role === 'assistant' ? readableReplyText(row.text) : row.text}</p>
                {row.stale_after_edit && (
                  <p className="text-xs text-base-content/70">Reply out of date · written before the prompt was edited</p>
                )}
                {replyErrors.filter(error => error.replyLink?.parent === row.id).map(error => (
                  <p key={error.key} className="mt-2 break-words text-sm text-error" role="status">{error.text}</p>
                ))}
              </li>
            ))}
          </ol>}
      </div>
    </section>
  ) : null

  function preview(row: ChatMessage) {
    if (!supported || !replyOrigin(row) || !row.replyLink || row.replyLink.parent) return null
    const id = row.replyLink.id
    const count = counts?.scope === scope ? (counts.values[id] ?? 0)
      : rows.filter(child => child.role === 'user' && child.replyLink?.root === id && !child.pending).length
    return count > 0 ? (
      <button type="button" data-reply-id={id} className="btn btn-ghost btn-sm"
        onClick={() => open(row)}>
        <Reply size={15} aria-hidden />{count} {count === 1 ? 'reply' : 'replies'}
      </button>
    ) : null
  }

  function canRegenerate(row: ChatMessage) {
    return opts.supported === true && row.role === 'user' && row.edited && !!replyOrigin(row)
  }

  return { supported: allowReply, pane, preview, open, composer, canRegenerate,
    regenerate: (row: ChatMessage) => canRegenerate(row) && open(row, row.text, true),
    active: Boolean(active), request, blocked: Boolean(requested && !request),
    notice: loadError || (loaded && checking !== key ? unavailable : 'Checking the original message…') }
}

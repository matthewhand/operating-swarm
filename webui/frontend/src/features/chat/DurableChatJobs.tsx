import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Layers, Clock3, X } from 'lucide-react'
import { Modal } from '../../components/DaisyUI/Modal'
import { useDurableChatJobs, isActiveJob, type ChatJob, type ChatJobInput, type ReserveBackgroundDraft } from './useDurableChatJobs'

interface Props {
  conversationId: string
  enabled: boolean
  provisional?: boolean
  draftOwner?: string
  onConversationCommitted?: (conversationId: string) => void
  signInHref?: string
  reason: string
  draft: string
  blocked: boolean
  prepare: () => ChatJobInput | null
  reserveDraft?: ReserveBackgroundDraft
  onAccepted: (draft: string) => void
  onTerminal: () => void
}

/** What the receipt itself says the run did, in the operator's terms. The seat
 * kind and the side-effect class come from the server, never from a table here:
 * this panel reports what it was told and nothing it inferred. */
function receiptLine(job: ChatJob): string {
  const parts: string[] = job.trigger === 'background_tool_completion'
    ? ['Background tool completion', job.status]
    : [job.status]
  if (job.kind) parts.push(`run as ${job.kind}`)
  const sideEffect = job.detail?.side_effect
  if (sideEffect === 'external') parts.push('may have changed something outside this chat')
  if (sideEffect === 'none') parts.push('no side effect outside this chat')
  return parts.join(' · ')
}

export function DurableChatJobs(props: Props) {
  const { jobs, ready, error, starting, stopping, start, stop, refresh, canCheckStatus } = useDurableChatJobs(
    props.conversationId, props.enabled, props.onTerminal, props.provisional, props.draftOwner,
  )
  const [open, setOpen] = useState(false)
  useEffect(() => { setOpen(false) }, [props.conversationId])
  const currentProps = useRef(props)
  currentProps.current = props
  const run = async () => {
    const submitted = props.draft
    const input = props.prepare()
    if (!input) return
    const accepted = await start(input, props.reserveDraft, () =>
      currentProps.current.conversationId === input.conversation_id &&
      currentProps.current.enabled && !currentProps.current.blocked)
    // The draft is the operator's, and it is only released for the conversation
    // and text that were actually accepted. A draft edited while the receipt was
    // in flight, or a page that moved on, keeps what is in the composer.
    if (accepted && currentProps.current.conversationId === input.conversation_id) {
      currentProps.current.onConversationCommitted?.(input.conversation_id)
      if (currentProps.current.draft === submitted) currentProps.current.onAccepted(submitted)
    }
  }
  const active = jobs.filter(isActiveJob)
  return (
    <>
      <button
        type="button"
        className="os-composer__icon relative"
        aria-label={active.length ? `Background work (${active.length} active)` : 'Background work'}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Background work"
        data-testid="background-work-toggle"
        data-active={active.length > 0 ? 'true' : 'false'}
        onClick={() => setOpen(true)}
      >
        <Layers className="h-4 w-4" aria-hidden="true" />
        {active.length ? (
          <span className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full bg-primary" aria-hidden="true" />
        ) : (
          <Clock3 className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full bg-base-100" aria-hidden="true" />
        )}
      </button>
      {createPortal(
      <Modal isOpen={open} onClose={() => setOpen(false)} title="Background work" size="md" className="text-sm">
      <div className="flex flex-col gap-3" data-testid="durable-chat-jobs">
        <button type="button" className="btn btn-ghost btn-sm btn-square absolute right-3 top-3" aria-label="Close background work" onClick={() => setOpen(false)}>
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
        <p className="text-xs text-base-content/70">Run this draft on the server so it can continue while this page is closed or your browser sleeps. Its answer is saved in this conversation. A server restart can interrupt the run.</p>
        {props.reason ? <p className="text-xs" data-testid="durable-chat-jobs-reason">{props.reason}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-sm btn-outline self-start" disabled={!props.enabled || !ready || props.blocked || !props.draft.trim() || starting || active.length > 0} onClick={() => { void run() }}>
            {starting ? 'Starting…' : 'Run in background'}
          </button>
          {canCheckStatus ? (
            <button type="button" className="btn btn-xs btn-ghost" disabled={!props.enabled} onClick={refresh}>Check status now</button>
          ) : null}
          {props.signInHref ? <a className="btn btn-xs btn-ghost" href={props.signInHref}>Sign in</a> : null}
        </div>
        {error ? <p role="alert">{error}</p> : null}
        <ul className="flex flex-col gap-2" aria-label="Background work">
          {jobs.map((job) => (
            <li key={job.id} className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span role="status">{job.cancel_requested && isActiveJob(job) ? `Stop requested — waiting for the worker (${receiptLine(job)})` : receiptLine(job)}</span>
                {isActiveJob(job) ? <button type="button" className="btn btn-xs btn-outline" disabled={job.cancel_requested || stopping === job.id} onClick={() => { void stop(job) }}>{stopping === job.id ? 'Requesting stop…' : 'Request stop'}</button> : null}
              </div>
              {job.error ? <p className="text-xs">{job.error}</p> : null}
              {job.status === 'interrupted' && (
                <p className="text-xs">
                  {job.cancel_requested ? 'Stop was requested but not confirmed. ' : ''}
                  Check what happened before starting a new run. It could repeat work.
                </p>
              )}
              <details className="min-w-0">
                <summary className="min-h-[44px] cursor-pointer py-3 text-sm">Receipt details</summary>
                <dl className="space-y-1 text-xs [overflow-wrap:anywhere]">
                  {[
                    ['Job ID', job.id], ['Request ID', job.request_id],
                    ['Conversation', job.conversation_id], ['Agent', job.agent_id],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-base-content/70">{label}</dt>
                      <dd className="select-all font-mono">{value}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              {job.output_text ? <details><summary>View result</summary><p className="whitespace-pre-wrap break-words">{job.output_text}</p><p className="text-xs text-base-content/70">This is the background run&rsquo;s own answer, saved into this conversation as well.</p></details> : null}
            </li>
          ))}
        </ul>
      </div>
      </Modal>, document.body)}
    </>
  )
}

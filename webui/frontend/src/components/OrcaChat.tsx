import { newSendId } from '../lib/nativeSendId'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { renderSafeMarkdown } from '../lib/markdown'
import { setupCodeFenceControls } from '../lib/codeFences'
import { operateRemote } from '../lib/api'
import { Button, Textarea } from './DaisyUI'

type Entry = { role: 'user' | 'assistant'; text: string }
  | { role: 'status'; text: string; code: string }
  | { role: 'question' | 'approval'; text: string; pending: boolean | null }
type Props = { remoteId: string; chats: string[] }

/** Reuse chat's sanitized Markdown + code controls, without interpreting
 * Orca prose as Swarm interactive cards or loading unverified native media. */
function NativeText({ text }: { text: string }) {
  const host = useRef<HTMLDivElement>(null)
  const expanded = useRef(new Set<number>())
  const unwrapped = useRef(new Set<number>())
  const html = useMemo(() => {
    const template = document.createElement('template')
    template.innerHTML = renderSafeMarkdown(text, { textOnlyMedia: true })
    // The native read endpoint has no authorized media attachment contract.
    // An inert template prevents automatically fetching remote URLs in prose.
    template.content.querySelectorAll('img,audio').forEach(node => {
      node.replaceWith(document.createTextNode(node.getAttribute('alt') || '[Media omitted]'))
    })
    return template.innerHTML
  }, [text])
  useLayoutEffect(() => {
    if (host.current) setupCodeFenceControls(host.current, expanded.current, undefined, unwrapped.current)
  }, [html])
  return <div ref={host} className="chat-md min-w-0 break-words [&_p]:my-1 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-base-300/40 [&_pre]:p-2 [&_code]:text-sm [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_a]:underline"
    dangerouslySetInnerHTML={{ __html: html }} />
}

function Conversation({ remoteId, chat, draft, setDraft, setLocked }: {
  remoteId: string
  chat: string
  draft: string
  setDraft: (value: string) => void
  setLocked: (value: boolean) => void
}) {
  const [rows, setRows] = useState<Entry[] | null>(null)
  const message = draft
  const [status, setStatus] = useState('')
  const [pending, setPending] = useState(false)
  const [needsReview, setNeedsReview] = useState(false)
  const [nativePromptPending, setNativePromptPending] = useState(false)
  const view = useRef('')
  const busy = useRef(false)
  const attempt = useRef('')

  // Keep the current assignment mounted while a receipt is outstanding.
  useLayoutEffect(() => {
    setLocked(pending || needsReview)
    return () => setLocked(false)
  }, [pending, needsReview, setLocked])

  async function submit(send: boolean) {
    if (busy.current || (send && nativePromptPending)) return
    busy.current = true
    setPending(true)
    setStatus(send ? 'Waiting for Orca…' : 'Reading chat…')
    try {
      if (send && !attempt.current) {
        attempt.current = newSendId()
      }
      const result = await operateRemote(remoteId, {
        op: send ? 'orca-send' : 'orca-open',
        thread_id: chat,
        ...(send ? { prompt: message.trim(), send_id: attempt.current, view: view.current } : {}),
      })
      const data = result.data as { thread_id?: string; entries?: Entry[]; pending?: boolean; native_prompt_pending?: boolean; view?: string; confirmed_send?: string; failed_send?: string } | undefined
      if (!result.ok || result.remote !== remoteId || data?.thread_id !== chat || typeof data.view !== 'string' || !Array.isArray(data.entries)) {
        if (send) setNeedsReview(true)
        setStatus(result.detail || 'Open the chat to verify its history.')
        return
      }
      view.current = data.view
      setNeedsReview(Boolean(data.pending))
      setNativePromptPending(Boolean(data.native_prompt_pending) || data.entries.some(row => (row.role === 'question' || row.role === 'approval') && row.pending !== false))
      setRows(data.entries)
      setStatus(result.detail)
      const receiptMatches = Boolean(
        !data.pending && attempt.current && (data.confirmed_send === attempt.current || data.failed_send === attempt.current),
      )
      if (receiptMatches) {
        setDraft('')
        attempt.current = ''
      } else if (send) {
        setNeedsReview(true)
        setStatus(result.detail || 'No matching send receipt. The draft is still in the composer.')
      }
    } catch {
      if (send) setNeedsReview(true)
      setStatus('Connection interrupted. Reopen the chat to check the last message.')
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={pending} onClick={() => void submit(false)}>Open Orca chat</Button>
        <p role="status" className="min-w-0 flex-1 break-words text-sm">{status}</p>
      </div>
      {rows && (
        <>
          <p className="text-sm">Orca manages this model and does not report its name.</p>
          {rows.length ? (
            <ol aria-label="Orca messages" className="max-h-[22dvh] space-y-2 overflow-auto">
              {rows.map((row, index) => row.role === 'status' ? (
                <li key={index} className="whitespace-pre-wrap break-words text-center text-sm text-base-content/70">
                  <span role="status">{row.text}</span>
                </li>
              ) : row.role === 'question' || row.role === 'approval' ? (
                <li key={index} className="min-w-0 break-words text-center text-sm text-base-content/70">
                  <span role="status">{row.pending === true ? 'Waiting for an answer in Orca' : row.pending === false ? 'Native Orca prompt resolved' : 'Native Orca prompt state unavailable'}</span>
                  <NativeText text={row.text} />
                </li>
              ) : (
                <li key={index} className="min-w-0 break-words">
                  <strong>{row.role === 'user' ? 'You' : 'Orca'}</strong>
                  <NativeText text={row.text} />
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-base-content/70">No messages in this Orca chat yet.</p>}
          <Textarea rows={2} className="min-h-12 h-14" label="Message to Orca" value={message} disabled={pending || needsReview || nativePromptPending} maxLength={8000}
            onChange={event => { attempt.current = ''; setDraft(event.target.value) }} />
          <Button type="button" variant="primary" disabled={pending || needsReview || nativePromptPending || !message.trim()} onClick={() => void submit(true)}>
            Send to Orca
          </Button>
        </>
      )}
    </div>
  )
}

export default function OrcaChat({ remoteId, chats }: Props) {
  const [selected, setSelected] = useState('')
  const [locked, setLocked] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const chat = chats.includes(selected) ? selected : ''
  const key = JSON.stringify([remoteId, chat])
  const setDraft = (value: string) => setDrafts(prev => ({ ...prev, [key]: value }))
  return (
    <div className="space-y-2">
      <label className="block text-sm">
        Assigned Orca chat
        <select className="select mt-1 w-full" value={chat} disabled={locked} onChange={e => setSelected(e.target.value)}>
          <option value="">Choose a chat</option>
          {chats.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      {chat && <Conversation key={key} remoteId={remoteId} chat={chat}
        draft={drafts[key] ?? ''} setDraft={setDraft} setLocked={setLocked} />}
    </div>
  )
}

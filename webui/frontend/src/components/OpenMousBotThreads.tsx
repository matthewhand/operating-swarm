import BotModelPicker from './BotModelPicker'
import { newSendId } from '../lib/nativeSendId'
import { useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { operateRemote, type RemoteOperateResult } from '../lib/api'
import { Button, Select, Textarea } from './DaisyUI'

type ThreadOp = 'open-thread' | 'activate-thread' | 'send-thread'
type Thread = { id: string; title: string }
type Message = { id: string; role: string; text: string }

function object(data: unknown): Record<string, unknown> {
  return typeof data === 'object' && data !== null ? data as Record<string, unknown> : {}
}

function threadsFrom(data: unknown): Thread[] {
  const { threads } = object(data)
  if (!Array.isArray(threads)) return []
  return threads.flatMap((row: unknown) => {
    const { id, title } = object(row)
    return typeof id === 'string' && typeof title === 'string' ? [{ id, title }] : []
  })
}

function messagesFrom(data: unknown): Message[] {
  const { messages } = object(data)
  if (!Array.isArray(messages)) return []
  return messages.flatMap((row: unknown) => {
    const { id, role, text } = object(row)
    return typeof id === 'string' && typeof role === 'string' && typeof text === 'string'
      ? [{ id, role, text }]
      : []
  })
}

export default function OpenMousBotThreads({ remoteId, botId, onLockChange }: {
  remoteId: string; botId: string; onLockChange?: (locked: boolean) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [threadId, setThreadId] = useState('')
  const [activated, setActivated] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const prompt = Object.hasOwn(drafts, threadId) ? drafts[threadId] : ''
  const setPrompt = (value: string) => setDrafts(prev => ({ ...prev, [threadId]: value }))
  const [notice, setNotice] = useState('')
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [attempt, setAttempt] = useState<{ threadId: string; prompt: string; id: string; accepted?: string; turn?: string } | null>(null)
  const [threadBusy, setBusy] = useState(false)
  const [applying, setApplying] = useState(false)
  const busy = threadBusy || applying
  const locked = busy || attempt !== null
  // Losing ownership invalidates the previous read. Only a successful reopen
  // can unlock activation for an unknown send, never for an accepted one.
  const canReactivate = attempt?.threadId === threadId && !attempt.accepted && !activated && messages !== null
  useLayoutEffect(() => {
    onLockChange?.(locked)
    return () => onLockChange?.(false)
  }, [locked, onLockChange])
  const running = useRef(false)
  const catalog = useQuery({
    queryKey: ['openmousbot-threads', remoteId, botId],
    queryFn: async () => {
      const result = await operateRemote(remoteId, { op: 'list-threads', target: botId })
      if (!result.ok || result.remote !== remoteId || object(result.data).bot_id !== botId) {
        throw new Error(result.detail || 'Could not load threads.')
      }
      return result
    },
    enabled: expanded,
    retry: false,
  })

  async function run(op: ThreadOp) {
    if (running.current || applying || !threadId || (attempt && attempt.threadId !== threadId)) return
    if (op === 'send-thread' && attempt?.accepted) return
    running.current = true
    setBusy(true)
    setNotice('')
    if (attempt && !activated && op === 'open-thread') setMessages(null)
    try {
      const options = { op, target: botId, thread_id: threadId }
      let result: RemoteOperateResult
      // The attempt for this call. React state still holds the previous
      // attempt until the next render, so a receipt has to be compared with
      // the object this send just created.
      let outbound = attempt
      if (op === 'send-thread') {
        outbound = attempt ?? { threadId, prompt: prompt.trim(), id: newSendId() }
        setAttempt(outbound)
        result = await operateRemote(remoteId, { ...options, prompt: outbound.prompt, send_id: outbound.id })
      } else {
        result = await operateRemote(remoteId,
          op === 'open-thread' && outbound ? { ...options, send_id: outbound.id } : options,
        )
      }
      const data = object(result.data)
      if (result.remote !== remoteId || data.bot_id !== botId || data.thread_id !== threadId) {
        setNotice('The response did not match the selection. Open the thread to check it.')
        return
      }
      setNotice(result.detail)
      if (!result.ok) {
        const invalidThread = result.gap === 'omb_thread_conflict' || result.gap === 'omb_thread_not_owned'
        if (op === 'activate-thread' || invalidThread) setActivated('')
        if (invalidThread) setMessages(null)
        if (op === 'send-thread') {
          if (invalidThread) {
            // A refused retry cannot resolve an earlier lost response.
            if (!attempt) setAttempt(null)
          } else if (result.gap === 'omb_thread_reply_pending' && typeof data.user_message_id === 'string') {
            const accepted = data.user_message_id
            const turn = typeof data.turn_id === 'string' ? data.turn_id : undefined
            setAttempt(previous => previous ? { ...previous, accepted, turn } : null)
          }
        }
        return
      }
      if (op === 'activate-thread' && data.active_thread_id === threadId) {
        setActivated(threadId)
      } else if (op === 'open-thread') {
        const rows = messagesFrom(result.data)
        setMessages(rows)
        if (attempt && !attempt.accepted && !activated && typeof data.user_message_id !== 'string') {
          setNotice('No matching receipt. Activate this thread to retry the same send.')
        }
        if (attempt && typeof data.user_message_id === 'string' &&
          (!attempt.accepted || attempt.accepted === data.user_message_id)) {
          if (data.confirmed_send_id === attempt.id && (!attempt.turn || data.turn_id === attempt.turn) &&
            rows.some(row =>
            row.role !== 'user' && row.id === data.message_id)) {
            setAttempt(null)
            setPrompt('')
          } else {
            setAttempt({ ...attempt, accepted: data.user_message_id })
            setNotice('Accepted. Open this thread again to check for the reply.')
          }
        }
      } else if (op === 'send-thread' && typeof data.text === 'string') {
        setNotice(data.text)
        const confirmed = typeof data.confirmed_send_id === 'string' && outbound
          && data.confirmed_send_id === outbound.id
        if (confirmed) {
          setAttempt(null)
          setPrompt('')
        } else if (outbound) {
          setNotice(data.text || 'No matching send receipt. The draft is still in the composer.')
        }
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Thread action failed.')
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)} className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium">Native threads</summary>
      <BotModelPicker key={JSON.stringify([remoteId, botId])} remoteId={remoteId} botId={botId}
        onApplying={setApplying} disabled={threadBusy || attempt !== null} />
      {catalog.isLoading ? <p role="status">Loading threads…</p> : null}
      {catalog.isError ? <p role="alert">{catalog.error.message}</p> : null}
      {catalog.data ? (
        <div className="space-y-2">
          <Select
            label="Native thread"
            value={threadId}
            disabled={busy || attempt !== null}
            onChange={(event) => {
              setActivated('')
              setThreadId(event.target.value)
              setMessages(null)
              setNotice('')
            }}
          >
            <option value="">Select a thread</option>
            {threadsFrom(catalog.data.data).map((thread) => (
              <option key={thread.id} value={thread.id}>{thread.title}</option>
            ))}
          </Select>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={!threadId || busy} onClick={() => void run('open-thread')}>
              Open thread
            </Button>
            <Button type="button" size="sm" disabled={!threadId || busy || (attempt !== null && !canReactivate)} onClick={() => void run('activate-thread')}>
              Activate thread
            </Button>
          </div>
          {messages !== null ? (
            <div aria-label="Native thread messages" className="max-h-64 space-y-2 overflow-y-auto break-words">
              {messages.length === 0 ? <p>This thread has no text messages.</p> : (
                <ul className="space-y-2">
                  {messages.map((message) => (
                    <li key={message.id}><b>{message.role === 'user' ? 'You' : 'Bot'}</b> {message.text}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
          {threadId && threadId === activated ? (
            <div className="space-y-2">
              <Textarea
                label="Message to native thread"
                value={prompt}
                disabled={busy || attempt !== null}
                onChange={(event) => setPrompt(event.target.value)}
                rows={3}
              />
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy || Boolean(attempt?.accepted) || (!attempt && !prompt.trim())}
                onClick={() => void run('send-thread')}
              >
                {attempt?.accepted ? 'Waiting for reply' : attempt ? 'Retry same send' : 'Send to thread'}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {notice ? <p role="status" className="break-words text-sm">{notice}</p> : null}
    </details>
  )
}

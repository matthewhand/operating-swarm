import { useEffect, useRef, useState } from 'react'
import {
  CHAT_WIDTH_CHANGED_EVENT, DEFAULT_CHAT_WIDTH, loadChatWidth,
  MIN_CHAT_WIDTH_PERCENT, MAX_CHAT_WIDTH_PERCENT, type ChatWidthPrefs,
} from '../../../lib/chatWidth'
import { saveChatWidthPrefs } from '../../../lib/userPrefs'

export function ChatWidthControl() {
  const [prefs, setPrefs] = useState(loadChatWidth)
  const [numberDraft, setNumberDraft] = useState(() => String(prefs.percent))
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const mounted = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    mounted.current = true
    const sync = () => {
      const next = loadChatWidth()
      setPrefs(next)
      setNumberDraft(String(next.percent))
    }
    window.addEventListener(CHAT_WIDTH_CHANGED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      mounted.current = false
      window.removeEventListener(CHAT_WIDTH_CHANGED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const choose = (next: ChatWidthPrefs) => {
    const current = ++generation.current
    setStatus('saving')
    void saveChatWidthPrefs(next).then(result => {
      if (mounted.current && current === generation.current) setStatus(result ? 'saved' : 'error')
    })
  }
  const commitNumber = () => {
    const value = numberDraft.trim() === '' ? prefs.percent : Number(numberDraft)
    choose({ ...prefs, percent: Number.isFinite(value) ? value : prefs.percent })
  }

  return (
    <section aria-labelledby="os-chat-width-heading" className="space-y-3">
      <h5 id="os-chat-width-heading" className="text-base font-semibold border-b border-base-200 pb-1">
        Conversation width
      </h5>
      <label className="label cursor-pointer justify-between gap-4">
        <span className="label-text font-medium">Remove reading-width cap</span>
        <input type="checkbox" className="toggle" checked={prefs.uncapped}
          onChange={event => choose({ ...prefs, uncapped: event.target.checked })} />
      </label>
      <p className="text-xs text-base-content/70">
        Keep a comfortable reading column, or let messages and the composer expand beyond it.
      </p>
      <div className="flex items-center gap-3">
        <label htmlFor="os-chat-width-range" className="text-sm font-medium shrink-0">Chat pane width</label>
        <output htmlFor="os-chat-width-range" className="text-sm tabular-nums">{prefs.percent}%</output>
      </div>
      <div className="flex items-center gap-3">
        <input id="os-chat-width-range" type="range" className="range range-sm flex-1 min-w-0"
          min={MIN_CHAT_WIDTH_PERCENT} max={MAX_CHAT_WIDTH_PERCENT} step="1" value={prefs.percent}
          onChange={event => choose({ ...prefs, percent: Number(event.target.value) })} />
        <input type="number" aria-label="Chat pane width percentage"
          className="input input-bordered input-sm w-20" min={MIN_CHAT_WIDTH_PERCENT} max={MAX_CHAT_WIDTH_PERCENT}
          step="1" value={numberDraft} onChange={event => setNumberDraft(event.target.value)}
          onBlur={commitNumber} onKeyDown={event => {
            if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() }
          }} />
      </div>
      <p className="text-xs text-base-content/70">
        Percentage of the space beside the agent list. Narrow panes stay readable.
        Remove the cap and choose 100% to use all available space.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-sm btn-outline" onClick={() => choose({ ...DEFAULT_CHAT_WIDTH })}>
          Reset chat width
        </button>
        <span role="status" aria-live="polite" className="text-xs text-base-content/70">
          {status === 'saving' ? 'Saving…' : status === 'saved' ? 'Saved' : status === 'error'
            ? 'Applied here; could not save to the server.' : ''}
        </span>
        {status === 'error' && <button type="button" className="btn btn-sm btn-ghost" onClick={() => choose(prefs)}>Retry save</button>}
      </div>
    </section>
  )
}

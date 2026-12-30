import { useState, type FormEvent } from 'react'
import { Plus, RotateCcw, X } from 'lucide-react'
import {
  useUserReactionEmojis,
} from '../../../lib/userReactionEmojis'

const SUGGESTED_EMOJIS = ['👍', '👎', '❤️', '😂', '🎉', '🔥', '🚀', '👀', '✅', '👏'] as const

export function ChatReactionEmojisControl() {
  const { emojis, addEmoji, removeEmoji, resetDefaults } =
    useUserReactionEmojis()
  const [inputVal, setInputVal] = useState('')

  const handleAdd = (e?: FormEvent) => {
    if (e) e.preventDefault()
    const trimmed = inputVal.trim()
    if (!trimmed) return
    addEmoji(trimmed)
    setInputVal('')
  }

  return (
    <section
      aria-labelledby="os-aesthetics-reactions-heading"
      className="space-y-4"
      data-testid="chat-reaction-emojis-control"
    >
      <div className="flex items-center justify-between border-b border-base-200 pb-1">
        <h5
          id="os-aesthetics-reactions-heading"
          className="text-base font-semibold"
        >
          Chat reaction emojis
        </h5>
        <button
          type="button"
          onClick={resetDefaults}
          className="btn btn-ghost btn-xs gap-1 text-base-content/70 hover:text-base-content"
          data-testid="restore-default-reactions-btn"
          title="Restore default 👍 and 👎 reactions"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Restore defaults</span>
        </button>
      </div>

      <p className="text-xs text-base-content/60">
        Customise emojis available on assistant message reaction controls in chat.
        An empty list falls back to the default 👍 and 👎 pair.
      </p>

      {/* Current allow-list chips */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-base-content/80">Active emojis</div>
        {emojis.length === 0 ? (
          <div
            className="rounded-box border border-dashed border-base-300 p-3 text-xs text-base-content/60"
            data-testid="empty-reactions-hint"
          >
            Allow-list is currently empty. Chat falls back to default 👍 and 👎.
          </div>
        ) : (
          <div
            className="flex flex-wrap items-center gap-1.5"
            data-testid="reaction-emojis-list"
          >
            {emojis.map((emoji) => (
              <span
                key={emoji}
                className="badge badge-lg gap-1.5 py-3 px-2.5 font-medium border border-base-300 bg-base-100 text-base-content select-none"
                data-testid={`reaction-emoji-badge-${emoji}`}
              >
                <span className="text-sm">{emoji}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs btn-circle h-4 w-4 min-h-0 p-0 text-base-content/50 hover:text-error"
                  onClick={() => removeEmoji(emoji)}
                  aria-label={`Remove ${emoji}`}
                  data-testid={`remove-reaction-emoji-${emoji}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Add new emoji input */}
      <form onSubmit={handleAdd} className="flex items-center gap-2 max-w-xs">
        <input
          type="text"
          className="input input-bordered input-sm w-full font-mono text-sm"
          placeholder="Paste or type emoji..."
          value={inputVal}
          onChange={(e) => setInputVal(e.target.value)}
          aria-label="Add reaction emoji"
          data-testid="add-reaction-emoji-input"
        />
        <button
          type="submit"
          className="btn btn-primary btn-sm gap-1"
          disabled={!inputVal.trim()}
          data-testid="add-reaction-emoji-btn"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add</span>
        </button>
      </form>

      {/* Quick-add suggestions */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-base-content/60">Quick add</div>
        <div className="flex flex-wrap items-center gap-1">
          {SUGGESTED_EMOJIS.map((emoji) => {
            const alreadyAdded = emojis.includes(emoji)
            return (
              <button
                key={emoji}
                type="button"
                className={`btn btn-xs ${
                  alreadyAdded
                    ? 'btn-disabled opacity-40'
                    : 'btn-outline border-base-300 hover:bg-base-200'
                }`}
                disabled={alreadyAdded}
                onClick={() => addEmoji(emoji)}
                title={alreadyAdded ? `${emoji} already added` : `Add ${emoji}`}
                data-testid={`quick-add-${emoji}`}
              >
                <span className="text-xs leading-none">{emoji}</span>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}

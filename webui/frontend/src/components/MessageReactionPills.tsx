import type { MessageReaction } from '../lib/messageReactions'

/**
 * Aggregated emoji pills under a chat bubble (#1411 / #1241).
 *
 * Reactions are agent-to-operator only, so these pills are a record and not a
 * control: nothing here is focusable and nothing here clicks. A reaction the
 * operator could add before the write path was removed still renders, and
 * keeps its own brighter paint, because it is part of the transcript record.
 *
 * The row is visible at rest rather than revealed on hover. It used to hide
 * until `group-hover` so the palette would not clutter a bubble you were only
 * reading; with no click target left there is no hover affordance to reveal
 * and no `group-focus-within` to fall back on, so a hover-gated row would be
 * permanently invisible on desktop.
 */
export default function MessageReactionPills({
  reactions,
  alwaysVisible = false,
}: {
  reactions: MessageReaction[]
  /** Reaction-only turns: the pill is the reply, so it stays at full size. */
  alwaysVisible?: boolean
}) {
  if (!reactions.length) return null
  return (
    <div
      data-testid="message-reactions-row"
      data-always-visible={alwaysVisible ? 'true' : undefined}
      className={
        alwaysVisible
          ? 'os-message-reactions os-message-reactions--turn flex flex-wrap items-center gap-1 opacity-100 pointer-events-auto'
          : 'os-message-reactions flex flex-wrap items-center gap-1 mt-1 opacity-100 pointer-events-auto md:pointer-events-none'
      }
      role="group"
      aria-label="Message reactions"
    >
      {reactions.map((row) => (
        <span
          key={row.emoji}
          data-testid={`reaction-${row.emoji}`}
          data-user-reacted={row.userReacted ? 'true' : undefined}
          className={`os-reaction-pill badge badge-sm select-none gap-1 py-2 px-2 text-xs transition-opacity motion-reduce:transition-none ${
            alwaysVisible || row.userReacted
              ? 'badge-primary opacity-100'
              : 'badge-ghost border-base-300 opacity-45'
          }`}
          role="img"
          aria-label={`Reaction ${row.emoji} count ${row.count}`}
        >
          <span>{row.emoji}</span>
          {row.count > 1 && <span className="text-[10px] font-semibold">{row.count}</span>}
        </span>
      ))}
    </div>
  )
}



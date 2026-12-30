/**
 * #1927 — reactions are agent-to-operator only.
 *
 * The operator had two write surfaces: the `React` palette in the message
 * action row, and the pill row itself, where a click toggled the operator's own
 * reaction. Both are gone. What has to hold:
 *
 * - **Absence, not disabled.** `MessageRowActions` takes no write callback at
 *   all. The `Has<Props, 'x'> = false` lines below are the type-level half of
 *   that: re-adding a prop fails `npm run type-check` even if nothing renders
 *   it.
 * - **No focusable ghost.** A removed control that leaves a focus stop behind
 *   traps a keyboard user on a record they cannot act on, so the pill row is
 *   asserted to contain no button and no `tabindex`.
 * - **History still renders.** A reaction the operator could add before this
 *   change is still a pill, still bright, still announced.
 * - **Visible at rest.** The row used to hide until `group-hover`, because it
 *   held a palette you reached for. With nothing to reach for, and no
 *   `group-focus-within` left to catch keyboard focus, a hover-gated row would
 *   be invisible on desktop forever.
 */
import { describe, expect, it } from 'vitest'
import type { ComponentProps } from 'react'
import { render, screen, within } from '@testing-library/react'
import { ToastProvider } from '../DaisyUI'
import MessageReactionPills from '../MessageReactionPills'
import MessageRowActions from '../MessageRowActions'
import { AgentMessageBubble } from '../AgentChat/AgentMessageBubble'
import { THEME_REACTION_EMOJIS } from '../../lib/bubbleThemes/reactions'
import type { ChatMessage } from '../../types/agent'

/** `true` when `K` is a key of `T`. Used to pin a prop's absence at compile time. */
type Has<T, K extends string> = K extends keyof T ? true : false

type RowProps = ComponentProps<typeof MessageRowActions>
type PillsProps = ComponentProps<typeof MessageReactionPills>
type BubbleProps = ComponentProps<typeof AgentMessageBubble>

const STORED: ChatMessage = {
  key: 'stored-1',
  role: 'assistant',
  text: 'shipped',
  timestamp: new Date(0),
  reactions: [
    { emoji: '👍', count: 3, userReacted: true },
    { emoji: '🎉', count: 1, userReacted: false },
  ],
}

describe('#1927 the operator has no way to react', () => {
  it('mounts no palette on the action row, in any theme', () => {
    // Each `Has<Props, 'x'> = false` below is a compile error if its prop comes
    // back, even if a future component quietly ignores it. That is the
    // "absence over disabled" guarantee enforced by `tsc --noEmit` rather than
    // by a render assertion.
    const noRowWrite: Has<RowProps, 'onAddReaction'> = false
    const noRowPalette: Has<RowProps, 'reactionEmojis'> = false
    const noRowOpen: Has<RowProps, 'reactionPickerOpen'> = false
    expect([noRowWrite, noRowPalette, noRowOpen]).toEqual([false, false, false])

    render(
      <ToastProvider>
        <MessageRowActions text="ship it" />
      </ToastProvider>,
    )
    const row = screen.getByTestId('os-message-row-actions')
    expect(within(row).queryByTestId('message-add-reaction')).not.toBeInTheDocument()
    expect(within(row).queryByTestId('message-reaction-picker')).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: /react/i })).not.toBeInTheDocument()
    // The theme palettes the operator used to pick from are still the agent's
    // allowed set; they are simply not offered to a human anywhere.
    expect(THEME_REACTION_EMOJIS.irc).toContain('👀')
  })

  it('ignores a stale write callback instead of honouring it', () => {
    const noPillsToggle: Has<PillsProps, 'onToggle'> = false
    const noBubbleWrite: Has<BubbleProps, 'onAddReaction'> = false
    expect([noPillsToggle, noBubbleWrite]).toEqual([false, false])

    const StaleRow = MessageRowActions as unknown as (props: Record<string, unknown>) => JSX.Element
    render(
      <ToastProvider>
        <StaleRow
          text="ship it"
          onAddReaction={() => {}}
          reactionEmojis={THEME_REACTION_EMOJIS.speech}
          reactionPickerOpen
        />
      </ToastProvider>,
    )
    expect(screen.queryByTestId('message-add-reaction')).not.toBeInTheDocument()
    expect(screen.queryByTestId('message-reaction-picker')).not.toBeInTheDocument()
  })

  it('leaves no focusable ghost where the pill row used to be', () => {
    render(<MessageReactionPills reactions={STORED.reactions ?? []} />)
    const row = screen.getByTestId('message-reactions-row')
    expect(row.querySelectorAll('button')).toHaveLength(0)
    expect(row.querySelectorAll('[tabindex]')).toHaveLength(0)
    expect(row.querySelectorAll('a')).toHaveLength(0)
  })

  it('offers no way to react from the agent bubble either', () => {
    const StaleBubble = AgentMessageBubble as unknown as (props: Record<string, unknown>) => JSX.Element
    render(
      <ToastProvider>
        <StaleBubble message={STORED} onAddReaction={() => {}} />
      </ToastProvider>,
    )
    expect(screen.queryByRole('button', { name: 'Add reaction' })).not.toBeInTheDocument()
    const row = screen.getByTestId('message-reactions-row')
    expect(row.querySelectorAll('button')).toHaveLength(0)
  })
})

describe('#1927 what the operator still gets', () => {
  it('renders a stored operator reaction, with an accessible name and its own paint', () => {
    render(<MessageReactionPills reactions={STORED.reactions ?? []} />)
    const mine = screen.getByTestId('reaction-👍')
    expect(mine).toHaveTextContent('👍3')
    expect(mine).toHaveAttribute('data-user-reacted', 'true')
    expect(mine).toHaveAttribute('aria-label', 'Reaction 👍 count 3')
    expect(screen.getByRole('img', { name: 'Reaction 👍 count 3' })).toBe(mine)
  })

  it('keeps the agent acknowledgement visible at rest', () => {
    render(<MessageReactionPills reactions={[{ emoji: '👀', count: 1, agentReacted: true }]} />)
    const row = screen.getByTestId('message-reactions-row')
    expect(row.className).not.toContain('md:opacity-0')
    expect(screen.getByTestId('reaction-👀')).toHaveTextContent('👀')
  })

  it('respects prefers-reduced-motion on the pill and paints from theme tokens', () => {
    render(<MessageReactionPills reactions={[{ emoji: '👀', count: 1 }]} />)
    const pill = screen.getByTestId('reaction-👀')
    expect(pill.className).toContain('motion-reduce:transition-none')
    // The colour comes from `.os-reaction-pill` in index.css, which reads
    // var(--os-reaction-*). No literal colour may be inlined on the pill.
    expect(pill.className).toContain('os-reaction-pill')
    expect(pill.className).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(pill.className).not.toContain('cursor-pointer')
  })

  it('still shows a stored operator reaction in the agent bubble', () => {
    render(
      <ToastProvider>
        <AgentMessageBubble message={STORED} />
      </ToastProvider>,
    )
    const mine = screen.getByTestId('reaction-👍')
    expect(mine).toHaveTextContent('👍3')
    expect(mine).toHaveAttribute('data-user-reacted', 'true')
    expect(screen.getByTestId('message-reactions-row').className).not.toContain('md:opacity-0')
  })
})

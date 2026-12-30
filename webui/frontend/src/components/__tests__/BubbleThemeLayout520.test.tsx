import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { ChatMessageBubble } from '../ChatMessageBubble'
import { ToastProvider } from '../DaisyUI'
import { getBubbleTheme, BUBBLE_THEMES, type BubbleTheme } from '../../lib/bubbleTheme'

const AVATAR = <span data-testid="avatar-child" />

function renderBubble(theme: BubbleTheme, avatar?: React.ReactNode) {
  return render(
    <ToastProvider>
      <ChatMessageBubble
        theme={theme}
        role="assistant"
        agentName="Agy"
        text="hello"
        ts="2026-09-19T00:00:00Z"
        streaming={false}
        editing={false}
        onCancelEdit={() => {}}
        onSaveEdit={() => {}}
        avatar={avatar}
      />
    </ToastProvider>,
  )
}

function cssText(): string {
  return fs.readFileSync(path.resolve(__dirname, '../../index.css'), 'utf-8')
}

describe('#520 theme contract: showAvatar', () => {
  it('simple opts out; every other theme keeps the beside-bubble avatar', () => {
    for (const id of BUBBLE_THEMES) {
      expect(getBubbleTheme(id).showAvatar, `theme ${id}`).toBe(id !== 'simple')
    }
  })

  it('describe() publishes showAvatar for every theme', () => {
    for (const id of BUBBLE_THEMES) {
      expect(getBubbleTheme(id).describe().showAvatar).toBe(getBubbleTheme(id).showAvatar)
    }
  })
})

describe('#520.1 speech — avatar anchors to the bubble', () => {
  it('renders the avatar with the bottom-anchor attribute', () => {
    renderBubble('speech', AVATAR)
    const avatar = screen.getByTestId('chat-avatar')
    expect(avatar).toHaveAttribute('data-avatar-anchor', 'bottom')
  })

  it('CSS pins the bottom alignment for the speech theme only', () => {
    const css = cssText()
    expect(css).toMatch(
      /\[data-bubble-theme="speech"\] \.chat-start:has\(\.chat-image\) \.chat-image\s*\{[\s\S]*align-self:\s*flex-end/,
    )
  })
})

describe('#520.2 simple — no avatar, no speaker label', () => {
  it('does not render the beside-bubble avatar even when one is offered', () => {
    renderBubble('simple', AVATAR)
    expect(screen.queryByTestId('chat-avatar')).not.toBeInTheDocument()
    // the avatar child is simply not mounted
    expect(screen.queryByTestId('avatar-child')).not.toBeInTheDocument()
  })

  it('keeps the inline placement declared and drops the speaker prefix in CSS', () => {
    // The premise this replaces asserted a clock on every simple message, which
    // is exactly what the operator asked to stop: simple exists to be the
    // minimal theme. What is left of the #753 contract is the placement, which
    // is still declared and still what the stylesheet honours — there is just
    // nothing placed in it. The CSS half is unchanged and is the reason the
    // speaker prefix stays gone.
    renderBubble('simple')
    expect(screen.queryByTestId('bubble-time')).toBeNull()
    expect(screen.queryByTestId('bubble-time-slot')).toBeNull()
    const css = cssText()
    expect(css).toMatch(
      /\[data-bubble-theme="simple"\] \.chat\[data-speaker\]::before\s*\{[\s\S]*content:\s*none/,
    )
    expect(css).toMatch(
      /\[data-bubble-theme="simple"\] \.os-bubble-meta::before\s*\{[\s\S]*content:\s*none/,
    )
  })
})

describe('#753 regression — simple user row hugs the right edge', () => {
  // CSS grid layout is not computable in jsdom, so we pin the DOM hooks the
  // stylesheet keys off (`chat-end` + role/timestamp attributes) together with
  // the explicit grid-column contract that keeps the inline clock from
  // shoving the user bubble off the right edge.
  it('user rows carry the end-role + placement hooks the CSS aligns on', () => {
    // CSS grid layout is not computable in jsdom, so we pin the DOM hooks the
    // stylesheet keys off (`chat-end` + role/timestamp attributes) together with
    // the explicit grid-column contract that keeps the inline clock from
    // shoving the user bubble off the right edge. Simple renders no clock, so
    // the clock cell is absent — what the grid contract still has to survive on
    // is the `chat-end` + `inline` pairing the columns are declared against.
    render(
      <ToastProvider>
        <ChatMessageBubble
          theme="simple"
          role="user"
          agentName="You"
          text="hello"
          ts="2026-09-19T00:00:00Z"
          streaming={false}
          editing={false}
          onCancelEdit={() => {}}
          onSaveEdit={() => {}}
        />
      </ToastProvider>,
    )
    const row = screen.getByLabelText('You message')
    expect(row).toHaveClass('chat-end')
    expect(row).toHaveAttribute('data-message-role', 'user')
    expect(row).toHaveAttribute('data-timestamp-placement', 'inline')
    expect(screen.queryByTestId('bubble-time-slot')).toBeNull()
  })

  it('CSS pins the simple clock to column 1 and the user bubble to column 2', () => {
    const css = cssText()
    expect(css).toMatch(
      /\[data-bubble-theme="simple"\] \.chat-end\s*\{[\s\S]*?grid-template-columns:\s*auto 1fr/,
    )
    expect(css).toMatch(
      /\[data-bubble-theme="simple"\] \.chat-end \.os-bubble-time-inline\s*\{[\s\S]*?grid-column-start:\s*1/,
    )
    expect(css).toMatch(
      /\[data-bubble-theme="simple"\] \.chat-end \.chat-bubble\s*\{[\s\S]*?grid-column-start:\s*2[\s\S]*?justify-self:\s*end/,
    )
  })
})

describe('#520.3 irc — full agent name, legible floor', () => {
  it('#675: gutter is a fixed resizable width, body-copy size kept', () => {
    const css = cssText()
    const block = css.match(
      /\[data-bubble-theme="irc"\] \.chat\[data-speaker\]::before\s*\{[\s\S]*?\n\}/,
    )
    expect(block).toBeTruthy()
    const rule = block![0]
    // #675 superseded the flex/min/max ch sizing: the width is the persisted,
    // divider-dragged --irc-gutter-px so all bodies align on one vertical edge.
    expect(rule).toContain('flex: 0 0 var(--irc-gutter-px)')
    expect(rule).toContain('width: var(--irc-gutter-px)')
    expect(rule).toContain('font-size: 0.8125rem')
  })
})

describe('#520.4 retired — feed theme removed by #808', () => {
  it('no feed theme rules remain in the stylesheet', () => {
    expect(cssText()).not.toMatch(/\[data-bubble-theme="feed"\]/)
  })
})

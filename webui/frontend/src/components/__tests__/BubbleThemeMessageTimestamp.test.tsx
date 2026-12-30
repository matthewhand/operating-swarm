/**
 * The per-message clock belongs to the IRC theme, and the theme says so.
 *
 * Why this file exists
 * --------------------
 * The operator reported the time appearing on EVERY message under the simple
 * theme, which defeats the reason simple exists. The obvious fix — `if (theme
 * === 'irc')` at the call site — is the one that rots: the next theme added
 * inherits a clock, or loses one, depending on which way the condition was
 * written, and nothing fails either way. So the decision is a property of the
 * theme declaration (`showTimestamp`, beside `showAvatar` and
 * `timestampPlacement`) and these tests assert the property three ways:
 *
 *   1. as a DECLARATION, over every registered theme, so adding a theme without
 *      deciding puts this file red rather than silently growing a clock;
 *   2. as RENDERED structure, per theme, because a declaration nothing consults
 *      is a declaration that does not render;
 *   3. as the DEFAULT on the base class, because the default is what the next
 *      theme gets — and `false` is the answer that cannot surprise anyone.
 *
 * What is deliberately NOT asserted here: the wall-clock text. `formatBubbleTime`
 * has its own tests, and pinning a formatted time here would only re-assert the
 * locale-dependent half.
 *
 * The third theme's name matters for reading the operator's report, so it is
 * pinned here too: the id is `speech`, the label the operator sees is `Speech`,
 * and nothing in the picker is called "chat". `BUBBLE_THEME_LABELS` is what both
 * surfaces render — the Settings select and the rail submenu — so this is the
 * name on screen, not a name in a module.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ChatMessageBubble } from '../ChatMessageBubble'
import {
  BUBBLE_THEME_LABELS,
  BUBBLE_THEMES,
  BubbleThemeBase,
  getBubbleTheme,
  type BubbleTheme,
} from '../../lib/bubbleTheme'

/** Themes that opt into a per-message clock. The base default stays off. */
const TIMESTAMPED: BubbleTheme[] = ['irc', 'trajectory']
/** A known instant: the case a theme without a clock must still stay silent for. */
const KNOWN_TS = '2026-09-19T00:00:00Z'

function renderRow(theme: BubbleTheme, ts?: string) {
  return render(
    <ChatMessageBubble
      theme={theme}
      role="assistant"
      agentName="Agy"
      text="hello"
      ts={ts}
      streaming={false}
      editing={false}
      onCancelEdit={() => {}}
      onSaveEdit={() => {}}
    />,
  )
}

describe('a per-message timestamp is a property of the theme', () => {
  it('is declared exactly by the themes that opt into a clock', () => {
    for (const id of BUBBLE_THEMES) {
      expect(getBubbleTheme(id).showTimestamp, `theme ${id}`).toBe(
        TIMESTAMPED.includes(id),
      )
    }
  })

  it('defaults to off on the base class, so an undeclared theme renders no clock', () => {
    // Not a registry assertion: this is the value the NEXT theme inherits if it
    // never mentions timestamps at all, which is the case that produced the
    // report. `false` is the default that cannot surprise a reader.
    class Undeclared extends BubbleThemeBase {
      readonly id = 'speech' as const
      readonly label = 'Undeclared'
    }
    expect(new Undeclared().showTimestamp).toBe(false)
  })

  it('is published by describe(), so the contract and the DOM cannot disagree', () => {
    for (const id of BUBBLE_THEMES) {
      expect(getBubbleTheme(id).describe().showTimestamp).toBe(
        getBubbleTheme(id).showTimestamp,
      )
    }
  })
})

describe('only a theme that declares a clock prints the time', () => {
  it('renders a clock for every theme that declares one', () => {
    for (const id of TIMESTAMPED) {
      const { unmount } = renderRow(id, KNOWN_TS)
      const row = screen.getByLabelText('Agy message')
      // The element, and the machine-readable instant it carries — the row's
      // own `data-ts` is the other half and is asserted below.
      const time = row.querySelector('time')
      expect(time, `theme ${id} declares a timestamp but rendered no <time>`).not.toBeNull()
      expect(time?.getAttribute('datetime')).toBe(KNOWN_TS)
      expect(time?.textContent?.length ?? 0).toBeGreaterThan(0)
      // It sits in the inline slot, which is the placement IRC declares.
      expect(row.querySelector('[data-testid="bubble-time-slot"]')).toHaveClass(
        'os-bubble-time-inline',
      )
      unmount()
    }
  })

  it('renders no time element at all under every other theme, on every role', () => {
    // Every role, because a status or user row is the one place a timestamp
    // could sneak back in through a different branch of the row.
    for (const id of BUBBLE_THEMES.filter((theme) => !TIMESTAMPED.includes(theme))) {
      for (const role of ['user', 'assistant', 'status'] as const) {
        const { unmount } = render(
          <ChatMessageBubble
            theme={id}
            role={role}
            agentName={role === 'user' ? 'You' : 'Agy'}
            text="hello"
            ts={KNOWN_TS}
            streaming={false}
            editing={false}
            onCancelEdit={() => {}}
            onSaveEdit={() => {}}
          />,
        )
        const speaker = role === 'user' ? 'You message' : 'Agy message'
        const row = screen.getByLabelText(speaker)
        expect(row.querySelectorAll('time'), `${id}/${role} rendered a clock`).toHaveLength(0)
        expect(
          screen.queryByTestId('bubble-time'),
          `${id}/${role} rendered a bubble-time`,
        ).toBeNull()
        // The row still knows WHEN it happened. Suppressing the printed clock is
        // not suppressing the instant: it stays on the row for anything that
        // reads it, including the reply quote and the context menus.
        expect(row).toHaveAttribute('data-ts', KNOWN_TS)
        unmount()
      }
    }
  })

  it('renders no clock for a minimal theme even when the time is known', () => {
    // The two failure modes differ. A theme with an unknown `ts` renders no
    // clock in every theme, so "no clock without a timestamp" proves nothing;
    // the case that produced the report is a KNOWN timestamp on a minimal theme.
    const known = renderRow('simple', KNOWN_TS)
    expect(known.container.querySelectorAll('time')).toHaveLength(0)
    expect(screen.queryByTestId('bubble-time')).toBeNull()
    known.unmount()
  })

  it('keeps an honest --:-- cell when the instant is unknown', () => {
    // A theme that prints a clock does not drop its cell when a row has no
    // `ts` — a fresh WS row or a restored CLI transcript would open a gap —
    // so its placeholder survives the change.
    for (const id of TIMESTAMPED) {
      const view = renderRow(id, undefined)
      expect(screen.getByTestId('bubble-time').textContent, id).toBe('--:--')
      view.unmount()
    }
  })
})

describe('the themes the operator chooses between are named on screen', () => {
  it('offers Speech, Simple, IRC and Trajectory — and nothing called chat', () => {
    // The operator's report named "simple" and "chat". Only one of those is a
    // bubble theme; the third id is `speech` and it is presented as `Speech`.
    // Both surfaces render `BUBBLE_THEME_LABELS`, so this is what is on screen.
    expect(BUBBLE_THEMES).toEqual(['speech', 'simple', 'irc', 'trajectory'])
    expect(BUBBLE_THEME_LABELS).toEqual({
      speech: 'Speech',
      simple: 'Simple',
      irc: 'IRC',
      trajectory: 'Trajectory',
    })
    const labels = Object.values(BUBBLE_THEME_LABELS)
    expect(labels.some((label) => /chat/i.test(label))).toBe(false)
  })
})
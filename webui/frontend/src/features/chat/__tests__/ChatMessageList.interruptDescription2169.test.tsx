/**
 * #2169 — the Stop control on a live row says what a stop actually does.
 *
 * The control is still offered on every streaming row; what changed is its
 * claim. Before #2169 every seat got one sentence ("Stop this agent's
 * generation"), which reads as a hard interrupt and is not what a cooperative,
 * kind-dependent cancel does. The description now comes from the seat's
 * declared `interrupt` capability.
 *
 * These assertions are deliberately about the *rendered* control, not about the
 * resolver: a resolver test can be green while the control keeps rendering the
 * old universal sentence, which is exactly the drift this leaf exists to close.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ChatMessageList } from '../ChatMessageList'
import { INTERRUPT_FALLBACK_REASON } from '../../../lib/seatCapabilities'
import { chatMessageListPropsFor } from './chatMessageListHarness'

vi.mock('../../lib/api', () => ({
  configuredRemotes: () => [],
}))

const API_EFFECT =
  "Stop is cooperative: OpenRig stops streaming this turn's answer. " +
  'The model call already in flight runs to its own end.'
const CLI_EFFECT =
  "Stop is cooperative: OpenRig stops reading this CLI turn. It is not the " +
  "rail's Terminate — the CLI process ends on its own timeout or when the " +
  "turn's connection closes."

function renderStreamingRow(interruptCapability?: unknown) {
  const props = chatMessageListPropsFor(
    [
      {
        key: 'assistant-live',
        role: 'assistant',
        text: 'partial',
        streaming: true,
        ts: '2026-10-04T00:00:00Z',
      },
    ],
    interruptCapability === undefined ? {} : { interruptCapability },
  )
  return render(<ChatMessageList {...props} />)
}

function stopButton(): HTMLElement {
  return screen.getByTestId('agent-row-stop')
}

describe('the Stop control description follows the declared capability (#2169)', () => {
  it('an API seat is told the stop stops streaming, not the model call', () => {
    renderStreamingRow({ enabled: true, reason: API_EFFECT })
    expect(stopButton().getAttribute('title')).toBe(API_EFFECT)
  })

  it('a CLI seat is not promised the API seat sentence', () => {
    renderStreamingRow({ enabled: true, reason: CLI_EFFECT })
    expect(stopButton().getAttribute('title')).toBe(CLI_EFFECT)
    expect(stopButton().getAttribute('title')).not.toBe(API_EFFECT)
  })

  it('an older backend that declares nothing keeps the previous sentence', () => {
    renderStreamingRow(undefined)
    expect(stopButton().getAttribute('title')).toBe(INTERRUPT_FALLBACK_REASON)
  })

  it('a seat that declares no stop does not render the control at all', () => {
    renderStreamingRow({ enabled: false, reason: 'This seat runs unattended' })
    expect(screen.queryByTestId('agent-row-stop')).toBeNull()
    expect(screen.queryByTestId('agent-row-stop-slot')).toBeNull()
  })

  it('the control still stops the turn it is mounted on', () => {
    const interruptRunningTurn = vi.fn()
    const props = chatMessageListPropsFor(
      [
        {
          key: 'assistant-live',
          role: 'assistant',
          text: 'partial',
          streaming: true,
          ts: '2026-10-04T00:00:00Z',
        },
      ],
      { interruptRunningTurn, interruptCapability: { enabled: true, reason: API_EFFECT } },
    )
    render(<ChatMessageList {...props} />)
    stopButton().click()
    expect(interruptRunningTurn).toHaveBeenCalledTimes(1)
  })

  it('the accessible name is unchanged, so the honest sentence is additive', () => {
    renderStreamingRow({ enabled: true, reason: CLI_EFFECT })
    // The button is still named "Stop generating" — the effect moved into the
    // description rather than replacing the label an operator's muscle memory
    // and any scripted lookup already relies on.
    expect(stopButton().getAttribute('aria-label')).toBe('Stop generating')
  })
})
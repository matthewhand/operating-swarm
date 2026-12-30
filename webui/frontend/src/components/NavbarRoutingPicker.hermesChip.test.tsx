/**
 * The closed routing pill never shows a machine handle.
 *
 * The mapper now spells an id-only remote row out (`run_4711` → `Agent 4711`),
 * which fixes the leak at its source. This is the BACKSTOP: the pill's
 * displayed label refuses an opaque id even if a caller hands it one, so a
 * future payload shape that bypasses the mapper cannot put `run_4711` back on
 * the composer's most-read surface.
 *
 * Criterion 3 explicitly allows the raw id in the routing path — `title` and
 * `data-value` carry the full path for debugging, and the resume href and the
 * persisted binding need the id. So this asserts only the PAINTED chip text,
 * and asserts that the path still carries the id so the backstop has not
 * quietly become a rewrite.
 *
 * The closed chip has TWO painted segments at most — the provider's word (only
 * when nothing is bound beside it) and the bound agent/model — rather than one
 * "most specific leaf" label. The invariant below is unchanged — no PAINTED
 * segment may be an opaque machine id — so the assertions read every painted
 * segment instead of one.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import NavbarRoutingPicker from './NavbarRoutingPicker'

const OPAQUE = /^run_\d+$/i

function renderSeat(overrides: Record<string, unknown> = {}) {
  return render(
    <NavbarRoutingPicker
      seatKind="remote"
      placeholder="Hermes"
      agents={[{ id: 'run_4711', label: 'Agent 4711' }]}
      selectedAgent="run_4711"
      models={['run_4711']}
      modelOptions={[{ id: 'run_4711', label: 'run_4711' }]}
      selectedModel="run_4711"
      onChange={() => {}}
      {...overrides}
    />,
  )
}

/** #1812: every PAINTED text segment of the closed chip, joined. */
function paintedLabel(): string {
  const pill = screen.getByTestId('routing-pill-agent')
  return Array.from(
    pill.querySelectorAll('.os-routing-pill__label, .os-routing-pill__secondary'),
  )
    .map((node) => node.textContent ?? '')
    .join(' ')
    .trim()
}

describe('the routing pill paints no opaque machine id', () => {
  it('falls through to the humanised agent label when the model label is an opaque id', () => {
    renderSeat()
    expect(paintedLabel()).not.toMatch(OPAQUE)
    expect(paintedLabel()).toContain('Agent 4711')
  })

  it('falls through to the seat placeholder when nothing human is available', () => {
    // The agent has no name of its own either, so the chip has to land on the
    // seat's placeholder. "Agent Hermes" would be an invented third option.
    renderSeat({ agents: [{ id: 'run_4711', label: '' }] })
    expect(paintedLabel()).not.toMatch(OPAQUE)
    expect(paintedLabel()).toBe('Hermes')
  })

  it('still shows a humanised model label when one is supplied', () => {
    renderSeat({
      modelOptions: [{ id: 'run_4711', label: 'Agent 4711' }],
    })
    expect(paintedLabel()).not.toMatch(OPAQUE)
    expect(paintedLabel()).toContain('Agent 4711')
  })

  it('a real model id is unaffected', () => {
    renderSeat({
      agents: [{ id: 'hermes', label: 'Hermes' }],
      selectedAgent: 'hermes',
      models: ['gpt-5'],
      modelOptions: [{ id: 'gpt-5', label: 'gpt-5' }],
      selectedModel: 'gpt-5',
    })
    // The provider is the chip's brand icon and the model is the word beside
    // it; the provider's own name lives on the accessible name and tooltip,
    // not painted twice on the row.
    expect(paintedLabel()).toBe('gpt-5')
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.getAttribute('aria-label') ?? '').toContain('Hermes')
    expect(pill.querySelector('[data-provider-icon]')).toBeTruthy()
  })

  it('the full routing path keeps the raw id — the backstop is paint-only', () => {
    renderSeat()
    const pill = screen.getByTestId('routing-pill-agent')
    // `data-value` and `title` are the debugging/routing surface and are
    // allowed to carry the id. If these stopped, the resume href and the
    // persisted binding would have been broken instead.
    expect(pill.getAttribute('data-value') ?? '').toContain('run_4711')
    expect(pill.getAttribute('title') ?? '').toContain('run_4711')
  })
})

/**
 * The routing pill's accessible name must CONTAIN the text it paints, and must
 * name the provider even when the provider is painted as an ICON.
 *
* The closed pill paints the provider's brand icon plus the bound agent or
 * model. Its `aria-label`, though, was the *group* name - the seat kind (`API` /
 * `CLI` / `Remote` / `Team members`) - so a screen reader announced "API,
 * button, collapsed" while the visible chip read `Claude Code ·
 * claude-sonnet-4-5`. WCAG 2.5.3 (Label in Name) requires the accessible name
 * to contain the visible text; 4.1.2 is broken outright because the two
 * disagree. So the name must contain BOTH segments.
 *
 * The group name is not thrown away: it becomes the tail of the pill's
 * accessible name, and it stays verbatim on the wrapping `os-routing-face`
 * `role="group"`.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import NavbarRoutingPicker from './NavbarRoutingPicker'

function renderCliSeat(selectedModel: string, opts: { ariaLabel?: string } = {}) {
  return render(
    <NavbarRoutingPicker
      seatKind="cli"
      {...(opts.ariaLabel ? { 'aria-label': opts.ariaLabel } : {})}
      agents={[{ id: 'claude', label: 'Claude Code' }]}
      selectedAgent="claude"
      models={['claude-sonnet-4-5']}
      modelOptions={[{ id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' }]}
      selectedModel={selectedModel}
      onChange={() => {}}
    />,
  )
}

/** Every PAINTED segment of the closed chip, in render order. */
function pillLabel(): string {
  const pill = screen.getByTestId('routing-pill-agent')
  return Array.from(
    pill.querySelectorAll('.os-routing-pill__label, .os-routing-pill__secondary'),
  )
    .map((node) => node.textContent ?? '')
    .filter(Boolean)
    .join(' ')
}

describe('routing pill accessible name contains the visible label', () => {
  it('names what it paints, not just the seat kind (WCAG 2.5.3)', () => {
    renderCliSeat('claude-sonnet-4-5')
    const visible = pillLabel()
    // Chip face: the provider is the brand ICON, so the only painted word is
    // the bound model. The provider's name is not dropped with it — it is on
    // the accessible name, which is exactly where an unpainted brand belongs.
    expect(visible).toBe('claude-sonnet-4-5')
    // The accessible name must CONTAIN the visible text, not merely be
    // non-empty, and not be the bare group name.
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.getAttribute('aria-label') ?? '').toContain('Claude Code')
    expect(pill.getAttribute('aria-label') ?? '').toContain('claude-sonnet-4-5')
    expect(pill.getAttribute('aria-label')).not.toBe('CLI')
  })

  it('keeps the seat kind as the tail of the name, so nothing is lost', () => {
    renderCliSeat('claude-sonnet-4-5')
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.getAttribute('aria-label')).toBe('Claude Code · claude-sonnet-4-5 - CLI')
  })

  it('an explicit aria-label override still leads with what the chip paints', () => {
    renderCliSeat('claude-sonnet-4-5', { ariaLabel: 'Codex' })
    const pill = screen.getByTestId('routing-pill-agent')
    expect(pill.getAttribute('aria-label')).toContain('Claude Code')
    expect(pill.getAttribute('aria-label')).toContain('claude-sonnet-4-5')
  })

  it('leaves the group name on the wrapping role="group" face', () => {
    renderCliSeat('claude-sonnet-4-5')
    const face = screen.getByTestId('routing-face')
    expect(face.getAttribute('role')).toBe('group')
    expect(face.getAttribute('aria-label')).toBe('CLI')
  })
})

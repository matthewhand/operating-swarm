/**
 * #1917 — the scroll-jump controls, in the DOM: two of them, and they differ.
 *
 * `ChatComposerDock` renders ONE of two mutually exclusive controls, and a test
 * that only ever renders one of them leaves the other unmeasured. That is not
 * hypothetical bookkeeping: the bare chevron is the control an operator sees with
 * no new messages to count, and it is the one that has to stand on its own as a
 * gradient arrow — the pill's glyph is only ever seen beside a badge.
 *
 * The accessible-name claim is the half a stylesheet cannot make. A gradient
 * arrow with no name is a shape.
 */
import { describe, expect, it } from 'vitest'
import { render, within } from '@testing-library/react'
import { ChatComposerDock } from '../ChatComposerDock'

function renderDock(overrides: Partial<Parameters<typeof ChatComposerDock>[0]> = {}) {
  return render(
    <ChatComposerDock
      workingAgents={[]}
      scrolledUp
      newMessageCount={0}
      showNewPill={false}
      onJumpToBottom={() => undefined}
      onDismissNewCount={() => undefined}
      {...overrides}
    />,
  )
}

describe('#1917 the scroll-jump controls, in the DOM', () => {
  it('renders the bare chevron when there is nothing to count, and names it', () => {
    const { container } = renderDock()
    const bare = container.querySelector('.os-jump-btn')
    expect(bare, 'no bare jump control').not.toBeNull()
    expect(bare!.tagName).toBe('BUTTON')
    expect(bare!.getAttribute('aria-label'), 'the bare chevron is an unlabelled shape').toBe(
      'Jump to latest messages',
    )
    // The glyph inside is decorative; the button's own name is the name.
    const glyph = bare!.querySelector('svg')
    expect(glyph).not.toBeNull()
    expect(glyph!.getAttribute('aria-hidden')).toBe('true')
    // No pill, because there is no count to put in it.
    expect(container.querySelector('.os-new-pill')).toBeNull()
  })

  it('renders the counted pill when there is, and names BOTH of its controls', () => {
    const { container } = renderDock({ newMessageCount: 7, showNewPill: true })
    expect(container.querySelector('.os-new-pill')).not.toBeNull()
    expect(container.querySelector('.os-jump-btn'), 'the pill and the bare chevron are mutually exclusive').toBeNull()
    const jump = within(container).getByRole('button', { name: '7 new messages' })
    expect(jump).toBeInTheDocument()
    // The dismiss control is a second, separate action and needs its own name.
    // Two controls in one pill with no distinction is the ambiguity #1915's naming
    // rule exists to prevent, and the pill is where it would first appear.
    const dismiss = within(container).getByRole('button', { name: 'Dismiss new message count' })
    expect(dismiss).toBeInTheDocument()
    expect(dismiss).not.toBe(jump)
  })

  it('the badge text and the jump control agree on the number', () => {
    // The count is stated twice — as the accessible name and as the painted
    // text — and the two are built from the same value. Asserting it keeps a
    // future change from pluralising one and not the other, which is the kind of
    // drift a screenshot catches months later.
    const { container } = renderDock({ newMessageCount: 1, showNewPill: true })
    const jump = container.querySelector('.os-new-pill__jump')!
    expect(jump.getAttribute('aria-label')).toBe('1 new message')
    expect(jump.textContent?.trim()).toBe('1 new message')
  })

  it('mounts neither control when the transcript is not scrolled up', () => {
    // …and neither when there is nothing to jump to. A chevron that is present
    // but inert is worse than an absent one, and the component's early return is
    // what guarantees it.
    const { container } = renderDock({ scrolledUp: false })
    expect(container.querySelector('.os-jump-btn')).toBeNull()
    expect(container.querySelector('.os-new-pill')).toBeNull()
  })

  it('keeps the working-avatar marks out of the jump control', () => {
    // The dock also carries working-agent marks. They are `role="img"` with their
    // own labels and they sit in a DIFFERENT container, so a harness that
    // collected "the buttons in the dock" would not pick them up — asserted here
    // so that a future selector widening cannot quietly start measuring them as
    // if they were the jump control.
    const { container } = renderDock({
      workingAgents: [{ id: 'a1', name: 'Codey' }],
      newMessageCount: 3,
      showNewPill: true,
    })
    const marks = container.querySelectorAll('.os-working-avatar')
    expect(marks.length, 'the fixture did not mount its working mark').toBe(1)
    for (const mark of marks) {
      expect(mark.closest('.os-chat-dock__jump'), 'a working mark is inside the jump cluster').toBeNull()
      expect(mark.getAttribute('role')).toBe('img')
    }
  })
})

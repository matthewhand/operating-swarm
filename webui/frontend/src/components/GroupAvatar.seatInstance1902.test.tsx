/**
 * GroupAvatar must never carry a discussion index.
#
# The rule this asserts is structural, and it is asserted by rendering: a group
# face is drawn from a membership, so the one thing that must not reach it is the
# per-conversation numbering #1902 added. `seatInstancePlan` refuses a `team` seat,
# and `GroupAvatar` never calls it — so the case below is the second of those two
# facts, checked where it would show up if it broke.
#
# FAIL-BEFORE: passes on the pre-change tree too (nothing drew a number then).
# It is here so a future change that hands the group face a session id has a red
# test rather than a review comment.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import GroupAvatar from './GroupAvatar'
import { SEAT_INSTANCE_BADGE_TESTID } from './SeatInstanceBadge'

describe('#1902 a group face carries no discussion index', () => {
  it('draws one face per member and no number, for a group of several seats', () => {
    const { container } = render(
      <GroupAvatar
        members={[
          // Members are distinct seats. Nothing here is a second copy of anything,
          // so a `#2` on one of them would be a false statement about the group.
          { id: 'mira', name: 'Mira', src: '/media/mira.png' },
          { id: 'dax', name: 'Dax', src: '/media/dax.png' },
          { id: 'inge', name: 'Inge', src: '/media/inge.png' },
        ]}
      />,
    )

    expect(screen.getAllByTestId('os-group-avatar-face')).toHaveLength(3)
    expect(container.querySelector(`[data-testid="${SEAT_INSTANCE_BADGE_TESTID}"]`)).toBeNull()
    expect(container.textContent).not.toContain('#')
    expect(container.textContent).not.toContain('discussion')
  })

  it('stays numberless when a member row carries conversation-shaped fields', () => {
    // Even if a member row ever grew one, the group face has no conversation of
    // its own to number — the numbering belongs to a transcript's seat face.
    const { container } = render(
      <GroupAvatar
        members={[
          { id: 'mira', name: 'Mira', src: '/media/mira.png' } as never,
          { id: 'dax', name: 'Dax', src: '/media/dax.png', conversationId: 's2' } as never,
        ]}
      />,
    )
    expect(screen.getAllByTestId('os-group-avatar-face')).toHaveLength(2)
    expect(container.querySelector(`[data-testid="${SEAT_INSTANCE_BADGE_TESTID}"]`)).toBeNull()
  })
})

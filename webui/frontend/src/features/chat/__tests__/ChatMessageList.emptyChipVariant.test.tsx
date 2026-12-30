/**
 * Empty-chat suggestion chips opt into the roomy modifier. Dock chips do not.
 *
 * `SuggestionChips` is shared: the empty-state call sites in this list and the
 * composer dock both render it. The 44px / token-padding box belongs only on
 * the empty-state group, so both empty-state sites must pass `variant="empty"`
 * and a default render (the dock) must not.
 */
import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { chatMessageListProps } from './chatMessageListHarness'

vi.mock('../../lib/api', () => ({ configuredRemotes: () => [] }))

function captureChips() {
  const seen: Array<Record<string, unknown>> = []
  const SuggestionChips = vi.fn((props: Record<string, unknown>) => {
    seen.push(props)
    return <div data-testid="chips" />
  })
  return { SuggestionChips, seen }
}

describe('ChatMessageList empty-state chip variant', () => {
  it('passes variant=empty to getting-started chips', () => {
    const { SuggestionChips, seen } = captureChips()
    render(
      <ChatMessageList
        {...chatMessageListProps({
          SuggestionChips,
          messages: [],
          showGettingStartedFlow: true,
          gettingStartedFlow: {
            skill: 'getting-started',
            whenToUse: 'first chat',
            chip: 'Walk me through setup',
          },
          gettingStartedChips: ['Walk me through setup'],
        })}
      />,
    )
    expect(seen, 'getting-started chips did not render').not.toHaveLength(0)
    expect(seen[0]?.variant).toBe('empty')
  })

  it('passes variant=empty to support-journey chips', () => {
    const { SuggestionChips, seen } = captureChips()
    render(
      <ChatMessageList
        {...chatMessageListProps({
          SuggestionChips,
          messages: [],
          showSupportJourneyChips: true,
          supportJourneyChips: [
            'Create a team',
            'Create a BA → Engineer → Tester workflow',
          ],
        })}
      />,
    )
    expect(seen, 'support-journey chips did not render').not.toHaveLength(0)
    expect(seen[0]?.variant).toBe('empty')
  })
})

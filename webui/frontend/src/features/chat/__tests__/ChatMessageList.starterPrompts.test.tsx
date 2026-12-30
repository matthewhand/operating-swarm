import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ChatMessageList } from '../ChatMessageList'
import { chatMessageListProps } from './chatMessageListHarness'
import { SuggestionChips } from '../../../components/SuggestionChips'
import { DEFAULT_API_STARTER_PROMPTS } from '../../../lib/starterPrompts'

describe('ChatMessageList API starter prompt gating', () => {
  it('shows default 3 starter prompts on empty API-agent chat and inserts without auto-sending', () => {
    const onInsertStarterPrompt = vi.fn()
    const chooseSuggestion = vi.fn()

    render(
      <ChatMessageList
        {...chatMessageListProps({
          SuggestionChips,
          loadPhase: 'empty',
          messages: [],
          showApiStarterPrompts: true,
          apiStarterPrompts: [...DEFAULT_API_STARTER_PROMPTS],
          onInsertStarterPrompt,
          chooseSuggestion,
        })}
      />,
    )

    expect(screen.getByTestId('api-starter-prompts')).toBeTruthy()
    const chips = screen.getAllByTestId('suggestion-chip')
    expect(chips).toHaveLength(3)

    fireEvent.click(chips[0])
    expect(onInsertStarterPrompt).toHaveBeenCalledWith(DEFAULT_API_STARTER_PROMPTS[0])
    expect(chooseSuggestion).not.toHaveBeenCalled()
  })

  it('hides starter prompts on non-API chats', () => {
    render(
      <ChatMessageList
        {...chatMessageListProps({
          SuggestionChips,
          loadPhase: 'empty',
          messages: [],
          showApiStarterPrompts: false,
          apiStarterPrompts: [...DEFAULT_API_STARTER_PROMPTS],
          onInsertStarterPrompt: vi.fn(),
        })}
      />,
    )

    expect(screen.queryByTestId('api-starter-prompts')).toBeNull()
  })

  it('hides starter prompts on populated API-agent chats', () => {
    render(
      <ChatMessageList
        {...chatMessageListProps({
          SuggestionChips,
          loadPhase: 'ready',
          messages: [{ id: 'm1', role: 'user', content: 'Hello' }],
          showApiStarterPrompts: true,
          apiStarterPrompts: [...DEFAULT_API_STARTER_PROMPTS],
          onInsertStarterPrompt: vi.fn(),
        })}
      />,
    )

    expect(screen.queryByTestId('api-starter-prompts')).toBeNull()
  })
})

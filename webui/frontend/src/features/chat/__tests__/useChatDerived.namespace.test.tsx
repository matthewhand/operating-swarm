import { describe, expect, it } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useChatDerived, type UseChatDerivedOptions } from '../useChatDerived'
function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
}

const base: UseChatDerivedOptions = {
  searchParams: new URLSearchParams(),
  isCliAgent: true,
  currentCli: 'codex',
  currentCliModel: 'gpt-5-codex',
  persistedDropdown: {},
  llmProfilesQuery: {
    data: {
      profiles: [{ id: 'litellm/orchestration', name: 'User chat' }],
      default_llm_profile: 'litellm/orchestration',
      default_llm_ready: true,
    },
  },
  llmDefaultProfile: 'litellm/orchestration',
  input: '',
  queuedRows: [],
  queuedHoldIds: [],
  isApiAgent: false,
  defaultLlmTipDismissed: true,
  messages: [],
  replyTarget: null,
  selectedAgentName: 'Codex',
  status: 'open',
  authRejected: false,
  contextMaxRef: { current: null },
}

function renderDerived(overrides: Partial<UseChatDerivedOptions> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderHook(() => useChatDerived({ ...base, ...overrides }), {
    wrapper: wrapper(client),
  })
}

describe('#1372 useChatDerived composer placeholder', () => {
  it('is Message <selected agent display name>', () => {
    const { result } = renderDerived({ selectedAgentName: 'Ada Lovelace' })
    expect(result.current.composerPlaceholder).toBe('Message Ada Lovelace')
  })

  it('falls back when the display name is empty and never interpolates undefined/null', () => {
    const { result } = renderDerived({ selectedAgentName: '' })
    expect(result.current.composerPlaceholder).toBe('Message …')
    expect(result.current.composerPlaceholder).not.toMatch(/undefined|null/)
  })

  it('keeps Reply… while a reply is armed', () => {
    const { result } = renderDerived({
      selectedAgentName: 'Ada Lovelace',
      replyTarget: { id: 'm1' },
    })
    expect(result.current.composerPlaceholder).toBe('Reply…')
  })

  it('updates when the selected agent is renamed', () => {
    const { result, rerender } = renderHook(
      (name: string) =>
        useChatDerived({
          ...base,
          selectedAgentName: name,
        }),
      {
        wrapper: wrapper(new QueryClient({ defaultOptions: { queries: { retry: false } } })),
        initialProps: 'Ada Lovelace',
      },
    )
    expect(result.current.composerPlaceholder).toBe('Message Ada Lovelace')
    rerender('Charles Babbage')
    expect(result.current.composerPlaceholder).toBe('Message Charles Babbage')
  })
})

describe('useChatDerived selectedModelId — API seat never reads the CLI slot', () => {
  it('ignores a stale CLI model id in the model slot', () => {
    const { result } = renderDerived({
      isCliAgent: false,
      isApiAgent: true,
      currentCli: '',
      currentCliModel: '',
      persistedDropdown: { model: 'gpt-5-codex' },
    })
    expect(result.current.selectedModelId).toBe('')
  })

  it('prefers the api slot and the ?model= param for API seats', () => {
    const fromApiSlot = renderDerived({
      isCliAgent: false,
      isApiAgent: true,
      currentCli: '',
      currentCliModel: '',
      persistedDropdown: { api: 'litellm/orchestration', model: 'gpt-5-codex' },
    })
    expect(fromApiSlot.result.current.selectedModelId).toBe('litellm/orchestration')

    const fromParam = renderDerived({
      isCliAgent: false,
      isApiAgent: true,
      currentCli: '',
      currentCliModel: '',
      searchParams: new URLSearchParams('model=anthropic/claude-sonnet-4-6'),
      persistedDropdown: { api: 'litellm/orchestration', model: 'gpt-5-codex' },
    })
    expect(fromParam.result.current.selectedModelId).toBe('anthropic/claude-sonnet-4-6')
  })
})

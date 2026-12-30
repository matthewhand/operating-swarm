/**
 * A later fan-out registration must not erase the parent, prompt, or
 * execution the history list and read-only run view already stored.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearDynamicSubagents,
  loadDynamicSubagents,
  registerDynamicSubagent,
} from '../dynamicSubagents'

describe('registerDynamicSubagent merge', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
  })

  it('keeps the parent and execution when a later update omits them', () => {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'running',
      prompt: 'Bind web input events.',
      events: [{ kind: 'tool', name: 'read_file', output: 'composer.tsx' }],
    })

    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: undefined,
      status: 'completed',
      summary: 'Bindings registered.',
      result: 'Handlers registered.',
    })

    const saved = loadDynamicSubagents().find((item) => item.id === 'sub-web-input')
    expect(saved?.parentAgentId).toBe('codey')
    expect(saved?.prompt).toBe('Bind web input events.')
    expect(saved?.events).toEqual([{ kind: 'tool', name: 'read_file', output: 'composer.tsx' }])
    expect(saved?.status).toBe('completed')
    expect(saved?.result).toBe('Handlers registered.')
  })

  it('does not revive a finished child as running', () => {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Research',
      parentAgentId: 'codey',
      status: 'completed',
      prompt: 'Survey the API.',
    })
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Research',
      parentAgentId: 'codey',
      status: 'running',
    })
    expect(loadDynamicSubagents().find((item) => item.id === 'sub-web-input')?.status).toBe(
      'completed',
    )
  })

  it('does not let a blank parent replace the one already stored', () => {
    registerDynamicSubagent({
      id: 'sub-web-controls',
      name: 'Web controls',
      parentAgentId: 'codey',
      status: 'running',
      prompt: 'Place the fixed button.',
    })

    registerDynamicSubagent({
      id: 'sub-web-controls',
      name: 'Web controls',
      parentAgentId: '',
      status: 'running',
    })

    const saved = loadDynamicSubagents().find((item) => item.id === 'sub-web-controls')
    expect(saved?.parentAgentId).toBe('codey')
    expect(saved?.prompt).toBe('Place the fixed button.')
  })
})

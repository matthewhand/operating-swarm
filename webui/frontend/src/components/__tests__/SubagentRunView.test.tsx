import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import SubagentRunView from '../SubagentRunView'
import {
  clearDynamicSubagents,
  registerDynamicSubagent,
  updateDynamicSubagentStatus,
} from '../../lib/dynamicSubagents'

describe('SubagentRunView', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
  })

  afterEach(() => {
    clearDynamicSubagents()
    window.localStorage.clear()
  })

  it('shows the single prompt plus execution and no composer', () => {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'completed',
      prompt: 'Bind web input events for the composer.',
      task: 'Bind web input events for the composer.',
      summary: 'Mapped keydown and pointer handlers.',
      result: 'Handlers registered; no leftover listeners.',
      events: [
        { kind: 'tool', name: 'read_file', output: 'composer.tsx: onKeyDown forwarded' },
        { kind: 'output', text: 'Patched the input bindings.' },
      ],
    })

    render(<SubagentRunView runId="sub-web-input" onBack={() => undefined} />)

    expect(screen.getByTestId('subagent-run-view')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-run-prompt')).toHaveTextContent(
      'Bind web input events for the composer.',
    )
    expect(screen.getByText('read_file')).toBeInTheDocument()
    expect(screen.getByText(/Patched the input bindings/)).toBeInTheDocument()
    expect(screen.getByTestId('subagent-run-result')).toHaveTextContent(
      'Handlers registered; no leftover listeners.',
    )
    expect(screen.queryByTestId('chat-bottom-dock')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.querySelector('[data-testid="agent-avatar"]')).toBeNull()
  })

  it('shows a result that arrives after the run view is open', () => {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'running',
      prompt: 'Bind web input events.',
    })
    render(<SubagentRunView runId="sub-web-input" />)
    expect(screen.queryByTestId('subagent-run-result')).not.toBeInTheDocument()

    act(() => {
      updateDynamicSubagentStatus('sub-web-input', 'completed', 'Handlers registered.')
    })

    expect(screen.getByTestId('subagent-run-result')).toHaveTextContent('Handlers registered.')
  })
})

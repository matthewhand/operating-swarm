import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import SubagentHistoryList from '../SubagentHistoryList'
import {
  clearDynamicSubagents,
  registerDynamicSubagent,
} from '../../lib/dynamicSubagents'

describe('SubagentHistoryList', () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearDynamicSubagents()
  })

  afterEach(() => {
    vi.useRealTimers()
    clearDynamicSubagents()
    window.localStorage.clear()
  })

  function seedParent() {
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'running',
      summary: 'Working the input bindings for the composer row.',
      prompt: 'Bind web input events.',
      timestamp: Date.parse('2026-10-23T18:27:51Z'),
    })
    registerDynamicSubagent({
      id: 'sub-web-controls',
      name: 'Web controls',
      parentAgentId: 'codey',
      status: 'running',
      summary: 'Considering button placement and functionality.',
      prompt: 'Place the fixed button.',
      timestamp: Date.parse('2026-10-23T18:27:35Z'),
    })
    registerDynamicSubagent({
      id: 'sub-ha-client',
      name: 'Ha client',
      parentAgentId: 'codey',
      status: 'completed',
      summary: 'Client handshake documented.',
      prompt: 'Document the HA client.',
      timestamp: Date.parse('2026-10-23T18:04:00Z'),
      finishedAt: Date.parse('2026-10-23T18:04:00Z'),
    })
    registerDynamicSubagent({
      id: 'sub-ha-bridge',
      name: 'Ha bridge',
      parentAgentId: 'codey',
      status: 'completed',
      summary: 'Bridge mapping finished.',
      prompt: 'Map the HA bridge.',
      timestamp: Date.parse('2026-10-23T17:50:00Z'),
      finishedAt: Date.parse('2026-10-23T17:50:00Z'),
    })
  }

  it('renders nothing when the parent has no subagents', () => {
    const { container } = render(<SubagentHistoryList parentAgentId="codey" />)
    expect(container).toBeEmptyDOMElement()
  })

  it('groups rows into Active (n) and Done (n) with avatar, name, status and time', () => {
    seedParent()
    render(<SubagentHistoryList parentAgentId="codey" />)

    expect(screen.getByTestId('subagent-history')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-history-active')).toHaveTextContent('Active')
    expect(screen.getByTestId('subagent-history-active')).toHaveTextContent('2')
    expect(screen.getByTestId('subagent-history-done')).toHaveTextContent('Done')
    expect(screen.getByTestId('subagent-history-done')).toHaveTextContent('2')

    expect(screen.getByText('Web input')).toBeInTheDocument()
    expect(screen.getByText('Web controls')).toBeInTheDocument()
    expect(screen.getByText('Ha client')).toBeInTheDocument()
    expect(screen.getByText('Ha bridge')).toBeInTheDocument()

    const rows = screen.getAllByTestId('subagent-history-row')
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.querySelector('[data-testid="subagent-glyph"]')).not.toBeNull()
    }
    expect(document.querySelector('[data-testid="agent-avatar"]')).toBeNull()
  })

  it('advances the elapsed label while a row is active', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-23T18:30:00Z'))
    registerDynamicSubagent({
      id: 'sub-web-input',
      name: 'Web input',
      parentAgentId: 'codey',
      status: 'running',
      summary: 'Working the input bindings.',
      prompt: 'Bind web input events.',
      timestamp: Date.parse('2026-10-23T18:27:51Z'),
    })
    render(<SubagentHistoryList parentAgentId="codey" />)
    expect(screen.getByText('2m 9s')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1000)
    })

    expect(screen.getByText('2m 10s')).toBeInTheDocument()
  })

  it('notifies when a row is opened', () => {
    seedParent()
    const onOpen = vi.fn()
    render(<SubagentHistoryList parentAgentId="codey" onOpenRun={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: /Web input/i }))
    expect(onOpen).toHaveBeenCalledWith('sub-web-input')
  })
})

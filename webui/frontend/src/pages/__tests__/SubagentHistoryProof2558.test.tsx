import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import SubagentHistoryProof2558 from '../SubagentHistoryProof2558'
import { SUBAGENT_HISTORY_PROOF_2558_PATH } from '../proofPaths'
import { clearDynamicSubagents } from '../../lib/dynamicSubagents'

describe('subagent history proof route', () => {
  afterEach(() => {
    clearDynamicSubagents()
    window.localStorage.clear()
  })

  it('keeps the harness off the product nav', () => {
    expect(SUBAGENT_HISTORY_PROOF_2558_PATH).toBe('/__proof__/subagent-history-2558')
  })

  it('seeds Edit Agent → Subagents over a visible stream and no navbar control', () => {
    const href = `${window.location.pathname}${window.location.search}`
    window.history.replaceState({}, '', `${SUBAGENT_HISTORY_PROOF_2558_PATH}?theme=dark`)
    render(<SubagentHistoryProof2558 />)
    const stream = screen.getByTestId('subagent-history-proof-stream')
    const editor = screen.getByTestId('os-agent-editor')
    expect(editor).toBeInTheDocument()
    const tabs = within(editor).getByTestId('agent-editor-tabs')
    expect(within(tabs).getByRole('tab', { name: 'Basics' })).toHaveAttribute('aria-selected', 'false')
    expect(within(tabs).getByRole('tab', { name: 'Subagents' })).toHaveAttribute('aria-selected', 'true')
    expect(within(tabs).queryByRole('tab', { name: 'Identity' })).toBeNull()
    expect(within(tabs).queryByRole('tab', { name: 'Model & inference' })).toBeNull()
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    expect(screen.queryByTestId('subagent-history-pane')).toBeNull()
    expect(screen.getByTestId('subagent-history')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-history-active')).toHaveTextContent('3')
    expect(screen.getByTestId('subagent-history-done')).toHaveTextContent('2')
    expect(screen.getByText('Web input')).toBeInTheDocument()
    expect(screen.getByText('Ha client')).toBeInTheDocument()
    expect(stream).toHaveTextContent('Helpers open from Edit Agent')
    expect(stream.querySelector('[data-testid="subagent-history"]')).toBeNull()
    expect(within(screen.getByTestId('os-agent-editor')).queryByRole('textbox')).toBeNull()
    window.history.replaceState({}, '', href)
  })

  it('phone section menu uses the editor section ids', () => {
    const previous = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    try {
      window.history.replaceState({}, '', `${SUBAGENT_HISTORY_PROOF_2558_PATH}?theme=dark`)
      render(<SubagentHistoryProof2558 />)
      const section = screen.getByRole('combobox', { name: 'Agent settings section' })
      expect(Array.from(section.querySelectorAll('option')).map((option) => option.value)).toEqual([
        'basics',
        'subagents',
        'routines',
        'connectors',
        'model',
        'role',
        'media',
        'memory',
        'advanced',
      ])
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: previous })
    }
  })

  it('drills into a read-only run from a list row', () => {
    window.history.replaceState({}, '', `${SUBAGENT_HISTORY_PROOF_2558_PATH}?theme=dark`)
    render(<SubagentHistoryProof2558 />)
    fireEvent.click(screen.getByRole('button', { name: /Ha client/i }))
    const run = screen.getByTestId('subagent-run-view')
    expect(within(run).getByTestId('subagent-run-prompt')).toHaveTextContent('Document the HA client handshake.')
    expect(within(run).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(run).getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('subagent-history')).toBeInTheDocument()
  })
})

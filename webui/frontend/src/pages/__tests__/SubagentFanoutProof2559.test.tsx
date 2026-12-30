import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SubagentFanoutProof2559 from '../SubagentFanoutProof2559'
import { SUBAGENT_FANOUT_PROOF_2559_PATH } from '../proofPaths'
import { clearDynamicSubagents } from '../../lib/dynamicSubagents'

describe('subagent fan-out proof route (#2559)', () => {
  afterEach(() => {
    clearDynamicSubagents()
    window.localStorage.clear()
    vi.useRealTimers()
  })

  it('keeps the harness off the product nav', () => {
    expect(SUBAGENT_FANOUT_PROOF_2559_PATH).toBe('/__proof__/subagent-fanout-2559')
  })

  it('plays mid-run, one-finished and done phases from the query', () => {
    const href = `${window.location.pathname}${window.location.search}`
    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=mid`)
    const { unmount } = render(<SubagentFanoutProof2559 />)
    expect(screen.getByTestId('subagent-lifecycle-text')).toHaveTextContent(
      'Research, Critique and Summary started working',
    )
    expect(screen.getAllByTestId('subagent-lifecycle-glyph')).toHaveLength(3)
    expect(screen.getByTestId('collapsed-tool-calls')).toHaveTextContent(
      'Edited a file, ran commands',
    )
    unmount()

    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=one`)
    const second = render(<SubagentFanoutProof2559 />)
    const finished = screen
      .getAllByTestId('subagent-lifecycle-line')
      .find((node) => node.getAttribute('data-phase') === 'finished')
    expect(finished).toHaveTextContent('Research finished')
    second.unmount()

    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=done`)
    render(<SubagentFanoutProof2559 />)
    const finishedLines = screen
      .getAllByTestId('subagent-lifecycle-line')
      .filter((node) => node.getAttribute('data-phase') === 'finished')
    expect(finishedLines).toHaveLength(1)
    expect(finishedLines[0]).toHaveTextContent('Research, Critique and Summary finished')
    expect(screen.getByTestId('fanout-proof-follow-up')).toHaveTextContent(
      'Research, Critique and Summary finished',
    )
    expect(screen.getByTestId('fanout-proof-transcript').querySelector('[data-testid="subagent-history"]')).toBeNull()
    expect(screen.getByTestId('fanout-proof-composer')).toBeInTheDocument()
    window.history.replaceState({}, '', href)
  })

  it('opens Edit Agent → Subagents from a lifecycle glyph', () => {
    const href = `${window.location.pathname}${window.location.search}`
    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=mid`)
    render(<SubagentFanoutProof2559 />)
    fireEvent.click(screen.getAllByTestId('subagent-lifecycle-glyph')[0])
    const editor = screen.getByTestId('os-agent-editor')
    expect(editor).toBeInTheDocument()
    const tabs = within(editor).getByTestId('agent-editor-tabs')
    expect(within(tabs).getByRole('tab', { name: 'Basics' })).toBeInTheDocument()
    expect(within(tabs).getByRole('tab', { name: 'Subagents' })).toHaveAttribute('aria-selected', 'true')
    expect(within(tabs).queryByRole('tab', { name: 'Identity' })).toBeNull()
    expect(within(tabs).queryByRole('tab', { name: 'Model & inference' })).toBeNull()
    expect(within(editor).getByTestId('subagent-run-view')).toBeInTheDocument()
    expect(within(editor).queryByRole('textbox')).toBeNull()
    expect(screen.getByTestId('fanout-proof-transcript')).toBeInTheDocument()
    expect(screen.getByTestId('fanout-proof-composer')).toBeInTheDocument()
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    window.history.replaceState({}, '', href)
  })

  it('phone section menu uses the editor section ids', () => {
    const previous = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    try {
      window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=list`)
      render(<SubagentFanoutProof2559 />)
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

  it('shows the Subagents list phase without a navbar control', () => {
    const href = `${window.location.pathname}${window.location.search}`
    window.history.replaceState({}, '', `${SUBAGENT_FANOUT_PROOF_2559_PATH}?phase=list`)
    render(<SubagentFanoutProof2559 />)
    expect(screen.getByTestId('os-agent-editor')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-history')).toBeInTheDocument()
    expect(screen.getByTestId('subagent-history-done')).toBeInTheDocument()
    expect(screen.getByTestId('fanout-proof-transcript')).toBeInTheDocument()
    expect(screen.getByTestId('fanout-proof-composer')).toBeInTheDocument()
    expect(screen.queryByTestId('os-navbar-subagents-btn')).toBeNull()
    window.history.replaceState({}, '', href)
  })

  it('starts the stub sequence when the user types fan out', () => {
    window.history.replaceState({}, '', SUBAGENT_FANOUT_PROOF_2559_PATH)
    render(<SubagentFanoutProof2559 />)
    fireEvent.change(screen.getByTestId('fanout-proof-input'), {
      target: { value: 'fan out research, critique and summarize' },
    })
    fireEvent.click(screen.getByTestId('fanout-proof-send'))
    expect(screen.getByTestId('fanout-proof-user')).toHaveTextContent('fan out')
    expect(screen.getByTestId('subagent-lifecycle-text')).toHaveTextContent(
      'Research, Critique and Summary started working',
    )
  })
})

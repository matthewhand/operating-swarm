import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SubagentLifecycleLine from '../SubagentLifecycleLine'
import type { SubagentLifecycleEvent } from '../../lib/subagentLifecycle'

const started: SubagentLifecycleEvent = {
  type: 'subagent_lifecycle',
  phase: 'started',
  names: ['Research', 'Critique', 'Summary'],
  ids: ['sub-web-input', 'sub-web-controls', 'sub-grid'],
  text: 'Research, Critique and Summary started working',
  toolSummary: {
    text: 'Edited a file, ran commands',
    details: [
      { name: 'write_file', output: 'notes' },
      { name: 'run_command', output: 'ok' },
    ],
  },
}

describe('SubagentLifecycleLine (#2559)', () => {
  it('renders grouped started wording with three distinct glyphs', () => {
    render(<SubagentLifecycleLine event={started} />)
    expect(screen.getByTestId('subagent-lifecycle-text')).toHaveTextContent(
      'Research, Critique and Summary started working',
    )
    expect(screen.getAllByTestId('subagent-lifecycle-glyph')).toHaveLength(3)
    expect(screen.getByTestId('collapsed-tool-calls')).toHaveTextContent(
      'Edited a file, ran commands',
    )
  })

  it('says cancelled when the parent turn was stopped', () => {
    const cancelled: SubagentLifecycleEvent = {
      ...started,
      phase: 'cancelled',
      text: 'Research, Critique and Summary cancelled',
      toolSummary: undefined,
    }
    render(<SubagentLifecycleLine event={cancelled} />)
    expect(screen.getByTestId('subagent-lifecycle-text')).toHaveTextContent(
      'Research, Critique and Summary cancelled',
    )
    expect(screen.getByTestId('subagent-lifecycle-line')).toHaveAttribute('data-phase', 'cancelled')
  })

  it('opens the read-only run when a glyph is clicked', () => {
    const onOpenRun = vi.fn()
    render(<SubagentLifecycleLine event={started} onOpenRun={onOpenRun} />)
    fireEvent.click(screen.getAllByTestId('subagent-lifecycle-glyph')[0])
    expect(onOpenRun).toHaveBeenCalledWith('sub-web-input')
  })

  it('expands the collapsed tool-call line', () => {
    render(<SubagentLifecycleLine event={started} />)
    fireEvent.click(screen.getByRole('button', { name: /Edited a file, ran commands/ }))
    expect(screen.getAllByTestId('collapsed-tool-detail')).toHaveLength(2)
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import CollapsedToolCalls from '../CollapsedToolCalls'

describe('CollapsedToolCalls (#2559)', () => {
  it('shows the summary and expands to the detail list', () => {
    render(
      <CollapsedToolCalls
        text="Edited a file, ran commands"
        details={[
          { name: 'write_file', output: 'notes.md' },
          { name: 'run_command', output: 'pytest' },
        ]}
      />,
    )
    expect(screen.getByTestId('collapsed-tool-calls')).toHaveTextContent(
      'Edited a file, ran commands',
    )
    expect(screen.queryByTestId('collapsed-tool-detail')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Edited a file/ }))
    expect(screen.getAllByTestId('collapsed-tool-detail')).toHaveLength(2)
  })
})

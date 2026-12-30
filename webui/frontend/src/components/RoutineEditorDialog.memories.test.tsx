/**
 * The Memories tool's document editor in the routine editor.
 *
 * The tool is selectable in the tools list, and the server stores a filename
 * and a document on the routine — but there was no affordance to write one, so
 * an operator who turned Memories on got a run that read a file nobody could
 * see or edit. These assert on what the editor renders and on the PATCH it
 * sends, never on the source.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RoutineEditorDialog } from './RoutineEditorDialog'
import { TOOL_MEMORIES, type Routine } from '../lib/routines'

const { updateRoutineMock } = vi.hoisted(() => ({ updateRoutineMock: vi.fn() }))

vi.mock('../lib/routines', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/routines')>()
  return { ...actual, updateRoutine: (...args: unknown[]) => updateRoutineMock(...args) }
})

vi.mock('../lib/routineToolCatalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/routineToolCatalog')>()
  return { ...actual, fetchRoutineToolCatalog: async () => actual.fallbackRoutineToolCatalog() }
})

const baseRoutine: Routine = {
  id: 'r-mem',
  name: 'Ship notes',
  instruction: 'Summarize the merged pull request.',
  active: true,
  trigger: { kind: 'interval', seconds: 3600 },
  tools: [TOOL_MEMORIES],
  tools_explicit: true,
  history: [],
}

function renderEditor(overrides: Partial<Routine> = {}) {
  return render(
    <RoutineEditorDialog
      open
      onClose={() => {}}
      initial={{ ...baseRoutine, ...overrides }}
      agentId="codey"
    />,
  )
}

describe('routine editor — Memories document', () => {
  beforeEach(() => {
    updateRoutineMock.mockReset()
    updateRoutineMock.mockImplementation(
      async (_agent: string, _id: string, patch: Partial<Routine>) => ({ ...baseRoutine, ...patch }),
    )
  })

  it('offers no document editor while the Memories tool is off', () => {
    renderEditor({ tools: [] })
    expect(screen.queryByTestId('routine-memories')).toBeNull()
  })

  it('shows the document editor affordance once Memories is on', () => {
    renderEditor()
    expect(screen.getByTestId('routine-memories')).toBeTruthy()
    expect(screen.getByTestId('routine-memories-manage')).toBeTruthy()
  })

  it('keeps the editor closed until Manage is pressed, and shows the stored document after', () => {
    renderEditor({
      memories: { filename: 'MEMORIES.md', content: '# Notes\n\nAlways link the PR.\n' },
    })

    expect(screen.queryByTestId('routine-memories-editor')).toBeNull()
    fireEvent.click(screen.getByTestId('routine-memories-manage'))

    expect(screen.getByTestId('routine-memories-content')).toBeTruthy()
    const textarea = screen.getByTestId('routine-memories-content') as HTMLTextAreaElement
    expect(textarea.value).toContain('Always link the PR.')
    const filename = screen.getByTestId('routine-memories-filename') as HTMLInputElement
    expect(filename.value).toBe('MEMORIES.md')
  })

  it('says how much is stored while the editor is closed', () => {
    renderEditor({
      memories: { filename: 'REVIEW-NOTES.md', content: '# Notes\n\nBe terse.\n' },
    })
    const summary = screen.getByTestId('routine-memories-summary').textContent || ''
    expect(summary).toContain('REVIEW-NOTES.md')
    expect(summary).toMatch(/character/)
  })

  it('PATCHes the edited filename and content on save', async () => {
    renderEditor()
    fireEvent.click(screen.getByTestId('routine-memories-manage'))

    fireEvent.change(screen.getByTestId('routine-memories-filename'), {
      target: { value: 'REVIEW-NOTES.md' },
    })
    fireEvent.change(screen.getByTestId('routine-memories-content'), {
      target: { value: '# Notes\n\nAlways link the PR.\n' },
    })
    fireEvent.click(screen.getByTestId('routine-memories-save'))

    await waitFor(() => expect(updateRoutineMock).toHaveBeenCalled())
    const [agentId, routineId, patch] = updateRoutineMock.mock.calls[0]
    expect(agentId).toBe('codey')
    expect(routineId).toBe('r-mem')
    expect(patch.memories).toEqual({
      filename: 'REVIEW-NOTES.md',
      content: '# Notes\n\nAlways link the PR.\n',
    })
  })

  it('refuses a traversal filename instead of sending it', async () => {
    renderEditor()
    fireEvent.click(screen.getByTestId('routine-memories-manage'))

    fireEvent.change(screen.getByTestId('routine-memories-filename'), {
      target: { value: '../../etc/passwd' },
    })
    fireEvent.click(screen.getByTestId('routine-memories-save'))

    expect(await screen.findByTestId('routine-memories-filename-error')).toBeTruthy()
    expect(updateRoutineMock).not.toHaveBeenCalled()
    // The editor stays open so the operator can correct it.
    expect(screen.getByTestId('routine-memories-editor')).toBeTruthy()
  })

  it('discards an abandoned edit on Cancel without touching the store', async () => {
    renderEditor({
      memories: { filename: 'MEMORIES.md', content: 'original\n' },
    })
    fireEvent.click(screen.getByTestId('routine-memories-manage'))
    fireEvent.change(screen.getByTestId('routine-memories-content'), {
      target: { value: 'typed but abandoned\n' },
    })
    fireEvent.click(screen.getByTestId('routine-memories-cancel'))

    expect(updateRoutineMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('routine-memories-editor')).toBeNull()
    // Reopening shows the stored document, not the abandoned text.
    fireEvent.click(screen.getByTestId('routine-memories-manage'))
    const textarea = screen.getByTestId('routine-memories-content') as HTMLTextAreaElement
    expect(textarea.value).toBe('original\n')
  })

  it('saves on Enter in the filename field without submitting the form', async () => {
    renderEditor()
    fireEvent.click(screen.getByTestId('routine-memories-manage'))
    fireEvent.change(screen.getByTestId('routine-memories-filename'), {
      target: { value: 'NOTES.md' },
    })

    const filename = screen.getByTestId('routine-memories-filename')
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    fireEvent(filename, event)

    await waitFor(() => expect(updateRoutineMock).toHaveBeenCalled())
    expect(event.defaultPrevented).toBe(true)
  })

  it('keeps the editor handlers live: change, keydown, paste and composition', () => {
    renderEditor()
    fireEvent.click(screen.getByTestId('routine-memories-manage'))

    const content = screen.getByTestId('routine-memories-content')
    fireEvent.focus(content)
    fireEvent.blur(content)
    fireEvent.keyDown(content, { key: 'a' })
    fireEvent.keyUp(content, { key: 'a' })
    fireEvent.paste(content)
    fireEvent.compositionStart(content)
    fireEvent.compositionEnd(content)
    fireEvent.change(content, { target: { value: 'typed\n' } })

    // The observable consequence of the change handler still being wired: the
    // textarea shows the typed value, and a re-render has not thrown it away.
    expect((content as HTMLTextAreaElement).value).toBe('typed\n')
  })

  it('does not reseed an open editor when the store round-trips underneath it', async () => {
    const { rerender } = renderEditor({
      memories: { filename: 'MEMORIES.md', content: 'original\n' },
    })
    fireEvent.click(screen.getByTestId('routine-memories-manage'))
    fireEvent.change(screen.getByTestId('routine-memories-content'), {
      target: { value: 'mid-edit\n' },
    })

    rerender(
      <RoutineEditorDialog
        open
        onClose={() => {}}
        initial={{ ...baseRoutine, memories: { filename: 'MEMORIES.md', content: 'from elsewhere\n' } }}
        agentId="codey"
      />,
    )

    const textarea = screen.getByTestId('routine-memories-content') as HTMLTextAreaElement
    expect(textarea.value).toBe('mid-edit\n')
  })
})
